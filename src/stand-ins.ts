// Puts real values back in place of stand-ins in an outgoing call (ADR 0003).

/**
 * Every way each stand-in's real value was written in this session. Holds
 * customer data, so it stays in memory and is never written to disk.
 */
export type Seen = Map<string, Set<string>>;

export const STAND_IN = /(?:phone|nik|imsi|iccid|email|masked)_[a-p]{16}/;
const EACH = new RegExp(`(${STAND_IN.source})`, "g");
export const IS_STAND_IN = new RegExp(`^${STAND_IN.source}$`);
const MAX_VARIANTS = 100;

/** The real value as each service may have written it. */
function writings(standIn: string, seen: Seen): string[] {
  const found = seen.get(standIn);
  if (!found) {
    throw new Error(
      `The stand-in ${standIn} is from an earlier session, so its real value is no longer known. Rerun the query that showed it, then use the stand-in again.`,
    );
  }
  // The first one is normalized: for a phone number, only its digits.
  const [first = "", ...others] = found;
  if (!standIn.startsWith("phone_")) return [first, ...others];
  // Without the 62 that a landline is normalized with.
  const national = /^(?:62(?=[2-79])|(?=8))(\d{8,12})$/.exec(first)?.[1];
  const all = national
    ? ["", "0", "62", "+62", "0062"].map((prefix) => prefix + national)
    : [first, `+${first}`];
  return [...new Set([...all, ...others])];
}

