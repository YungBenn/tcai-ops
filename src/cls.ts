import { z } from "zod";
import { groupRows } from "./groups.ts";
import { CallFailed, check } from "./guard.ts";
import { clock, WIB } from "./records.ts";
import { readServices, type Service, serviceMapPath } from "./services.ts";

export const PAGE = 1000; // CLS returns at most this many raw rows per call.
export const MAX_ROWS = 10_000; // And this many per query.
const SQL_ROWS = 100; // What SQL without a LIMIT returns at most.
const TRACE_ID_BATCH = 100; // Trace IDs per query, if they fit in QUERY_BYTES.
// CLS refuses a query over 12 KB. Real values count, not the stand-ins for them:
// a phone number is sent in each way of writing it.
const QUERY_BYTES = 12_000;
// A service often logs a request some time before or after the gateway does.
const TRACE_MARGIN = 5 * 60_000;
export const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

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

export const PERIOD = {
  since: z
    .string()
    .regex(/^\d+[smhd]$/, 'Use a period such as "30m", "2h" or "7d"')
    .optional(),
  from: Time.optional(),
  to: Time.optional(),
};
export const FIELDS = {
  /** Extra fields of each log to return. */
  fields: z.array(z.string().trim().min(1)).optional(),
};

const Query = z.strictObject({
  service: z.string(),
  query: z.string().default(""),
  ...PERIOD,
  ...FIELDS,
  group: z.boolean().default(false),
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

export async function readService(folder: string, name: string) {
  const map = await readServices(folder);
  if (!map)
    throw new Error(`There is no service map ${serviceMapPath(folder)}`);
  const service = Object.hasOwn(map, name) ? map[name] : undefined;
  if (service) return service;
  throw new Error(
    `Unknown service "${name}". Known services: ${Object.keys(map).join(", ")}`,
  );
}

export type Log = {
  Time: number;
  PkgId: string;
  PkgLogId: string;
  /** Empty when Tencent couldn't index the log. */
  LogJson?: string | null;
  /** Only filled when Tencent couldn't index the log. */
  RawLog?: string | null;
};
type Found = {
  Results?: Log[];
  Analysis?: boolean;
  AnalysisRecords?: string[];
  /** The older form of AnalysisRecords. */
  AnalysisResults?: unknown[];
  ListOver?: boolean;
  Context?: string;
  SamplingRate?: number;
};

/** Whether the SQL ends with its own LIMIT. One in a subquery doesn't count. */
const hasLimit = (query: string) =>
  /\blimit\s+\d[\d\s,;]*(?:offset\s+\d+[\s;]*)?$/i.test(
    query.replace(/'[^']*'|"[^"]*"|--.*|\/\*[\s\S]*?\*\//g, ""),
  );

/** Warns when SQL results come from a sample, or may miss rows. */
export function checkSql(
  response: unknown,
  query = "",
  what: string,
  warn: (warning: string) => void,
) {
  const found = response as Found;
  const rate = found.SamplingRate;
  if (rate && rate < 1) {
    warn(`Tencent sampled the logs of ${what}, so the count is approximate.`);
  }
  const rows = (found.AnalysisRecords ?? found.AnalysisResults ?? []).length;
  if (rows === SQL_ROWS && !hasLimit(query)) {
    warn(
      `The SQL result of ${what} may be cut off: Tencent returns at most ${SQL_ROWS} rows when it has no LIMIT. Add one to the SQL, such as LIMIT 1000.`,
    );
  }
}

/** The fields of a log, or none when it isn't a JSON object. */
export function readLog(text: string): Record<string, unknown> {
  try {
    const log = JSON.parse(text);
    return log && typeof log === "object" && !Array.isArray(log) ? log : {};
  } catch {
    // The parser's own message would quote the log, so it is dropped.
    return {};
  }
}

/** The fields that a search names, such as level in level:ERROR. */
const searchedFields = (query: string) => [
  ...new Set(
    Array.from(
      query
        .replace(/"(\\.|[^"\\])*"|'(\\.|[^'\\])*'/g, '""')
        .matchAll(/([\p{L}_][\p{L}\p{N}_.-]*)\s*:/gu),
      ([, name]) => name as string,
    ),
  ),
];

/** For a search without a match: a misspelled field also finds nothing. */
export function warnUnmapped({
  name,
  fields,
  query,
  warn,
}: {
  name: string;
  fields: Record<string, string>;
  query: string;
  warn: Run["warn"];
}) {
  const mapped = Object.values(fields).filter(Boolean);
  const unmapped = searchedFields(query).filter((it) => !mapped.includes(it));
  if (unmapped.length > 0) {
    warn(
      `No ${name} log matched, and the service map doesn't list the searched field ${unmapped.join(", ")}. Check the name before reading this as "no errors". Fields in the map: ${mapped.join(", ") || "none"}.`,
    );
  }
}

/** A field of a log, also a nested one such as "ctx.trace". */
function readField(log: Record<string, unknown>, field: string): unknown {
  if (Object.hasOwn(log, field)) return log[field];
  return field
    .split(".")
    .reduce<unknown>(
      (value, name) => (value as Record<string, unknown> | null)?.[name],
      log,
    );
}

export const moreMatch = (what: string, rows: number) =>
  `More ${what} match than the ${rows} rows read. Narrow the period or the query, or raise limit.`;

/** What a search needs from the script that runs it. */
export type Run = {
  folder: string;
  /** When the script started, so that "30m" means the same in all its searches. */
  now: number;
  tencent: (call: unknown) => Promise<unknown>;
  /** The query with real values in place of stand-ins. */
  asSent: (query: string) => string;
  warn: (warning: string) => void;
};

export function readPeriod(
  call: { since?: string; from?: number; to?: number },
  now: number,
) {
  const { since } = call;
  if (since && (call.from !== undefined || call.to !== undefined)) {
    throw new Error("Give either since, or from and to");
  }
  const to = call.to ?? now;
  const length = since
    ? Number(since.slice(0, -1)) * UNITS[since.slice(-1) as keyof typeof UNITS]
    : 30 * UNITS.m;
  const from = call.from ?? to - length;
  if (from >= to) throw new Error("The start time must be before the end time");
  return { from, to };
}

/** A | outside quotes starts the SQL. */
export const hasSql = (query: string) =>
  query.replace(/"(\\.|[^"\\])*"|'(\\.|[^'\\])*'/g, "").includes("|");

