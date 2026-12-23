// Turns what a script returned into the text Claude reads.

// ponytail: counts 4 characters as one token. Count real tokens if answers run larger.
export const MAX_TOKENS = 6_000;
const MAX_CHARS = MAX_TOKENS * 4;
const MAX_VALUE = 2_000;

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

function table(rows: Row[], shorten: (text: string) => string) {
  const flat = rows.map((row) => new Map(cells(row)));
  const columns = [...new Set(flat.flatMap((row) => [...row.keys()]))];
  const line = (values: string[]) => values.map(escapeCell).join("|");
  return [
    line(columns),
    ...flat.map((row) =>
      line(
        columns.map((column) => {
          const value = row.get(column) ?? "";
          return shorten(
            typeof value === "string" ? value : JSON.stringify(value),
          );
        }),
      ),
    ),
  ];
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
  const whole = rows ? table(rows, (cell) => cell).join("\n") : text;
  if (whole.length <= MAX_CHARS) return whole;

  let shortened = false;
  const shorten = (long: string) => {
    if (long.length <= MAX_VALUE) return long;
    shortened = true;
    return `${long.slice(0, MAX_VALUE)}…[shortened from ${long.length} characters]`;
  };
  const lines = rows
    ? table(rows, shorten)
    : [
        value === undefined
          ? text
          : JSON.stringify(value, (_, part) =>
              typeof part === "string" ? shorten(part) : part,
            ),
      ];
  if (shortened) warn('Long values were shortened and marked "[shortened".');
  const full = lines.join("\n");
  if (full.length <= MAX_CHARS) return full;

  if (!rows) {
    warn(
      `The answer was shortened: showing the first ${MAX_CHARS} of ${full.length} characters. Narrow the question to see the rest.`,
    );
    return full.slice(0, MAX_CHARS);
  }
  // The first line holds the column names.
  let size = (lines[0] as string).length;
  let shown = 0;
  for (const line of lines.slice(1)) {
    size += line.length + 1;
    if (size > MAX_CHARS) break;
    shown += 1;
  }
  const count = `showing ${shown || 1} of ${rows.length} rows`;
  warn(
    shown
      ? `The answer was shortened: ${count}. Narrow the question to see the rest.`
      : `The answer was shortened: ${count}, and that one is cut off. Return fewer columns.`,
  );
  return shown
    ? lines.slice(0, shown + 1).join("\n")
    : full.slice(0, MAX_CHARS);
}
