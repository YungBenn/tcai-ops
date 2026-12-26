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

// A node's startup script (UserScript) can hold passwords, and Tencent returns it
// in base64, where no pattern finds them. So it is removed as a whole.

const SECRET_NAME =
  /pass[-_ ]?(?:word|wd|phrase|code)|pwd|kata[-_]?sandi|secret|token|cookie|credential|authorization|(?:api|access|private|encryption|signing|auth|client|app|master|session)[-_. ]?key|(?:jsession|phpsess)[-_]?id|user[-_]?script|(?:^|[^a-z])(?:(?:m|u|user)?pin|pincode|otp|jwt|csrf|puk|cvv)(?:$|[^a-z])|(?:^|[^a-z])(?:auth|pass)$/;

const isSecret = (name: string) =>
  SECRET_NAME.test(
    name
      .replace(/([a-z\d])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3_$2")
      .toLowerCase(),
  );

/** The last two names of a path. Splitting a long path would be slow. */
function lastTwo(path: string) {
  const last = path.lastIndexOf(".");
  return last > 0 ? path.slice(path.lastIndexOf(".", last - 1) + 1) : path;
}

/**
 * Whether the path names a secret, as "password" does. The last two names count
 * together, because { api: { key } } holds an API key.
 */
const isSecretPath = (name: string, path: string) =>
  isSecret(name) || isSecret(lastTwo(path));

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
    // On a command line, as in --password x or --db-password x.
    .replace(
      /((?:(?<![\w-])--[\w-]*-|--)(?:password|secret|token|api-?key) +)(?:"[^"]*"?|'[^']*'?|[^\s-]\S*)/gi,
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
const START = String.raw`(?=[+\d])(?:(?<=%[\da-f]{2})|(?<![\d%])(?<!%[\da-f])(?<!\d\.)(?<!:\d\d,(?=\d{3}(?!\d))))`;
/** A date before a time, as in 20261223 091530. */
const AFTER_DATE = String.raw`(?<=(?<!\d)(?:\d\d)?\d\d[-/.]?[01]\d[-/.]?[0-3]\d[\sT_-])`;
const TIME = String.raw`0\d[0-5]\d[0-5]\d`;
const NOT_TIME = String.raw`(?!(?=${TIME}(?:\d{3})?(?!\d))${AFTER_DATE})`;
const NOT_STATUS = String.raw`(?<!(?<!\d)[1-5]\d\d )`;
// Log columns such as "200 8123 45 120" also start with 8 or 62. With spaces and
// no 0 or + in front, 8 needs the groups of a phone number, without another phone
// number starting in them, and neither may follow an HTTP status.
const NOT_COLUMNS = String.raw`(?=[+0]|(?<=%2B)|${NOT_STATUS}(?:62|8\d{2,3}[ ()-]{1,2}(?!(?:\d{3,4} )?\(?0[2-9]\d{1,2}[ )-]{1,2}\d{3,4}[ -]?\d{3})\d{3}))`;
/** A mobile number starts with 8, and a landline with its area code. */
const phone = (between: string) => {
  const separator = between && String.raw`(?:${between}(?=\d\d))?`;
  const digits = String.raw`(?:${separator}\d){6,9}(?!\d)`;
  return `(?:${[
    String.raw`${/ /.test(between) ? NOT_COLUMNS : ""}(?:(?:\+|00)?62[ ()-]{0,2}0?[ )-]{0,2}|0)?8\d(?:(?<=(?:0|62[ ()-]{0,3})8\d)${separator})?\d${digits}`,
    String.raw`(?:\+|00|(?<=%2B))62[ ()-]{0,2}0?[ )-]{0,2}[2-79]\d${digits}`,
    // A separator only counts after the area code, unlike in the time 091530 123456.
    between
      ? String.raw`0[2-79]\d\d?${between}\d(?:${separator}\d){5,7}(?!\d)`
      : String.raw`(?!(?=${TIME}\d{6}(?!\d))${AFTER_DATE})0[2-79]\d{8,10}(?!\d)`,
  ].join("|")})`;
};
// ponytail: 62 without + or 00 can also start an amount. It counts as a landline
// with 11 to 13 digits that don't end in 000, or in groups such as
// 62 21 1234 5678. An amount such as 62475350125 is masked too.
const BARE_LANDLINE = String.raw`(?:62[2-79]\d{8,10}|(?=62)${NOT_STATUS}62(?:[ ()-]{1,2}[2-79]\d\d?[ ()-]{1,2}|[2-79]\d\d?-)\d{3,4}[ -]?\d{3,4})(?!\d)(?<!000)`;
// ponytail: missed are 81.234.567.890 and 62.812.345.678, which could be amounts
// or IP addresses, and separators other than space, "-", "." and brackets. List
// the field under "mask" in the service map if a service writes those.
const DOTTED_PHONE = [
  // Not a time with a fraction, as in 091530.1234567.
  String.raw`(?!0\d{5}\.)`,
  // Two dots or a long last part, unlike a decimal number or a time.
  String.raw`(?=\+62|\d+\.\d+\.\d|0\d+\.\d{7})`,
  // A part of four digits, unlike an IP address or an amount.
  String.raw`(?=\+|0|[\d.]*\d{4})`,
  String.raw`(?:(?:(?:\+|00)?62[ .]?|0)?8|(?:(?:\+|00)?62[ .]?|0)[2-79])\d`,
  String.raw`(?:(?:\.(?=\d{3}))?\d){6,9}(?!\d)`,
  String.raw`(?!\.\d)`,
].join("");
const IDENTIFIER = new RegExp(
  [
    // First, because it can start with a date or a UUID. An address that is only
    // a number is handled as that number. It can follow a URL-encoded character,
    // and %2B is the + in it.
    String.raw`(?<email>(?:(?<=%(?!2B)[0-7][\da-f])|(?<![\p{L}\p{N}_.+-])(?!(?<=%)[0-7][\da-f]))(?!(?:\+|%2B)?\d+(?:@|%40))(?:[\p{L}\p{N}_.+-]|%2B)+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
    // Left intact: UUIDs, trace and span IDs, and dates.
    String.raw`(?<intact>[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`,
    String.raw`(?<![\da-z])[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}(?![\da-z])`,
    String.raw`(?:(?<=%[\da-f]{2})|(?<![\da-z%])(?<!%[\da-f]))(?:[\da-f]{32}|(?=\d*[a-f])(?!(?:89\d{16,18}|\d{15})f(?![\da-z]))[\da-f]{16,})(?![\da-z])`,
    String.raw`(?<!\d)(?:19|20)\d\d-[01]\d-[0-3]\d(?!\d))`,
    // Written in one piece, then with one kind of separator, then with any. The
    // order keeps a number that follows the phone number out of it.
    `(?<phone>${START}${NOT_TIME}(?:${phone("")}`,
    `${phone("-")}(?!-\\d)`,
    `${phone(" ")}(?! \\d)`,
    phone("[ ()-]{1,2}"),
    BARE_LANDLINE,
    DOTTED_PHONE,
    String.raw`\+[1-9](?:[ -]?\d){7,14}(?!\d)))`,
    // A SIM card pads these two with an F.
    String.raw`(?<iccid>${START}89\d{16,18}(?!\d)(?:f(?![\da-z]))?)`,
    String.raw`(?<nik>${START}(?:\d{16}|(?!(?:\d{4}[ -]){2,3}08\d\d[ -]\d{3,4}[ -]\d{3})\d{4}(?:[ -]\d{4}){3})(?!\d))`,
    String.raw`(?<imsi>${START}\d{15}(?!\d)(?:f(?![\da-z]))?)`,
    String.raw`(?<numeric>(?<!\d)\+?\d+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
  ].join("|"),
  "giu",
);

/** A value that may stay as it is in a trace ID field: one plain token. */
const looksLikeId = (value: string) =>
  /^[\w.+-]+=*$/.test(value) &&
  removeKnownSecrets(value) === value &&
  // Digits inside a longer ID are not a phone number.
  !value
    .matchAll(IDENTIFIER)
    .some(({ 0: found, groups }) => groups?.phone && found === value);

/** One way of writing each identifier, so that it always gets one stand-in. */
function normalize(type: string, found: string) {
  if (type === "email")
    return found.replace("%40", "@").replace(/%2B/gi, "+").toLowerCase();
  const digits = found.replace(/\D/g, "");
  if (type !== "phone") return digits;
  // 812... for a mobile number, and 6221... for a landline.
  return digits
    .replace(/^(?:(?:00)?620?|0)(?=8)/, "")
    .replace(/^(?:(?:00)?620?|0)(?=[2-79])/, "62");
}

// ---- Fields inside a URL-encoded value, such as ?next=%2Fa%3Fpassword%3Dx ----

const ENCODED_NAME = new RegExp(
  [
    String.raw`(?:(?<=%[\da-f]{2})|(?<![\p{L}\p{N}_.%-]))([\p{L}\p{N}_.-]+)`,
    String.raw`(?:%(?:25)*(?:5C|22|27|5D))*(?:%(?:25)*20|\+)*%((?:25)*)(?:3D|3A)(?:%(?:25)*20|\+)*`,
  ].join(""),
  "giu",
);
/**
 * The value: up to its own closing quote, an encoded "&" or the "," before the
 * next JSON name. `level` has a 25 for each extra time that it was encoded.
 */
const encodedValue = (level: string) => {
  const char = String.raw`[^\s&"<>\\|,;]`;
  const [slash, quote, and, comma] = ["5C", "22", "26", "2C"].map(
    (code) => `%${level}${code}`,
  );
  return new RegExp(
    [
      `((?:${slash})*${quote})((?:(?!\\1)(?:${slash}(?:${slash}|${quote})|${char}))*)`,
      `()((?:(?!${and}|${comma}${quote})${char})+)`,
    ].join("|"),
    "iuy",
  );
};

function decoded(value: string) {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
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
// ponytail: an unquoted secret ends at a space, at a "," or "&" that is followed
// by what looks like a field, and where endOfLayout sees the end of a column. So
// a password such as "a b", "a,b=c" or "a|b|c" is removed in part. Log it as
// JSON, or list the field that holds it under "mask".
const SECRET = run(SEPARATOR);
// Names and addresses have spaces. ponytail: a value ends with its line or a tab.
const MASKED = run(` |${SEPARATOR}`);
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
    String.raw`(?:Digest|OAuth|[\w-]+-HMAC[\w-]*)\b[^\n\t]*|(?:(?:[A-Z][\w-]*|bearer|basic|token) +)?${SECRET}`,
  ),
  label: sticky(String.raw`\\*["']?(${CHAR}{1,100})`),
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

// ---- Where a column of the log's own layout ends, as in |token=x|POST| ----

const DELIMITER = /[|;()[\]{}]|(?<= )-+ |(?<!\\)\\*["'](?=\s*[,;|]\s*\\*["'])/g;
const CLOSES: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
// A single | without spaces could be part of a password.
const PIPE_COLUMN = /(?<=[ \t]|\|[^\n|]*)\||\|(?=[ \t]|[^\n|]*\|)/y;
const PIPE_WITH_SPACE = /(?<=[ \t])\||\|(?=[ \t])/y;
const SEMICOLON_COLUMNS = /(?:;[^\s;]*){2};/y;
// "; order failed" and " - ERROR", unlike the "; RT 01" or " - Jakarta" of an address.
const MESSAGE =
  /[;-]+ ?(?:(?:ERROR|WARN|INFO|DEBUG|FATAL)|(?!(?:no|rt|rw|blok|kav|kel|kec|kota|kab|desa|lantai|lt|dekat|depan|belakang|samping|gang|gg|jl|jalan|gedung|perum)\b)\p{Ll})/uy;

/**
 * The end of an unquoted value, when the log's layout ends it before `end`.
 * `name` starts at `nameAt`, and `close` is the bracket that closes around it.
 * ponytail: ", " never ends a value, and " - " or ";" before a capital letter
 * doesn't end a masked one, because an address has those too. What follows is
 * then removed with it.
 */
function endOfLayout(
  text: string,
  {
    kind,
    name,
    nameAt,
    close,
    from,
    end,
  }: {
    kind: "secret" | "masked";
    name: string;
    nameAt: number;
    close: string | undefined;
    from: number;
    end: number;
  },
) {
  const isCookie = kind === "secret" && /cookie/i.test(name);
  const before = text.slice(Math.max(0, nameAt - 2), nameAt);
  let depth = 0;
  for (const { 0: found, index } of text.slice(from, end).matchAll(DELIMITER)) {
    const at = from + index;
    const is = (pattern: RegExp) => {
      pattern.lastIndex = at;
      return pattern.test(text);
    };
    let ends = false;
    if (found === "|") {
      ends =
        kind === "masked" ||
        // A cookie can hold several of them.
        (isCookie
          ? /\| ?$/.test(before) || is(PIPE_WITH_SPACE)
          : is(PIPE_COLUMN));
    } else if (found === ";") {
      ends =
        !isCookie &&
        (before.endsWith(";") ||
          (kind === "secret"
            ? is(SEMICOLON_COLUMNS)
            : !/\p{Ll}/u.test(text[from] ?? "") && is(MESSAGE)));
    } else if (found.startsWith("-")) {
      // All in lower case, "jl. mawar - jakarta" looks like a message.
      ends =
        kind === "masked" && !/\p{Ll}/u.test(text[from] ?? "") && is(MESSAGE);
    } else if (/["']/.test(found)) {
      ends = true;
    } else if (close) {
      if (found === close) ends = depth-- === 0;
      else if (CLOSES[found] === close) depth++;
    }
    if (ends) return from + text.slice(from, at).trimEnd().length;
  }
  return end;
}

// Brackets and closing XML tags, which show what a field is in, and the word
// before a bracket, as in Customer(name=x). Short strings are matched too, so
// that a bracket inside one doesn't count.
const NESTING =
  /(?<=[[,:=]\s{0,9})(\\*)(["'])[^"'\\:=]*\1\2|<\/|([{[(])(?<=([\p{L}\p{N}_$.]{0,100}) ?[{[(])|[)\]}]/gu;
/** What a field in text is inside of. */
type Parent = {
  path: string;
  /** The same by type name: "Customer" inside buyer=Customer(...). */
  types: string[];
  /** The bracket that ends it. */
  close?: string;
  /** The names in { Key: "password", Value: "x" }, until their value is read. */
  labels: string[];
};

/** The end is enough to compare with, and keeps deeply nested data fast. */
const joinPath = (path: string, name: string) =>
  (path ? `${path}.${name}` : name).slice(-300);

/** A field that names the field whose value comes next to it. */
const LABEL = /^(?:key|name|keyname|field|header)$/i;
const LABELLED = /^values?$/i;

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

/** Tells whether a path is one of these fields, or something inside one. */
function fieldFinder(fields: string[]) {
  const wanted = fields.map((field) => `.${field.toLowerCase()}.`);
  return (path: string) => {
    const lower = `.${path.toLowerCase()}.`;
    return wanted.some((field) => lower.includes(field));
  };
}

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
//
// The same goes for SQL that returns a whole object under another name: after
// "select api as x", the secret api.key is just x.key. Refusing every name that
// could hold a secret would refuse ordinary SQL.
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

  const isMaskedField = fieldFinder(rules.masked);
  const renamed = new Map<string, boolean>();
  const isOriginal = (name: string) => {
    let known = renamed.get(name);
    if (known === undefined) {
      known = isRenamed(rules.sql, name);
      renamed.set(name, known);
    }
    return !known;
  };

  function classify(
    name: string,
    path: string,
    value: () => string,
    types: string[] = [],
  ): Kind {
    if (isSecretPath(name, path)) return "secret";
    if (isMaskedField(path) || types.some(isMaskedField)) return "masked";
    if (!TRACE_NAME.test(name)) return;
    const id = value();
    if (TRACE_VALUE.test(id) && looksLikeId(id) && isOriginal(name))
      return "intact";
  }

  const classifyLabel = (label: string, path: string) =>
    classify(label, joinPath(path, label), () => "");
  /** The name of a labelled value: the one that has to be hidden, if any. */
  const labelOf = (labels: string[], path: string) =>
    labels.find((label) => classifyLabel(label, path)) ?? labels[0];

  /**
   * Whether this is the service's own trace ID. Only for a field of the log
   * itself, because the same name can mean something else deeper in or in text.
   */
  const isTraceId = (name: string, path: string, value: string) =>
    rules.traceIds.some((id) => id.toLowerCase() === path.toLowerCase()) &&
    isOriginal(name) &&
    looksLikeId(value);

  const text = (input: string, path = "") => hide(maskText(input, path));

  function encodedFields(input: string) {
    let output = "";
    let done = 0;
    ENCODED_NAME.lastIndex = 0;
    for (let at = ENCODED_NAME.exec(input); at; at = ENCODED_NAME.exec(input)) {
      const [, name = "", level = ""] = at;
      const kind = classify(name, name, () => "");
      if (!kind) continue;
      const pattern = encodedValue(level);
      pattern.lastIndex = ENCODED_NAME.lastIndex;
      const found = pattern.exec(input);
      const value = found?.[2] ?? found?.[4];
      if (!found || !value) continue;
      output +=
        input.slice(done, found.index) +
        (found[1] ?? "") +
        (kind === "secret" ? REMOVED : wholeValue(decoded(value)));
      done = pattern.lastIndex;
      ENCODED_NAME.lastIndex = done;
    }
    return output + input.slice(done);
  }

  /** `path` is the field that holds the text. */
  function maskText(input: string, path = ""): string {
    // Go and others write some characters of JSON as \u0026.
    const plain = input.replace(/\\u00(2[267]|3[acde])/gi, (_, code) => {
      const char = String.fromCharCode(Number.parseInt(code, 16));
      return /["']/.test(char) ? `\\${char}` : char;
    });
    const whole = encodedFields(removeKnownSecrets(plain));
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
      nameAt: number,
      from: number,
    ) => {
      // In user[password]=x, the bracket is closed before the value.
      const inside = whole.slice(nameAt, from).includes("]");
      const close = inside ? undefined : parents.at(-1)?.close;
      const unquoted = (pattern: RegExp, start: number) =>
        endOfLayout(whole, {
          kind,
          name,
          nameAt,
          close,
          from: start,
          end: endOf(pattern, start),
        });
      let end = endOf(VALUES.quoted, from);
      if (end === from) {
        const opened = endOf(VALUES.opening, from);
        if (opened > from) end = closing(whole, opened);
        // An address can go on after a bracket.
        if (kind === "masked" && opened > from + 1)
          return unquoted(VALUES.masked, end);
      }
      if (end > from) {
        // Text stuck to the closing quote or bracket belongs to the value.
        return /[\p{L}\p{N}]/u.test(whole[end] ?? "")
          ? unquoted(VALUES[kind], end)
          : end;
      }
      if (kind === "secret" && /cookie/i.test(name))
        return unquoted(VALUES.cookie, from);
      if (kind === "secret" && /authorization/i.test(name))
        return unquoted(VALUES.authorization, from);
      return unquoted(VALUES[kind], from);
    };
    const endOfElement = (name: string, from: number) => {
      const end = new RegExp(
        `</(?:[\\w-]+:)?${RegExp.escape(name)}\\s*>`,
        "gu",
      );
      return match(end, from)?.index ?? whole.length;
    };

    // The fields that the text is inside of at this point.
    // ponytail: the last field name before a bracket counts as its parent, so
    // "calling api: timeout {"key":"order-1"}" loses order-1 as if it were api.key.
    const parents: Parent[] = [];
    const root: Parent = { path, types: [], labels: [] };
    let parent = root;
    // Kept until it is passed, so that the text is searched only once.
    let bracket = match(NESTING, 0);
    const skipTo = (to: number) => {
      if (bracket && bracket.index < to) bracket = match(NESTING, to);
    };
    const nest = (to: number) => {
      for (; bracket && bracket.index < to; bracket = NESTING.exec(whole)) {
        const [, , , open, type] = bracket;
        if (open) {
          const types = type
            ? [...parent.types, type.replaceAll("$", ".")].slice(-4)
            : parent.types;
          parents.push({
            path: parent.path,
            types,
            close: CLOSES[open],
            labels: [],
          });
        } else if (bracket[2] === undefined) {
          parents.pop();
          parent = parents.at(-1) ?? root;
        }
      }
    };

    NAME.lastIndex = 0;
    for (let at = NAME.exec(whole); at; at = NAME.exec(whole)) {
      const tag = at[1];
      const name = (tag ?? at[2]) as string;
      const start = NAME.lastIndex;
      nest(at.index);
      const inside = parents.at(-1) ?? root;
      const field = {
        path: joinPath(inside.path, name),
        types: inside.types.map((type) => joinPath(type, name)),
        labels: [],
      };
      const id = () => (tag ? null : match(VALUES.traceId, start));
      // The value is only read when the name asks for it, to stay fast.
      let kind = classify(name, field.path, () => id()?.[2] ?? "", field.types);
      let label = name;
      if (LABEL.test(name)) {
        const written = match(VALUES.label, start)?.[1];
        if (written) inside.labels.push(written);
      } else if (LABELLED.test(name) && !kind) {
        label = labelOf(inside.labels, inside.path) ?? name;
        if (label !== name) kind = classifyLabel(label, inside.path);
        inside.labels = [];
      }
      let end = start;
      if (kind === "intact") end += id()?.[0].length ?? 0;
      else if (kind && !tag) end = endOfValue(kind, label, at.index, start);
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
    const labels = entries.flatMap(([key, item]) =>
      LABEL.test(key) && typeof item === "string" ? [item] : [],
    );
    const label = labelOf(labels, path);
    return Object.fromEntries(
      entries.map(([key, item]) => {
        if (!inLog && TENCENT_FIELDS.has(key) && typeof item !== "object") {
          return [key, item];
        }
        const labelled = label && LABELLED.test(key);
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
