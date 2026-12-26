// Counts rows that say the same thing, so that thousands of errors read as a few.
import { STAND_IN } from "./stand-ins.ts";

type Row = {
  account: string;
  service: string;
  time: string;
  traceId: unknown;
  level: unknown;
  message: unknown;
  fields?: Record<string, unknown>;
  context: object;
};

const MAX_MESSAGE = 300;
const VARYING = new RegExp(
  [
    STAND_IN.source,
    String.raw`[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`,
    String.raw`(?<![\da-z])(?=[a-f]*\d)[\da-f]{16,}(?![\da-z])`,
    // Left as it is: what looks like the HTTP status of an error, such as 502,
    // but not an ID or an amount such as id=502 or 502 ms. A colon can only come
    // before it as in "status":502, because 12:502 could be a time.
    String.raw`(?<status>(?:(?<=(?:status|code)\\*["']?:)|(?<![\w.:-]|\bid[=: ]{1,2}|#))(?:4[0-2]\d|43[01]|451|50\d|51[01])(?![\w:-]|\.\d|\s?(?:ms|s|sec|seconds|bytes|[km]b|%)(?!\w)))`,
    String.raw`\d+`,
  ].join("|"),
  "gi",
);

/** The first line of a message, with * for the parts that differ each time. */
function pattern(message: unknown) {
  const text = typeof message === "string" ? message : JSON.stringify(message);
  const [line = ""] = (text ?? "").trimStart().split(/[\r\n]/, 1);
  // Cut afterwards, because IDs differ in length.
  return line
    .replace(VARYING, (found, ...rest) => {
      const { status } = rest.at(-1) as { status?: string };
      if (status) return found;
      return STAND_IN.test(found) ? found.replace(/[a-p]{16}$/, "*") : "*";
    })
    .slice(0, MAX_MESSAGE);
}

/** The same for an extra field. One that holds a status stays as it is. */
function fieldPattern(name: string, value: unknown) {
  if (value === null) return null;
  return /(?:status|code)$/i.test(name) && /^[1-5]\d\d$/.test(String(value))
    ? String(value)
    : pattern(value);
}

/** The largest group first. Rows have to be newest first. */
export function groupRows(rows: Row[]) {
  const groups = Map.groupBy(
    rows.map((row) => ({
      row,
      message: pattern(row.message),
      fields:
        row.fields &&
        Object.fromEntries(
          Object.entries(row.fields).map(([name, value]) => [
            name,
            fieldPattern(name, value),
          ]),
        ),
    })),
    ({ row, message, fields }) => JSON.stringify([row.level, message, fields]),
  );
  return [...groups.values()]
    .map((group) => {
      const [{ row, message, fields }] = group as [(typeof group)[number]];
      const { account, service, level, context } = row;
      return {
        account,
        service,
        count: group.length,
        first: group.at(-1)?.row.time,
        last: row.time,
        level,
        message,
        ...(fields && { fields }),
        traceId: group.find((one) => one.row.traceId)?.row.traceId ?? null,
        context,
      };
    })
    .sort((a, b) => b.count - a.count);
}