/** Returns the params to send, and the real values that are now in them. */
export function putBack(params: unknown, seen: Seen) {
  const used = new Map<string, string>();
  const real = (standIn: string) => {
    const all = writings(standIn, seen);
    for (const value of all) used.set(value, standIn);
    return all;
  };

  /** The text once for every way of writing the stand-ins in it. */
  function variants(text: string, protect = (value: string) => value) {
    return text.split(EACH).reduce(
      (all, part) => {
        const options = IS_STAND_IN.test(part)
          ? real(part).map(protect)
          : [part];
        if (all.length * options.length > MAX_VARIANTS) {
          throw new Error(
            "Too many stand-ins in one text. Search for each of them separately.",
          );
        }
        return all.flatMap((start) => options.map((end) => start + end));
      },
      [""],
    );
  }

  /** The search part, before the first |. Always writes double quotes. */
  function search(query: string) {
    const protect = (value: string) => {
      // Tencent doesn't say whether a | inside quotes starts the SQL.
      if (value.includes("|")) {
        throw new Error(
          "The real value of this stand-in contains a character that can't be searched for safely. Search for something else in the same log, such as its trace ID.",
        );
      }
      return value.replace(/["*?\\]/g, "\\$&");
    };
    return query.replace(
      /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\s\S]|[^\s()"':\\])+|["']/g,
      (token) => {
        if (token === '"' || token === "'") {
          throw new Error(
            "A query with a stand-in needs its quotes closed, and can't have a | inside quotes.",
          );
        }
        if (!STAND_IN.test(token)) return token;
        const quote = token[0];
        let text = token;
        if (quote === '"') text = token.slice(1, -1);
        else if (quote === "'") {
          text = token
            .slice(1, -1)
            .replace(/\\[\s\S]|"/g, (found) =>
              found === '"' ? '\\"' : found === "\\'" ? "'" : found,
            );
        } else if (!IS_STAND_IN.test(token)) {
          throw new Error(
            `Write the stand-in in "${token}" on its own or inside quotes.`,
          );
        }
        const all = variants(text, protect).map((value) => `"${value}"`);
        return all.length > 1 ? `(${all.join(" OR ")})` : (all[0] as string);
      },
    );
  }

  /** The SQL part, where a stand-in can only be compared with. */
  function sql(query: string) {
    const refuse = (): never => {
      throw new Error(
        "In SQL, a stand-in only works in single quotes after =, !=, <>, IN ( or LIKE. For a number field, use cast(field as varchar) = '...'. Or use the stand-in in the search part, before the first |.",
      );
    };
    const protect = (value: string) => {
      // Tencent doesn't say whether a backslash escapes in its SQL.
      if (value.includes("\\")) {
        throw new Error(
          "The real value of this stand-in contains a character that can't be used safely in SQL. Use the stand-in in the search part, before the first |.",
        );
      }
      return value.replaceAll("'", "''");
    };
    let output = "";
    const tokens =
      query.match(
        /'(?:[^']|'')*'|"(?:[^"]|"")*"|--.*|\/\*[\s\S]*?(?:\*\/|$)|[^'"/-]+|[\s\S]/g,
      ) ?? [];
    for (const token of tokens) {
      if (token === "'" || token === '"') refuse();
      if (!STAND_IN.test(token)) {
        output += token;
        continue;
      }
      if (token[0] !== "'") refuse();
      const text = token.slice(1, -1);
      if (/\blike\s*$/i.test(output)) {
        output += `'${text.replace(EACH, (standIn, _, at: number) => {
          const all = real(standIn);
          // The shortest one is part of the others, as 812 is of 0812 and 62812.
          const shared = all.find((one) => all.every((it) => it.includes(one)));
          const fits = all.length === 1 || text[at - 1] === "%";
          if (!shared || !fits || /[%_]/.test(shared)) {
            throw new Error(
              `${standIn} can't be used in this LIKE. Write '%${standIn}%', or if you did, use the stand-in in the search part, before the first |.`,
            );
          }
          return protect(shared);
        })}'`;
        continue;
      }
      const list = variants(text, protect)
        .map((value) => `'${value}'`)
        .join(", ");
      if (/(?:!=|<>)\s*$/.test(output)) {
        output = output.replace(/\s*(?:!=|<>)\s*$/, () => ` NOT IN (${list})`);
      } else if (/(?<![<>=])=\s*$/.test(output)) {
        output = output.replace(/\s*=\s*$/, () => ` IN (${list})`);
      } else if (
        /\bin\s*\(\s*(?:(?:'(?:[^']|'')*'|[\w.+-]+)\s*,\s*)*$/i.test(output)
      ) {
        output += list;
      } else refuse();
    }
    return output;
  }

  function query(text: string) {
    if (!STAND_IN.test(text)) return text;
    const pipe = text.indexOf("|");
    if (pipe < 0) return search(text);
    return `${search(text.slice(0, pipe))}|${sql(text.slice(pipe + 1))}`;
  }

  function put(value: unknown, name = ""): unknown {
    if (typeof value === "string") {
      if (name === "QueryString" || name === "Query") return query(value);
      const all = variants(value);
      if (all.length === 1) return all[0];
      throw new Error(
        `A stand-in with more than one way of writing can't be used in ${name}.`,
      );
    }
    if (Array.isArray(value)) {
      // Any of the values in a list may match, so each way of writing is added.
      return value.flatMap((item) =>
        typeof item === "string" ? variants(item) : [put(item, name)],
      );
    }
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, put(item, key)]),
    );
  }

  const sent = put(params);
  if (used.size > 0 && (sent as { HighLight?: unknown })?.HighLight) {
    // It returns the real value in pieces.
    throw new Error("HighLight can't be combined with a stand-in.");
  }
  return { params: sent, used };
}

/**
 * Puts the stand-in back wherever one of the real values turns up, whatever its
 * case, quotes, escapes or spaces.
 */
export function hider(used: Map<string, string>) {
  // The longest first, so that no part of a value is left over.
  const values = [...used]
    .filter(([value]) => /[\p{L}\p{N}]/u.test(value))
    .sort(([a], [b]) => b.length - a.length);
  if (values.length === 0) return (text: string) => text;
  const patterns = values.map(([value]) => {
    const pattern = (value.match(/[\p{L}\p{N}]+/gu) ?? []).join(
      String.raw`(?:%[\da-f]{2}|(?<=\\)(?:u[\da-f]{4}|[nrt])|[^\p{L}\p{N}])+`,
    );
    // A short value is also part of many other words.
    return value.length > 3
      ? `(${pattern})`
      : String.raw`((?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}]))`;
  });
  const any = new RegExp([STAND_IN.source, ...patterns].join("|"), "giu");
  return (text: string) =>
    text.replace(any, (found, ...groups) => {
      const at = groups
        .slice(0, values.length)
        .findIndex((group) => group !== undefined);
      return values[at]?.[1] ?? found;
    });
}
