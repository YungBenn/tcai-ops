import { join } from "node:path";
import { z } from "zod";
import { ACCOUNTS, check, type Options } from "./guard.ts";

const PAGE = 1000; // CLS returns at most this many raw rows per call.
const MAX_ROWS = 10_000; // And this many per query.
const TRACE_ID_BATCH = 100; // Keeps a query well under CLS's 12 KB.
const WIB = 7 * 60 * 60 * 1000;
const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const Service = z.strictObject({
  account: z.enum(ACCOUNTS),
  topicId: z.string().min(1),
  sharesTraceId: z.boolean(),
  // A field name is empty when it isn't known.
  fields: z.strictObject({
    traceId: z.string(),
    level: z.string(),
    message: z.string(),
  }),
  mask: z.array(z.string()).optional(),
});
const ServiceMap = z.record(z.string(), Service);

const Time = z.string().transform((text, context) => {
  let iso = text.trim().replace(" ", "T");
  if (!iso.includes("T")) iso += "T00:00";
  if (z.iso.datetime({ local: true, offset: true }).safeParse(iso).success) {
    const zoned = /(Z|[+-]\d\d:?\d\d)$/.test(iso);
    return Date.parse(zoned ? iso : `${iso}+07:00`);
  }
  context.addIssue('Use a time such as "2026-12-23 14:00", read as WIB');
  return z.NEVER;
});

const Query = z.strictObject({
  service: z.string(),
  query: z.string().default(""),
  since: z
    .string()
    .regex(/^\d+[smhd]$/, 'Use a period such as "30m", "2h" or "7d"')
    .optional(),
  from: Time.optional(),
  to: Time.optional(),
  limit: z.int().min(1).max(MAX_ROWS).default(PAGE),
  traceIds: z
    .array(
      z
        .string()
        .regex(/^[^"\\]*$/, "A trace ID can't contain quotes or backslashes")
        .nullable(),
    )
    .optional(),
});

// Read on every call, so edits apply without a restart.
async function readService(folder: string, name: string) {
  const path = join(folder, "services.json");
  const file = Bun.file(path);
  if (!(await file.exists()))
    throw new Error(`There is no service map ${path}`);
  let json: unknown;
  try {
    json = await file.json();
  } catch (error) {
    throw new Error(
      `The service map ${path} is not valid JSON: ${(error as Error).message}`,
    );
  }
  const map = check(ServiceMap, json, `Fix the service map ${path}`);
  const service = Object.hasOwn(map, name) ? map[name] : undefined;
  if (service) return service;
  throw new Error(
    `Unknown service "${name}". Known services: ${Object.keys(map).join(", ")}`,
  );
}

/** A time as "YYYY-MM-DDTHH:MM:SS.sss" at the given distance from UTC. */
const clock = (time: number, offset: number) =>
  new Date(time + offset).toISOString().slice(0, -1);

type Log = {
  Time: number;
  PkgId: string;
  PkgLogId: string;
  LogJson: string;
};
type Found = {
  Results?: Log[];
  Analysis?: boolean;
  AnalysisRecords?: string[];
  ListOver?: boolean;
  Context?: string;
  SamplingRate?: number;
};

/** Warns when the numbers in a cls.SearchLog response come from a sample. */
export function checkSampling(
  response: unknown,
  what: string,
  warn: (warning: string) => void,
) {
  const { SamplingRate: rate } = response as Found;
  if (rate && rate < 1) {
    warn(`Tencent sampled the logs of ${what}, so the count is approximate.`);
  }
}

export const moreMatch = (what: string, rows: number) =>
  `More ${what} match than the ${rows} rows read. Narrow the period or the query, or raise limit.`;

export async function queryCls(
  input: unknown,
  { folder }: Options,
  tencent: (call: unknown) => Promise<unknown>,
  warn: (warning: string) => void,
) {
  const call = check(Query, input, "Invalid cls call");
  const { service: name, query, since, limit } = call;
  if (since && (call.from !== undefined || call.to !== undefined)) {
    throw new Error("Give either since, or from and to");
  }
  const to = call.to ?? Date.now();
  const length = since
    ? Number(since.slice(0, -1)) * UNITS[since.slice(-1) as keyof typeof UNITS]
    : 30 * UNITS.m;
  const from = call.from ?? to - length;
  if (from >= to) throw new Error("The start time must be before the end time");

  const service = await readService(folder, name);
  const { account, topicId, fields } = service;
  if (!service.sharesTraceId) {
    warn(
      `${name} does not share its trace ID with the gateway, so an empty match proves nothing.`,
    );
  }

  let queries = [query];
  if (call.traceIds) {
    if (query.replace(/"(\\.|[^"\\])*"|'(\\.|[^'\\])*'/g, "").includes("|")) {
      throw new Error("traceIds can't be combined with SQL in the query");
    }
    if (!fields.traceId) {
      throw new Error(`Set fields.traceId for ${name} in the service map`);
    }
    const ids = [...new Set(call.traceIds.filter((id) => id))];
    queries = [];
    for (let i = 0; i < ids.length; i += TRACE_ID_BATCH) {
      const anyId = ids
        .slice(i, i + TRACE_ID_BATCH)
        .map((id) => `${fields.traceId}:"${id}"`)
        .join(" OR ");
      const all = query.trim() === "" || query.trim() === "*";
      queries.push(all ? anyId : `(${query}) AND (${anyId})`);
    }
  }

  const labels = { account, service: name };
  const toRow = (log: Log) => {
    const values = JSON.parse(log.LogJson);
    return {
      ...labels,
      time: `${clock(log.Time, WIB)}+07:00`,
      traceId: values[fields.traceId] ?? null,
      level: values[fields.level] ?? null,
      // The whole log, so that evidence is never blank.
      message: values[fields.message] ?? log.LogJson,
      // The params of cls.DescribeLogContext, which reads BTime as UTC+8.
      context: {
        TopicId: topicId,
        BTime: clock(log.Time, WIB + UNITS.h).replace("T", " "),
        PkgId: log.PkgId,
        PkgLogId: Number(log.PkgLogId),
      },
    };
  };

  const rows: ReturnType<typeof toRow>[] = [];
  let unread = false;
  for (const QueryString of queries) {
    const params = {
      TopicId: topicId,
      From: from,
      To: to,
      QueryString,
      QuerySyntax: 1, // CQL
      Limit: Math.min(limit, PAGE),
      UseNewAnalysis: true,
    };
    let Context: string | undefined;
    let read = 0;
    do {
      const found = (await tencent({
        action: "cls.SearchLog",
        account,
        params: Context ? { ...params, Context } : params,
      })) as Found;
      checkSampling(found, name, warn);
      // Grouped rows from SQL come all at once.
      if (found.Analysis) {
        const records = found.AnalysisRecords ?? [];
        if (records.length > limit) warn(moreMatch(`${name} groups`, limit));
        return records
          .slice(0, limit)
          .map((record) =>
            Object.assign({ ...labels }, JSON.parse(record), labels),
          );
      }
      const results = found.Results ?? [];
      rows.push(...results.map(toRow));
      read += results.length;
      Context = found.ListOver ? undefined : found.Context;
      if (found.ListOver === false && (!Context || read >= limit)) {
        unread = true;
      }
    } while (Context && read < limit);
  }
  // Each batch is newest first, so they have to be merged.
  if (queries.length > 1) rows.sort((a, b) => b.time.localeCompare(a.time));
  if (unread || rows.length > limit) {
    warn(moreMatch(`${name} logs`, Math.min(rows.length, limit)));
  }
  return rows.slice(0, limit);
}