/** Turns the logs of a service into the rows that a script gets. */
export function rowReader(
  { account, topicId, fields }: Service,
  service: string,
  extra?: string[],
) {
  return (log: Log) => {
    const whole = log.LogJson || log.RawLog || "";
    const values = readLog(whole);
    return {
      account,
      service,
      time: `${clock(log.Time, WIB)}+07:00`,
      traceId: readField(values, fields.traceId) || null,
      level: readField(values, fields.level) ?? null,
      // The whole log, so that evidence is never blank.
      message: readField(values, fields.message) ?? whole,
      ...(extra && {
        fields: Object.fromEntries(
          extra.map((field) => [field, readField(values, field) ?? null]),
        ),
      }),
      // The params of cls.DescribeLogContext, which reads BTime as UTC+8.
      context: {
        TopicId: topicId,
        BTime: clock(log.Time, WIB + UNITS.h).replace("T", " "),
        PkgId: log.PkgId,
        PkgLogId: Number(log.PkgLogId),
      },
    };
  };
}

export async function queryCls(input: unknown, run: Run) {
  const { now, tencent, asSent, warn } = run;
  const call = check(Query, input, "Invalid cls call");
  const { service: name, query, limit } = call;
  let { from, to } = readPeriod(call, now);
  for (const option of ["traceIds", "fields", "group"] as const) {
    if (call[option] && hasSql(query)) {
      throw new Error(`${option} can't be combined with SQL in the query`);
    }
  }

  const service = await readService(run.folder, name);
  const { account, topicId, fields } = service;
  if (!service.sharesTraceId) {
    warn(
      `${name} does not share its trace ID with the gateway, so an empty match proves nothing.`,
    );
  }

  let queries = [query];
  if (call.traceIds) {
    if (!fields.traceId) {
      throw new Error(`Set fields.traceId for ${name} in the service map`);
    }
    const ids = [...new Set(call.traceIds.filter((id) => id))];
    if (ids.length === 0) {
      const reason = call.traceIds.length
        ? "every trace ID given is null"
        : "the list of trace IDs is empty";
      warn(
        `${name} was not searched, because ${reason}. No rows here doesn't mean no errors.`,
      );
      return [];
    }
    const all = query.trim() === "" || query.trim() === "*";
    const combine = (anyId: string) =>
      all ? anyId : `(${query}) AND (${anyId})`;
    const size = (text: string) => Buffer.byteLength(asSent(text));
    const batches: string[][] = [];
    let bytes = 0;
    for (const id of ids) {
      const term = `${fields.traceId}:"${id}"`;
      const more = size(term) + " OR ".length;
      const batch = batches.at(-1);
      if (batch && batch.length < TRACE_ID_BATCH && bytes + more <= QUERY_BYTES)
        batch.push(term);
      else {
        batches.push([term]);
        bytes = size(combine(""));
      }
      bytes += more;
    }
    queries = batches.map((batch) => combine(batch.join(" OR ")));
    from -= TRACE_MARGIN;
    to = Math.max(to, Math.min(to + TRACE_MARGIN, now));
  }

  const labels = { account, service: name };
  const toRow = rowReader(service, name, call.fields);
  const rows: ReturnType<typeof toRow>[] = [];
  const failures = new Set<string>();
  let unread = false;
  /** Reads the logs of one query into rows, or resolves to its SQL result. */
  const read = async (QueryString: string) => {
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
    let count = 0;
    do {
      let found: Found;
      try {
        found = (await tencent({
          action: "cls.SearchLog",
          account,
          params: Context ? { ...params, Context } : params,
        })) as Found;
      } catch (error) {
        if (!(error instanceof CallFailed)) throw error;
        // What was read before is still evidence, so it is kept.
        failures.add(error.message);
        return;
      }
      checkSql(found, query, name, warn);
      // Grouped rows from SQL come all at once.
      if (found.Analysis) return found.AnalysisRecords ?? [];
      const results = found.Results ?? [];
      rows.push(...results.map(toRow));
      count += results.length;
      Context = found.ListOver ? undefined : found.Context;
      if (found.ListOver === false && (!Context || count >= limit)) {
        unread = true;
      }
    } while (Context && count < limit);
  };
  // The guard limits how many of these run at once. SQL is always one query.
  const [records] = await Promise.all(queries.map(read));
  if (records) {
    if (records.length > limit) warn(moreMatch(`${name} groups`, limit));
    return records.slice(0, limit).map((record) => {
      const columns = JSON.parse(record);
      // SQL can return a column named like a label, and both are kept.
      const free = Object.entries(labels).map(([label, value]) => [
        Object.hasOwn(columns, label) ? `searched_${label}` : label,
        value,
      ]);
      return { ...Object.fromEntries(free), ...columns };
    });
  }
  for (const failure of failures) {
    const kept = rows.length
      ? ` The ${Math.min(rows.length, limit)} ${name} rows that were read are kept, but others are missing.`
      : "";
    warn(`The result is incomplete. ${failure}${kept}`);
  }
  if (rows.length === 0 && failures.size === 0)
    warnUnmapped({ name, fields, query, warn });
  if (!fields.traceId) {
    warn(
      `fields.traceId is empty for ${name} in the service map, so its rows have no trace ID to match on.`,
    );
  } else if (rows.length > 0 && rows.every((row) => row.traceId === null)) {
    warn(
      `No ${name} row had the trace ID field "${fields.traceId}", so none can be matched. Check fields.traceId in the service map.`,
    );
  }
  // Each batch is newest first, so they have to be merged.
  if (queries.length > 1) rows.sort((a, b) => b.time.localeCompare(a.time));
  const kept = rows.slice(0, limit);
  if (unread || rows.length > limit) {
    const counts = call.group ? " The counts cover only those rows." : "";
    warn(moreMatch(`${name} logs`, kept.length) + counts);
    const found = new Set(kept.map((row) => row.traceId));
    const ids = new Set(call.traceIds?.filter((id) => id));
    const missing = [...ids].filter((id) => !found.has(id)).length;
    if (missing > 0) {
      warn(
        `${missing} of the ${ids.size} trace IDs have no ${name} row among those read. Search for them separately before you count them as unmatched.`,
      );
    }
  }
  return call.group ? groupRows(kept) : kept;
}
