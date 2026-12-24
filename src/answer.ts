// Turns what a script returned into the text Claude reads.

// ponytail: counts 4 characters as one token. Count real tokens if answers run larger.
export const MAX_TOKENS = 6_000;
const MAX_CHARS = MAX_TOKENS * 4;
const MAX_VALUE = 2_000;
// From this many rows on, a value that never changes is written once, on top.
const MIN_SHARED = 3;

type Row = Record<string, unknown>;
const isObject = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Nested objects become columns such as "error.message". */
function cells(row: Row, prefix = ""): [string, unknown][] {
  return Object.entries(row).flatMap(([key, value]) =>
    isObject(value) && Object.keys(value).length > 0
      ? cells(value, `${prefix}${key}.`)
      : [[`${prefix}${key}`, value]],
  );
}

const ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  "|": "\\|",
  "\n": "\\n",
  "\r": "\\r",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};
const escapeCell = (text: string) =>
  text.replace(/[\\|\n\r\u2028\u2029]/g, (found) => ESCAPES[found] as string);

/** The lines above the rows, which are always shown, and a line for each row. */
type Table = { head: string[]; body: string[] };

function table(rows: Row[], shorten: (text: string) => string): Table {
  const write = (value: unknown) =>
    escapeCell(
      shorten(typeof value === "string" ? value : JSON.stringify(value)),
    );
  const flat = rows.map(
    (row) =>
      new Map(cells(row).map(([name, value]) => [name, write(value ?? "")])),
  );
  const columns = [...new Set(flat.flatMap((row) => [...row.keys()]))];
  const cell = (row: Map<string, string>, column: string) =>
    row.get(column) ?? "";
  const first = flat[0] as Map<string, string>;
  const same = new Set(
    rows.length < MIN_SHARED
      ? []
      : columns.filter((column) =>
          flat.every((row) => cell(row, column) === cell(first, column)),
        ),
  );
  // Rows that are all equal still need a column.
  if (same.size === columns.length) same.clear();
  const varying = columns.filter((column) => !same.has(column));
  const shared = [...same].map(
    (column) => `${escapeCell(column)}=${cell(first, column)}`,
  );
  return {
    head: [
      ...(shared.length ? [`Same in every row: ${shared.join("|")}`] : []),
      varying.map(escapeCell).join("|"),
    ],
    body: flat.map((row) =>
      varying.map((column) => cell(row, column)).join("|"),
    ),
  };
}

/** Keeps the answer within the size cap, and warns about anything left out. */
export function formatAnswer(text: string, warn: (warning: string) => void) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Not JSON: an error, or a script that returned nothing.
  }
  const rows =
    Array.isArray(value) &&
    value.every(isObject) &&
    value.some((row) => Object.keys(row).length > 0)
      ? (value as Row[])
      : undefined;
  const join = ({ head, body }: Table) => [...head, ...body].join("\n");
  const whole = rows ? join(table(rows, (cell) => cell)) : text;
  if (whole.length <= MAX_CHARS) return whole;

  let shortened = false;
  const shorten = (long: string) => {
    if (long.length <= MAX_VALUE) return long;
    shortened = true;
    return `${long.slice(0, MAX_VALUE)}…[shortened from ${long.length} characters]`;
  };
  const shorter = rows && table(rows, shorten);
  const full = shorter
    ? join(shorter)
    : value === undefined
      ? text
      : JSON.stringify(value, (_, part) =>
          typeof part === "string" ? shorten(part) : part,
        );
  if (shortened) warn('Long values were shortened and marked "[shortened".');
  if (full.length <= MAX_CHARS) return full;

  if (!shorter) {
    warn(
      `The answer was shortened: showing the first ${MAX_CHARS} of ${full.length} characters. Narrow the question to see the rest.`,
    );
    return full.slice(0, MAX_CHARS);
  }
  const { head, body } = shorter;
  let size = head.join("\n").length;
  let shown = 0;
  for (const line of body) {
    size += line.length + 1;
    if (size > MAX_CHARS) break;
    shown += 1;
  }
  const count = `showing ${shown || 1} of ${body.length} rows`;
  warn(
    shown
      ? `The answer was shortened: ${count}. Narrow the question to see the rest.`
      : `The answer was shortened: ${count}, and that one is cut off. Return fewer columns.`,
  );
  return shown
    ? [...head, ...body.slice(0, shown)].join("\n")
    : full.slice(0, MAX_CHARS);
}
