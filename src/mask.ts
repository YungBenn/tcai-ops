// Replaces customer identifiers with stand-ins and removes secrets (ADR 0003).
import { createHmac, randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "./guard.ts";
import { readServices } from "./services.ts";
import {
  hider,
  IS_STAND_IN,
  putBack,
  type Seen,
  STAND_IN,
} from "./stand-ins.ts";

const REMOVED = "[removed]";

// ---- Secrets ----

const SECRET_NAME =
  /pass[-_ ]?(?:word|wd|phrase|code)|pwd|kata[-_]?sandi|secret|token|cookie|credential|authorization|(?:api|access|private|encryption|signing|auth|client|app|master|session)[-_. ]?key|(?:jsession|phpsess)[-_]?id|(?:^|[^a-z])(?:pin|otp|jwt|csrf|puk|cvv)(?:$|[^a-z])|(?:^|[^a-z])(?:auth|pass)$/;

const isSecret = (name: string) =>
  SECRET_NAME.test(
    name
      .replace(/([a-z\d])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3_$2")
      .toLowerCase(),
  );

/**
 * Whether the path names a secret, as "password" does. The last two names count
 * together, because { api: { key } } holds an API key.
 */
const isSecretPath = (name: string, path: string) =>
  isSecret(name) || isSecret(path.split(".").slice(-2).join("."));

/**
 * Secrets that are recognisable without a field name.
 * ponytail: "the password is x" is missed. Mask the whole message field if a
 * service writes that.
 */
const removeKnownSecrets = (text: string) =>
  text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      REMOVED,
    )
    // The capital or digit tells a real value from "basic authentication".
    .replace(
      /\b(?:[Bb]earer|BEARER|[Bb]asic|BASIC)\s+(?=\S*[A-Z\d])[\w.~+/=-]{8,}/g,
      REMOVED,
    )
    // On a command line, as in --password x.
    .replace(
      /(--(?:password|secret|token|api-?key) +)(?:"[^"]*"?|'[^']*'?|[^\s-]\S*)/gi,
      `$1${REMOVED}`,
    )
    // A JWT. Every word with a dot is read once, which stays fast.
    .replace(/(?<![\w-])[\w-]+(?:\.[\w-]*)+/g, (word) => {
      const at = word.search(/(?<![A-Za-z\d])eyJ[\w-]/);
      return at >= 0 && word.includes(".", at)
        ? word.slice(0, at) + REMOVED
        : word;
    })
    .replace(/(?<![A-Za-z\d])(?:AKID|IKID|AKIA|ASIA)[A-Za-z\d]{12,}/g, REMOVED)
    // The password in scheme://user:password@host.
    .replace(/(:\/\/[^\s:/@"']*:)[^\s/"']+@/g, `$1${REMOVED}@`);

// ---- Customer identifiers ----

// Digits start here: not inside a longer number, after a decimal point or in
// the milliseconds of 12:00:05,021. In "%200812" the 20 is a URL-encoded space,
// not part of the number.
const START = String.raw`(?:(?<=%[\da-f]{2})|(?<![\d%])(?<!%[\da-f])(?<!\d\.)(?<!:\d\d,))`;
const digits = (separator: string) => `(?:${separator}\\d){6,9}(?!\\d)`;
/** A mobile number starts with 8, and a landline with its area code. */
const phone = (separator: string) =>
  `(?:${[
    String.raw`(?:(?:\+|00)?62[ ()-]{0,2}0?[ )-]{0,2}|0)?8\d(?:(?<=(?:0|62[ ()-]{0,3})8\d)${separator})?\d`,
    String.raw`(?:(?:\+|00)62[ ()-]{0,2}0?[ )-]{0,2}|62|0)[2-79]\d`,
  ].join("|")})${digits(separator)}`;
// ponytail: missed are 81.234.567.890 and 62.812.345.678, which could be amounts
// or IP addresses, and separators other than space, "-", "." and brackets. List
// the field under "mask" in the service map if a service writes those.
const DOTTED_PHONE = [
  // Two dots or a long last part, unlike a decimal number or a time.
  String.raw`(?=\+62|\d+\.\d+\.\d|0\d+\.\d{7})`,
  // A part of four digits, unlike an IP address or an amount.
  String.raw`(?=\+|0|[\d.]*\d{4})`,
  String.raw`(?:(?:(?:\+|00)?62[ .]?|0)?8|(?:(?:\+|00)?62[ .]?|0)[2-79])\d`,
  digits(String.raw`(?:\.(?=\d{3}))?`),
  String.raw`(?!\.\d)`,
].join("");
const IDENTIFIER = new RegExp(
  [
    // First, because it can start with a date or a UUID. An address that is only
    // a number is handled as that number.
    String.raw`(?<email>(?<![\p{L}\p{N}_.+-])(?!\+?\d+(?:@|%40))[\p{L}\p{N}_.+-]+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
    // Left intact: UUIDs, trace and span IDs, and dates.
    String.raw`(?<intact>[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`,
    String.raw`(?<![\da-z])[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}(?![\da-z])`,
    String.raw`(?:(?<=%[\da-f]{2})|(?<![\da-z%])(?<!%[\da-f]))(?:[\da-f]{32}|(?=\d*[a-f])[\da-f]{16,})(?![\da-z])`,
    String.raw`(?<!\d)(?:19|20)\d\d-[01]\d-[0-3]\d(?!\d))`,
    // Written in one piece, then with one kind of separator, then with any. The
    // order keeps a number that follows the phone number out of it.
    `(?<phone>${START}(?:${phone("")}`,
    `${phone(String.raw`(?:-(?=\d\d))?`)}(?!-\\d)`,
    `${phone(String.raw`(?: (?=\d\d))?`)}(?! \\d)`,
    `${phone(String.raw`(?:[ ()-]{1,2}(?=\d\d))?`)}`,
    DOTTED_PHONE,
    String.raw`\+[1-9](?:[ -]?\d){7,14}(?!\d)))`,
    String.raw`(?<iccid>${START}89\d{16,18}(?!\d))`,
    String.raw`(?<nik>${START}(?:\d{16}|\d{4}(?:[ -]\d{4}){3})(?!\d))`,
    String.raw`(?<imsi>${START}\d{15}(?!\d))`,
    String.raw`(?<numeric>(?<!\d)\+?\d+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
  ].join("|"),
  "giu",
);

/** A value that may stay as it is in a trace ID field: one plain token. */
const looksLikeId = (value: string) =>
  /^[\w.+-]+=*$/.test(value) &&
  removeKnownSecrets(value) === value &&
  !value.matchAll(IDENTIFIER).some(({ groups }) => groups?.phone);

/** One way of writing each identifier, so that it always gets one stand-in. */
function normalize(type: string, found: string) {
  if (type === "email") return found.replace("%40", "@").toLowerCase();
  const digits = found.replace(/\D/g, "");
  if (type !== "phone") return digits;
  // 812... for a mobile number, and 6221... for a landline.
  return digits
    .replace(/^(?:(?:00)?620?|0)(?=8)/, "")
    .replace(/^(?:(?:00)?620?|0)(?=[2-79])/, "62");
}

// ---- Field names inside text, such as password=x, "nik": 1 or <pin>1</pin> ----

const NAME =
  /<(?:[\w-]+:)?([\p{L}\p{N}_.-]+)(?:\s[^<>]*)?>|(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.-]+)\\*["']?\]?[ \t]*(?:=>|:=|[:=])[ \t]*/gu;
const CHAR = String.raw`[^\s,;&|"'<>(){}[\]\\]`;
// A < that starts an XML tag ends the value.
const SEPARATOR = String.raw`[,;&|"'>(){}[\]\\]|<(?!\/?[\p{L}_][\p{L}\p{N}_:.-]*[\s>/])`;
// The next field, unlike "RT: 01" in an address or the "https:" of a URL.
const FIELD = String.raw`(?!(?:[Nn]o|NO|RT|RW|rt|rw|[Bb]lok|[Kk]av|[Kk]el|[Kk]ec)\b)[\p{L}_][\p{L}\p{N}_.-]*\\*["']?\]?[ \t]*[:=](?!\/\/)`;
/** Text without quotes around it, up to the next field. */
const run = (separator: string) => {
  const more = `(?:${separator})+(?!${FIELD})${CHAR}+`;
  return `(?:${CHAR}+|${more})(?:${more})*`;
};
// ponytail: an unquoted secret ends at a space, and at a "," or "&" that is
// followed by what looks like a field, so a password such as "a b" or "a,b=c" is
// removed in part. Log it as JSON, or list the field that holds it under "mask".
const SECRET = run(SEPARATOR);
// Names and addresses have spaces. ponytail: a value ends with its line.
const MASKED = run(String.raw`[ \t]|${SEPARATOR}`);
const sticky = (pattern: string) => new RegExp(pattern, "uy");
const VALUES = {
  quoted: sticky(
    [
      String.raw`"[^"\\]*(?:(?:\\[\s\S]|"")[^"\\]*)*"?`,
      String.raw`'[^'\\]*(?:(?:\\[\s\S]|'')[^'\\]*)*'?`,
      // Escaped quotes: the closing one has as many backslashes as the first.
      String.raw`(\\+)(["'])[\s\S]*?(?:(?<!\\)\1\2|$)`,
    ].join("|"),
  ),
  /** An object, list or Name(...), up to its opening bracket. */
  opening: sticky(String.raw`[\p{L}\p{N}_.$@]*[{[(]`),
  secret: sticky(SECRET),
  masked: sticky(MASKED),
  cookie: sticky(`${SECRET}(?:; *${SECRET})*`),
  authorization: sticky(
    String.raw`(?:Digest|OAuth|[\w-]+-HMAC[\w-]*)\b[^\n]*|(?:(?:[A-Z][\w-]*|bearer|basic|token) +)?${SECRET}`,
  ),
  traceId: sticky(
    String.raw`(\\*["']|)([\da-f-]{16,}|[\dA-F-]{16,})\1(?![\p{L}\p{N}_.@%+-])`,
  ),
};

/** Where the bracket before `start` closes, or the end when the text is cut off. */
function closing(text: string, start: number) {
  const token = /(\\*)(["'])|([{[(])|[)\]}]/g;
  token.lastIndex = start;
  let depth = 1;
  let open: { slashes: number; quote: string } | undefined;
  for (let at = token.exec(text); at; at = token.exec(text)) {
    const [, { length: slashes } = "", quote] = at;
    if (open) {
      // More backslashes than the opening quote has are an escaped quote.
      const closes = slashes % (2 * (open.slashes + 1)) === open.slashes;
      if (quote === open.quote && closes) open = undefined;
    } else if (quote) {
      // Not the apostrophe in O'Brien.
      const before = text[at.index - 1] ?? "";
      if (quote === '"' || /[\s:,=([{]/.test(before)) open = { slashes, quote };
    } else {
      depth += at[3] ? 1 : -1;
      if (depth === 0) return token.lastIndex;
    }
  }
  return text.length;
}

// Brackets and closing XML tags, which show what a field is in. Short strings are
// matched too, so that a bracket inside one doesn't count.
const NESTING =
  /(?<=[[,:=]\s{0,9})(\\*)(["'])[^"'\\:=]*\1\2|<\/|([{[(])|[)\]}]/g;

/** The end is enough to compare with, and keeps deeply nested data fast. */
const joinPath = (path: string, name: string) =>
  (path ? `${path}.${name}` : name).slice(-300);

// ---- Rules for one call ----

type Kind = "intact" | "secret" | "masked" | undefined;
type Rules = {
  /** Extra fields that the service map lists. */
  masked: string[];
  /** The service's own trace ID field, for each service that is searched. */
  traceIds: string[];
  sql: string;
};

/** Values of Tencent itself, needed as they are for a following call. */
const TENCENT_FIELDS = new Set(
  "Context RequestId TopicId LogsetId PkgId PkgLogId Time BTime".split(" "),
);
const TRACE_NAME = /(?:trace|span)[-_.]?id$/i;
const TRACE_VALUE = /^[\da-f-]{16,}$/i;

/** Whether this is the field, or something inside it. */
const isField = (path: string, field: string) =>
  `.${path}.`.toLowerCase().includes(`.${field.toLowerCase()}.`);

const mentions = (name: string, before = "") =>
  new RegExp(
    `${before}(?<![\\p{L}\\p{N}_])${RegExp.escape(name)}(?![\\p{L}\\p{N}_])`,
    "giu",
  );

/** Whether SQL may have put other data under this name. */
function isRenamed(sql: string, name: string) {
  const all = sql.match(mentions(name))?.length ?? 0;
  if (all === 0) return false;
  if (
    /\b(?:with|unnest|union|intersect|except)\b|\)\s*(?:as\s+)?\w+\s*\(/i.test(
      sql,
    )
  ) {
    return true;
  }
  // The field itself follows one of these. Anything else could be an alias.
  const plain = mentions(
    name,
    String.raw`(?:\b(?:select|distinct|by|where|and|or)\s+|,\s*)"?`,
  );
  return (sql.match(plain)?.length ?? 0) < all;
}

// ponytail: SQL that splits an identifier, such as substr(msisdn, 1, 6) next to
// substr(msisdn, 7), returns it in pieces that no pattern finds. The guard
// prevents mistakes, not a hostile agent (ADR 0001). Listing the field under
// "mask" in the service map refuses such SQL.
function refuseSql({ sql, masked }: Rules) {
  // "api"."key" and ["api"]["key"] name the same field as api.key.
  const plain = sql
    .replace(/["'`\]]/g, "")
    .replaceAll("[", ".")
    .replace(/(?<!\s)\s*\.\s*/g, ".");
  // Any part of "customer.name", because SQL can also return the whole customer.
  const field =
    masked
      .flatMap((name) => [name, ...name.split(".")])
      .find((name) => name && mentions(name).test(sql)) ??
    `${sql}\n${plain}`.match(/[\p{L}\p{N}_.-]+/gu)?.find(isSecret);
  if (field) {
    throw new Error(
      `SQL can't name the masked or secret field "${field}", not even inside quotes. Leave it out, or move it to the search part before the first |.`,
    );
  }
}

type Call = {
  params?: {
    TopicId?: unknown;
    Topics?: unknown;
    QueryString?: unknown;
    Query?: unknown;
  };
} | null;

async function readRules(folder: string, call: unknown): Promise<Rules> {
  const params = (call as Call)?.params ?? {};
  const topics = [
    params.TopicId,
    ...(Array.isArray(params.Topics)
      ? params.Topics.map((topic) => topic?.TopicId)
      : []),
  ];
  const services = Object.values((await readServices(folder)) ?? {}).filter(
    ({ topicId }) => topics.includes(topicId),
  );
  // Tencent doesn't say whether a | inside quotes starts the SQL, so it counts.
  const sql = [params.QueryString, params.Query]
    .map((query) => /\|([\s\S]*)/.exec(String(query ?? ""))?.[1] ?? "")
    .join("\n")
    .trim();
  return {
    masked: services.flatMap(({ mask }) => mask ?? []),
    traceIds: services.map(({ fields }) => fields.traceId).filter(Boolean),
    sql,
  };
}

function maskWith(secret: string, rules: Rules, seen: Seen) {
  let hide = (text: string) => text;
  let revealed = "";

  /** `written` is the real value as it was found, before normalizing. */
  const standIn = (type: string, real: string, written = real) => {
    const hash = createHmac("sha256", secret).update(`${type}:${real}`);
    // Only letters, so that a stand-in never looks like a number itself.
    const letters = hash
      .digest("hex")
      .slice(0, 16)
      .replace(/./g, (digit) =>
        String.fromCharCode(97 + Number.parseInt(digit, 16)),
      );
    const name = `${type}_${letters}`;
    const writings = seen.get(name);
    if (writings) writings.add(written);
    else seen.set(name, new Set([real, written]));
    return name;
  };

  const identifiers = (text: string) =>
    text.replace(IDENTIFIER, (found, ...rest) => {
      const groups = rest.at(-1) as Record<string, string | undefined>;
      if (groups.intact) return found;
      const name = Object.keys(groups).find((group) => groups[group]) ?? "";
      const type = name === "numeric" ? "email" : name;
      return standIn(type, normalize(type, found), found);
    });

  /** The whole value of an extra field. A phone number stays recognisable. */
  const wholeValue = (value: string) => {
    const masked = identifiers(value.trim());
    return IS_STAND_IN.test(masked) ? masked : standIn("masked", value.trim());
  };

  const renamed = new Map<string, boolean>();
  const isOriginal = (name: string) => {
    let known = renamed.get(name);
    if (known === undefined) {
      known = isRenamed(rules.sql, name);
      renamed.set(name, known);
    }
    return !known;
  };

  function classify(name: string, path: string, value: () => string): Kind {
    if (isSecretPath(name, path)) return "secret";
    if (rules.masked.some((field) => isField(path, field))) return "masked";
    if (!TRACE_NAME.test(name)) return;
    const id = value();
    if (TRACE_VALUE.test(id) && looksLikeId(id) && isOriginal(name))
      return "intact";
  }

  /**
   * Whether this is the service's own trace ID. Only for a field of the log
   * itself, because the same name can mean something else deeper in or in text.
   */
  const isTraceId = (name: string, path: string, value: string) =>
    rules.traceIds.some((id) => id.toLowerCase() === path.toLowerCase()) &&
    isOriginal(name) &&
    looksLikeId(value);

  const text = (input: string, path = "") => hide(maskText(input, path));

  /** `path` is the field that holds the text. */
  function maskText(input: string, path = ""): string {
    const whole = removeKnownSecrets(input);
    let output = "";
    let done = 0;

    const match = (pattern: RegExp, from: number) => {
      pattern.lastIndex = from;
      return pattern.exec(whole);
    };
    const endOf = (pattern: RegExp, from: number) =>
      from + (match(pattern, from)?.[0].length ?? 0);

    /** Where the value of a secret or masked field ends. */
    const endOfValue = (
      kind: "secret" | "masked",
      name: string,
      from: number,
    ) => {
      let end = endOf(VALUES.quoted, from);
      if (end === from) {
        const inside = endOf(VALUES.opening, from);
        if (inside > from) end = closing(whole, inside);
        // An address can go on after a bracket.
        if (kind === "masked" && inside > from + 1)
          return endOf(VALUES.masked, end);
      }
      if (end > from) {
        // Text stuck to the closing quote or bracket belongs to the value.
        return /[\p{L}\p{N}]/u.test(whole[end] ?? "")
          ? endOf(VALUES[kind], end)
          : end;
      }
      if (kind === "secret" && /cookie/i.test(name))
        return endOf(VALUES.cookie, from);
      if (kind === "secret" && /authorization/i.test(name))
        return endOf(VALUES.authorization, from);
      return endOf(VALUES[kind], from);
    };
    const endOfElement = (name: string, from: number) => {
      const end = new RegExp(
        `</(?:[\\w-]+:)?${RegExp.escape(name)}\\s*>`,
        "gu",
      );
      return match(end, from)?.index ?? whole.length;
    };

    // The fields that the text is inside of at this point.
    const parents: string[] = [];
    let parent = path;
    // Kept until it is passed, so that the text is searched only once.
    let bracket = match(NESTING, 0);
    const skipTo = (to: number) => {
      if (bracket && bracket.index < to) bracket = match(NESTING, to);
    };
    const nest = (to: number) => {
      for (; bracket && bracket.index < to; bracket = NESTING.exec(whole)) {
        if (bracket[3]) parents.push(parent);
        else if (bracket[2] === undefined) {
          parents.pop();
          parent = parents.at(-1) ?? path;
        }
      }
    };

    NAME.lastIndex = 0;
    for (let at = NAME.exec(whole); at; at = NAME.exec(whole)) {
      const tag = at[1];
      const name = (tag ?? at[2]) as string;
      const start = NAME.lastIndex;
      nest(at.index);
      const field = joinPath(parents.at(-1) ?? path, name);
      const id = () => (tag ? null : match(VALUES.traceId, start));
      // The value is only read when the name asks for it, to stay fast.
      const kind = classify(name, field, () => id()?.[2] ?? "");
      let end = start;
      if (kind === "intact") end += id()?.[0].length ?? 0;
      else if (kind && !tag) end = endOfValue(kind, name, start);
      else if (kind && !at[0].endsWith("/>")) end = endOfElement(name, start);

      const found = whole.slice(start, end);
      const bare = found.replace(/^\\*["']|\\*["']$/g, "").trim();
      if (!kind || /^(?:null|undefined)?$/i.test(bare)) {
        parent = field;
        if (tag) {
          if (!at[0].endsWith("/>")) parents.push(field);
          skipTo(start);
          // The tag can have attributes that need a look of their own.
          NAME.lastIndex = at.index + 1;
        }
        continue;
      }
      const quote = /^\\*["']/.exec(found)?.[0] ?? "";
      const replacement = {
        intact: found,
        secret: quote + REMOVED + quote,
        masked: quote + wholeValue(bare) + quote,
      }[kind];
      output += identifiers(whole.slice(done, start)) + replacement;
      done = end;
      skipTo(end);
      NAME.lastIndex = end;
    }
    return output + identifiers(whole.slice(done));
  }

  /** `inLog` is false for the parts of a response that Tencent itself wrote. */
  function mask(value: unknown, name = "", path = "", inLog = false): unknown {
    if (value === null || value === undefined || value === "") return value;
    if (name) {
      const plain = typeof value === "object" ? "" : String(value);
      if (isTraceId(name, path, plain)) return value;
      const kind = classify(name, path, () => plain);
      if (kind === "intact" && plain) return value;
      if (kind === "secret" && typeof value !== "boolean") return REMOVED;
      if (kind === "masked") return wholeValue(plain || JSON.stringify(value));
    }
    if (typeof value === "string") {
      if (/^\s*[[{"]/.test(value)) {
        let nested: unknown;
        try {
          nested = parseJson(value);
        } catch {
          return text(value, path);
        }
        // A log starts here, so its own fields have no path before them.
        return JSON.stringify(mask(nested, "", inLog ? path : "", true));
      }
      return text(value, path);
    }
    if (typeof value === "number") {
      const masked = hide(
        Number.isInteger(value) ? identifiers(String(value)) : String(value),
      );
      return masked === String(value) ? value : masked;
    }
    if (Array.isArray(value)) {
      return value.map((item) => mask(item, "", path, inLog));
    }
    if (typeof value !== "object") return value;

    const entries = Object.entries(value);
    // A field can also be written as { Key: "password", Value: "x" }.
    const label = entries.find(
      ([key, item]) =>
        /^(?:key|name|keyname|field|header)$/i.test(key) &&
        typeof item === "string",
    )?.[1] as string | undefined;
    return Object.fromEntries(
      entries.map(([key, item]) => {
        if (!inLog && TENCENT_FIELDS.has(key) && typeof item !== "object") {
          return [key, item];
        }
        const labelled = label && /^values?$/i.test(key);
        const field = labelled ? label : key;
        return [
          text(key),
          // Outside a log, a labelled value is a column of an SQL result.
          mask(
            item,
            field,
            labelled && !inLog ? field : joinPath(path, field),
            inLog,
          ),
        ];
      }),
    );
  }

  /**
   * The params with real values in place of stand-ins. From then on, those
   * values are hidden wherever they turn up, also where no pattern or field name
   * would find them.
   */
  function reveal(params: unknown) {
    const { params: sent, used } = putBack(params, seen);
    // Masking can change part of a value before it is looked for.
    for (const [value, name] of [...used]) used.set(maskText(value), name);
    hide = hider(used);
    revealed = [...used.keys()].join("\n").toLowerCase();
    return sent;
  }

  /** An error can also repeat a real value in part. */
  const error = (message: string) =>
    text(message).replace(
      new RegExp(`${STAND_IN.source}|[\\p{L}\\p{N}]{3,}`, "gu"),
      (word) =>
        !IS_STAND_IN.test(word) && revealed.includes(word.toLowerCase())
          ? REMOVED
          : word,
    );

  return {
    text,
    mask: (response: unknown) => mask(response),
    // All of it was written by the script, so no field is passed over.
    params: (written: unknown) => mask(written, "", "", true),
    reveal,
    error,
  };
}

// ---- The secret behind the stand-ins ----

/** Created on first use, and then kept, so stand-ins stay the same. */
async function readSecret(folder: string) {
  const path = join(folder, "stand-in-secret");
  const read = async () => {
    const secret = (await readFile(path, "utf8")).trim();
    if (/^[\da-f]{64}$/.test(secret)) return secret;
    throw new Error(
      `The stand-in secret ${path} is damaged. Delete it to get a new one; stand-ins will then differ from earlier ones.`,
    );
  };
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = join(
    folder,
    `stand-in-secret.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await writeFile(temporary, randomBytes(32).toString("hex"), {
      mode: 0o600,
      flag: "wx",
    });
    // Unlike a rename, a link never replaces a secret that another session
    // created in the meantime.
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return read();
}

export async function loadMasker(folder: string, seen: Seen) {
  const secret = await readSecret(folder);
  return {
    text: maskWith(secret, { masked: [], traceIds: [], sql: "" }, seen).text,
    /** Refuses a call whose SQL could get around masking. */
    async rulesFor(call: unknown) {
      const rules = await readRules(folder, call);
      refuseSql(rules);
      return maskWith(secret, rules, seen);
    },
  };
}
