// Replaces customer identifiers with stand-ins and removes secrets (ADR 0003).
import { createHmac, randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "./guard.ts";
import { readServices } from "./services.ts";
import { hider, putBack, type Seen, STAND_IN } from "./stand-ins.ts";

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

/** Secrets that are recognisable without a field name. */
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
      /(--(?:password|secret|token|api-?key) +)[^\s-]\S*/gi,
      `$1${REMOVED}`,
    )
    .replace(/(?<![A-Za-z\d])eyJ[\w-]+\.[\w-]+(?:\.[\w-]*)*/g, REMOVED)
    .replace(/(?<![A-Za-z\d])(?:AKID|IKID|AKIA|ASIA)[A-Za-z\d]{12,}/g, REMOVED)
    // The password in scheme://user:password@host.
    .replace(/(:\/\/[^\s:/@"']*:)[^\s/"']+@/g, `$1${REMOVED}@`);

// ---- Customer identifiers ----

// Digits start here: not inside a longer number or after a decimal point. In
// "%200812" the 20 is a URL-encoded space, not part of the number.
const START = String.raw`(?:(?<=%[\da-f]{2})|(?<![\d%])(?<!%[\da-f])(?<!\d\.))`;
const PREFIX = String.raw`(?:(?:\+|00)?62[ ()-]{0,2}0?[ )-]{0,2}|0)?`;
const phone = (separator: string) =>
  `${PREFIX}8\\d\\d(?:${separator}\\d){6,9}(?!\\d)`;
const IDENTIFIER = new RegExp(
  [
    // Left intact: UUIDs, trace and span IDs, and dates.
    String.raw`(?<intact>[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`,
    String.raw`(?<![\da-z])[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}(?![\da-z])`,
    String.raw`(?:(?<=%[\da-f]{2})|(?<![\da-z%])(?<!%[\da-f]))(?:[\da-f]{32}|(?=\d*[a-f])[\da-f]{16,})(?![\da-z])`,
    String.raw`(?<!\d)(?:19|20)\d\d-[01]\d-[0-3]\d(?!\d))`,
    // An address that is only a number is handled as that number.
    String.raw`(?<email>(?<![\p{L}\p{N}_.+-])(?!\+?\d+(?:@|%40))[\p{L}\p{N}_.+-]+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
    // Written in one piece, then with one kind of separator, then with any. The
    // order keeps a number that follows the phone number out of it.
    `(?<phone>${START}(?:${phone("")}`,
    `${phone(String.raw`(?:-(?=\d\d))?`)}(?!-\\d)`,
    `${phone(String.raw`(?: (?=\d\d))?`)}(?! \\d)`,
    `${phone(String.raw`(?:[ ()-]{1,2}(?=\d\d))?`)}`,
    String.raw`\+[1-9](?:[ -]?\d){7,14}(?!\d)))`,
    String.raw`(?<iccid>${START}89\d{16,18}(?!\d))`,
    String.raw`(?<nik>${START}(?:\d{16}|\d{4}(?:[ -]\d{4}){3})(?!\d))`,
    String.raw`(?<imsi>${START}\d{15}(?!\d))`,
    String.raw`(?<numeric>(?<!\d)\+?\d+(?:@|%40)(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})`,
  ].join("|"),
  "giu",
);

const IS_STAND_IN = new RegExp(`^${STAND_IN.source}$`);

/** One way of writing each identifier, so that it always gets one stand-in. */
function normalize(type: string, found: string) {
  if (type === "email") return found.replace("%40", "@").toLowerCase();
  const digits = found.replace(/\D/g, "");
  return type === "phone"
    ? digits.replace(/^(?:00)?62(?=0?8)/, "").replace(/^0/, "")
    : digits;
}

// ---- Field names inside text, such as password=x, "nik": 1 or <pin>1</pin> ----

const NAME =
  /<(?:[\w-]+:)?([\p{L}\p{N}_.-]+)(?:\s[^<>]*)?>|(?<![\p{L}\p{N}_.-])([\p{L}\p{N}_.-]+)\\*["']?\]?[ \t]*(?:=>|:=|[:=])[ \t]*/gu;
const WORD = String.raw`[^\s,;&|"'<>(){}[\]\\]+`;
const QUOTED = [
  String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"?`,
  String.raw`'[^'\\]*(?:\\[\s\S][^'\\]*)*'?`,
  // Escaped quotes: the closing one has as many backslashes as the first.
  String.raw`(\\+)(["'])[\s\S]*?(?:(?<!\\)\1\2|$)`,
  String.raw`\[(?:[^[\]]|\[[^[\]]*\])*\]?`,
  String.raw`\{(?:[^{}]|\{[^{}]*\})*\}?`,
].join("|");
const value = (unquoted: string) => new RegExp(`${QUOTED}|${unquoted}`, "uy");
const VALUES = {
  xml: /<!\[CDATA\[[\s\S]*?\]\]>|[^<]+/uy,
  word: value(WORD),
  // Names and addresses have spaces, so these run up to the next field.
  words: value(String.raw`${WORD}(?: +(?![\p{L}\p{N}_.-]+ *[:=])${WORD})*`),
  cookie: value(String.raw`[^\s;,]+(?:; *[^\s;,]+)*`),
  authorization: value(
    String.raw`(?:Digest|[\w-]+-HMAC[\w-]*)\b[^\n]*|(?:(?:[A-Z][\w-]*|bearer|basic) +)?${WORD}`,
  ),
};

// ---- Rules for one call ----

type Kind = "intact" | "secret" | "masked" | undefined;
type Rules = {
  /** Extra fields that the service map lists. */
  masked: string[];
  /** The service's own trace ID fields. */
  traceIds: string[];
  sql: string;
};

/** Values of Tencent itself, needed as they are for a following call. */
const TENCENT_FIELDS = new Set(
  "Context RequestId TopicId LogsetId PkgId PkgLogId Time BTime".split(" "),
);
const TRACE_NAME = /(?:trace|span)[-_.]?id$/i;
const TRACE_VALUE = /^[\da-f-]{16,}$/i;

const names = (path: string, field: string) =>
  `.${path}`.toLowerCase().endsWith(`.${field.toLowerCase()}`);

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

function refuseSql({ sql, masked }: Rules) {
  // Any part of "customer.name", because SQL can also return the whole customer.
  const field =
    masked
      .flatMap((name) => [name, ...name.split(".")])
      .find((name) => name && mentions(name).test(sql)) ??
    sql.match(/[\p{L}\p{N}_-]+/gu)?.find(isSecret);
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
    if (rules.traceIds.some((field) => names(path, field) && isOriginal(name)))
      return "intact";
    if (isSecret(name)) return "secret";
    if (rules.masked.some((field) => names(path, field))) return "masked";
    if (TRACE_NAME.test(name) && TRACE_VALUE.test(value()) && isOriginal(name))
      return "intact";
  }

  const text = (input: string) => hide(maskText(input));

  function maskText(input: string): string {
    const whole = removeKnownSecrets(input);
    let output = "";
    let done = 0;
    NAME.lastIndex = 0;
    for (let at = NAME.exec(whole); at; at = NAME.exec(whole)) {
      const name = (at[1] ?? at[2]) as string;
      const start = NAME.lastIndex;
      const read = (pattern: RegExp) => {
        pattern.lastIndex = start;
        return pattern.exec(whole)?.[0] ?? "";
      };
      const pattern = at[1] ? VALUES.xml : VALUES.word;
      const bare = (value: string) =>
        value.replace(/^\\*["']|\\*["']$/g, "").trim();
      // The value is only read when the name asks for it, to stay fast.
      const kind = classify(name, name, () => bare(read(pattern)));
      const word = kind ? read(pattern) : "";
      if (!kind || /^(?:null|undefined)?$/i.test(bare(word))) {
        // An XML tag can have attributes that need a look of their own.
        if (at[1]) NAME.lastIndex = at.index + 1;
        continue;
      }
      let found = word;
      if (!at[1] && kind === "masked") found = read(VALUES.words);
      if (!at[1] && kind === "secret") {
        if (/cookie/i.test(name)) found = read(VALUES.cookie);
        if (/authorization/i.test(name)) found = read(VALUES.authorization);
      }
      const quote = /^\\*["']/.exec(found)?.[0] ?? "";
      const replacement = {
        intact: found,
        secret: quote + REMOVED + quote,
        masked: quote + wholeValue(bare(found)) + quote,
      }[kind];
      output += identifiers(whole.slice(done, start)) + replacement;
      done = start + found.length;
      NAME.lastIndex = done;
    }
    return output + identifiers(whole.slice(done));
  }

  /** `inLog` is false for the parts of a response that Tencent itself wrote. */
  function mask(value: unknown, name = "", path = "", inLog = false): unknown {
    if (value === null || value === undefined || value === "") return value;
    if (name) {
      const plain = typeof value === "object" ? "" : String(value);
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
          return text(value);
        }
        return JSON.stringify(mask(nested, "", path, true));
      }
      return text(value);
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
          mask(item, field, path ? `${path}.${field}` : field, inLog),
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
