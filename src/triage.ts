// Searches that go from an incident to its cause, built on the same calls as cls.
import { z } from "zod";
import {
  FIELDS,
  hasSql,
  type Log,
  PERIOD,
  queryCls,
  type Run,
  readPeriod,
  readService,
  rowReader,
  UNITS,
  warnUnmapped,
} from "./cls.ts";
import { check } from "./guard.ts";
import { clock, WIB } from "./records.ts";
import { readServices, serviceMapPath } from "./services.ts";

/** What a script may know of the service map, which leaves out the topic IDs. */
export async function listServices({ folder }: Pick<Run, "folder">) {
  const map = await readServices(folder);
  if (!map)
    throw new Error(`There is no service map ${serviceMapPath(folder)}`);
  return Object.entries(map).map(
    ([service, { account, sharesTraceId, fields }]) => ({
      service,
      account,
      sharesTraceId,
      fields,
    }),
  );
}

// Tencent returns at most 200 counts. Fewer are easier to read.
const MAX_COUNTS = 200;
const DEFAULT_COUNTS = 60;
const { s, m, h, d } = UNITS;
const STEPS = [s, 5 * s, 10 * s, 30 * s, m, 5 * m, 10 * m, 30 * m, h, 6 * h, d];

const Trend = z.strictObject({
  service: z.string(),
  query: z.string().default(""),
  ...PERIOD,
  interval: PERIOD.since,
});

/** How many logs match in each part of a period. */
export async function readTrend(input: unknown, run: Run) {
  const call = check(Trend, input, "Invalid trend call");
  if (hasSql(call.query)) throw new Error("trend can't be combined with SQL");
  const { from, to } = readPeriod(call, run.now);
  const length = to - from;
  const Interval = call.interval
    ? Number(call.interval.slice(0, -1)) *
      UNITS[call.interval.slice(-1) as keyof typeof UNITS]
    : (STEPS.find((step) => length / step <= DEFAULT_COUNTS) ??
      Math.ceil(length / DEFAULT_COUNTS / d) * d);
  if (Interval === 0 || length / Interval > MAX_COUNTS) {
    throw new Error(
      `An interval of ${call.interval} gives more than ${MAX_COUNTS} counts. Use a longer one, or a shorter period.`,
    );
  }
  const { account, topicId, fields } = await readService(
    run.folder,
    call.service,
  );
  const found = (await run.tencent({
    action: "cls.DescribeLogHistogram",
    account,
    params: {
      TopicId: topicId,
      From: from,
      To: to,
      Query: call.query,
      Interval,
      SyntaxRule: 1, // CQL
    },
  })) as { HistogramInfos?: { BTime: number; Count: number }[] | null };
  const counts = found.HistogramInfos ?? [];
  if (counts.every(({ Count }) => Count === 0)) {
    const { query } = call;
    warnUnmapped({ name: call.service, fields, query, warn: run.warn });
  }
  return counts.map(({ BTime, Count }) => ({
    account,
    service: call.service,
    time: `${clock(BTime, WIB)}+07:00`,
    count: Count,
  }));
}

const Trace = z.strictObject({
  traceId: z.string().min(1),
  ...PERIOD,
  ...FIELDS,
});

/** Every log of one request, in all services that share its trace ID. */
export async function readTrace(input: unknown, run: Run) {
  const { traceId, ...options } = check(Trace, input, "Invalid trace call");
  const services = await listServices(run);
  const canMatch = (one: (typeof services)[number]) =>
    one.sharesTraceId && one.fields.traceId !== "";
  const searched = services.filter(canMatch);
  const skipped = services.filter((one) => !canMatch(one));
  if (searched.length === 0) {
    throw new Error(
      "No service in the service map shares its trace ID with the gateway",
    );
  }
  if (skipped.length > 0) {
    run.warn(
      `Not searched, because the service map gives them no shared trace ID: ${skipped.map(({ service }) => service).join(", ")}.`,
    );
  }
  const found = await Promise.all(
    searched.map(({ service }) =>
      queryCls({ ...options, service, traceIds: [traceId] }, run),
    ),
  );
  const rows = found.flat() as { time: string }[];
  if (rows.length === 0) {
    run.warn(
      "No log with this trace ID was found in the period. Try a longer period.",
    );
  }
  return rows.sort((a, b) => a.time.localeCompare(b.time));
}

const Around = z.strictObject({
  row: z.object({
    service: z.string(),
    context: z.object({
      BTime: z.string(),
      PkgId: z.string(),
      PkgLogId: z.number(),
    }),
  }),
  before: z.int().min(0).max(100).default(10),
  after: z.int().min(0).max(100).default(10),
  ...FIELDS,
});

type ContextLog = {
  /** Tencent documents a number, but shows a time in UTC+8 as the example. */
  BTime: number | string;
  Content?: string | null;
  RawLog?: string | null;
} & Pick<Log, "PkgId" | "PkgLogId">;

const readTime = (time: number | string) =>
  Number(time) || Date.parse(`${String(time).replace(" ", "T")}+08:00`);

/** The lines that were logged just before and after a row. */
export async function readAround(input: unknown, run: Run) {
  const { row, before, after, fields } = check(
    Around,
    input,
    "Invalid around call",
  );
  const service = await readService(run.folder, row.service);
  const { BTime, PkgId, PkgLogId } = row.context;
  const found = (await run.tencent({
    action: "cls.DescribeLogContext",
    account: service.account,
    params: {
      TopicId: service.topicId,
      BTime,
      PkgId,
      PkgLogId,
      PrevLogs: before,
      NextLogs: after,
    },
  })) as { LogContextInfos?: ContextLog[] | null };
  const toRow = rowReader(service, row.service, fields);
  return (found.LogContextInfos ?? [])
    .map(({ BTime, Content, ...log }) =>
      toRow({ ...log, Time: readTime(BTime), LogJson: Content }),
    )
    .sort((a, b) => a.time.localeCompare(b.time));
}
