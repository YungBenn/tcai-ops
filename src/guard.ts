import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CommonClient } from "tencentcloud-sdk-nodejs-common";
import { z } from "zod";
import allowlistJson from "./allowlist.json";
import { RecordFailed, recorded } from "./records.ts";
import { type SignIn, signedInKey } from "./tccli.ts";

export type Options = {
  /** Folder in the user's home directory that holds all private data. */
  folder: string;
  /** Address of the fake Tencent API. Only test code may set this. */
  fakeApi?: string;
  /** Command that acts as TCCLI. Only test code may set this. */
  fakeTccli?: string[];
  /** Shorter time limit for a script. Only test code may set this. */
  timeLimitMs?: number;
};

/** Holds the keys, the service map, the stand-in secret and the call records. */
export const PRIVATE_FOLDER = join(homedir(), ".config", "tcai-ops");

export const ACCOUNTS = ["dt", "api", "ess"] as const;
export type Account = (typeof ACCOUNTS)[number];
/** The command that saves a key, as shown in usage messages. */
export const SAVE_KEY = `save-key <${ACCOUNTS.join("|")}>`;
export const SAVE_KEY_OPTIONS = "[--tccli | --sso <login URL>]";

export const MAX_RUNNING = 10;
const RETRY_DELAYS = [300, 600, 1200];
// A call that hangs is stopped, and not retried, to stay within a script's 60 seconds.
const TIMEOUT_SECONDS = 40;
const RETRY_WITHIN = 10_000;

const allowlist = new Map(
  Object.entries(allowlistJson).map(([action, { version, params }]) => [
    action,
    {
      version,
      params: z.fromJSONSchema(params as z.core.JSONSchema.JSONSchema),
    },
  ]),
);
export const ACTIONS = [...allowlist.keys()];

const Call = z.strictObject({
  action: z.string(),
  account: z.unknown().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});

const Key = z.object({
  secretId: z.string().min(1),
  secretKey: z.string().min(1),
  token: z.string().min(1),
  /** Set when the key is saved. A later key must have the same one. */
  accountId: z.string().optional(),
});
/** Marks an account that signs in with TCCLI, which keeps the key itself. */
const TccliKey = z.strictObject({
  tccli: z.enum(["browser", "sso"]),
  accountId: z.string(),
});
const Keys = z.partialRecord(z.enum(ACCOUNTS), z.union([TccliKey, Key]));
export type Key = z.infer<typeof Key>;
export type Keys = z.infer<typeof Keys>;

/** An account couldn't be read. The script did nothing wrong, so it goes on. */
export class CallFailed extends Error {}

export function check<T>(
  schema: z.ZodType<T>,
  value: unknown,
  what: string,
): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new Error(`${what}: ${z.prettifyError(result.error)}`);
}

type Reviver = (key: string, value: unknown, at: { source: string }) => unknown;

/** Reads JSON, with whole numbers too long for JavaScript as strings. */
export function parseJson(text: string): unknown {
  const keepDigits: Reviver = (_, value, { source }) =>
    Number.isInteger(value) && !Number.isSafeInteger(value) ? source : value;
  // TypeScript doesn't know the third argument yet.
  return JSON.parse(text, keepDigits as Parameters<typeof JSON.parse>[1]);
}

export async function readKeys(folder: string): Promise<Keys> {
  const path = join(folder, "keys.json");
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  try {
    return Keys.parse(await file.json());
  } catch {
    // The parser's own message can quote the file, so it is left out.
    throw new Error(`The key file ${path} is not valid`);
  }
}

// Read on every call, so a refreshed key works without a restart.
async function readKey(account: Account, options: Options) {
  const saved = (await readKeys(options.folder))[account];
  if (!saved) {
    throw new CallFailed(
      `No key is saved for ${account}. ${refreshKey(account)}`,
    );
  }
  if (!("tccli" in saved)) return { key: saved, refresh: refreshKey(account) };
  const refresh = signInAgain(account, saved.tccli);
  let key: Key | undefined;
  try {
    key = await signedInKey(account, options);
  } catch (error) {
    throw new CallFailed(
      `The TCCLI key for ${account} couldn't be renewed: ${(error as Error).message}`,
    );
  }
  if (!key) {
    throw new CallFailed(
      `The TCCLI sign-in for ${account} has ended or couldn't be renewed. ${refresh}`,
    );
  }
  return { key, refresh };
}

/** How the user runs one of the commands, from source or as the executable. */
export function commandLine(command: string, from = "") {
  if (!Bun.isStandaloneExecutable) return `bun run ${from}${command}`;
  // PowerShell needs the & to run a quoted path.
  const call = process.platform === "win32" ? "& " : "";
  return `${call}"${process.execPath}" ${command}`;
}

const saveKeyCommand = (args: string) =>
  commandLine(`save-key ${args}`, `--cwd "${resolve(import.meta.dir, "..")}" `);

const refreshKey = (account: string) =>
  `Copy a fresh key from CloudShell, then run this in your own terminal: ${saveKeyCommand(account)}`;

const signInAgain = (account: string, how: SignIn) =>
  `Sign in again by running this in your own terminal: ${saveKeyCommand(`${account} ${how === "sso" ? "--sso <login URL>" : "--tccli"}`)}`;

/**
 * What to tell the user when an error code is about the key or the clock. Never
 * holds Tencent's own message, because that may repeat the key.
 */
export function keyProblem(
  code: string | undefined,
  account: Account,
  refresh: string,
) {
  if (code === "AuthFailure.SignatureExpire") {
    return `Tencent refused the request for ${account} because this computer's clock is wrong (${code}). Correct the clock and try again.`;
  }
  // The key is fine, but its user lacks a permission.
  if (!code || code === "AuthFailure.UnauthorizedOperation") return undefined;
  return /^AuthFailure/.test(code)
    ? `The key for ${account} is invalid or has expired (${code}). ${refresh}`
    : undefined;
}

type TencentError = { code?: string; httpCode?: number; message: string };

function canRetry(error: TencentError) {
  if (error instanceof RecordFailed) return false;
  const { code, httpCode } = error;
  if (code) {
    return /^(RequestLimitExceeded(\..+)?|LimitExceeded\.LogSearch|FailedOperation\.ReadQpsLimit)$/.test(
      code,
    );
  }
  // Without either code, no answer arrived at all.
  return !httpCode || [429, 502, 503, 504].includes(httpCode);
}

async function withRetries<T>(
  send: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const start = Date.now();
  for (const delay of RETRY_DELAYS) {
    try {
      return await send();
    } catch (error) {
      const late = Date.now() - start > RETRY_WITHIN;
      if (signal.aborted || late || !canRetry(error as TencentError))
        throw error;
      // The random part keeps parallel calls from retrying together.
      await Bun.sleep(delay * (1 + Math.random() / 2));
    }
  }
  return send();
}

let running = 0;
const waiting: (() => void)[] = [];

/** Runs at most MAX_RUNNING calls at once, over all scripts together. */
async function whenFree<T>(run: () => Promise<T>): Promise<T> {
  if (running < MAX_RUNNING) running += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await run();
  } finally {
    // The next call takes over this place, so the count stays the same.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

export function tencentClient(
  product: string,
  version: string,
  credential: Key,
  fakeApi?: string,
) {
  const client = new CommonClient(
    `${product}.intl.tencentcloudapi.com`,
    version,
    {
      credential,
      region: "ap-jakarta",
      // The fake API acts as an HTTP proxy, so tests see the real host name.
      profile: {
        httpProfile: {
          reqTimeout: TIMEOUT_SECONDS,
          ...(fakeApi && { protocol: "http://", proxy: fakeApi }),
        },
      },
    },
  );
  // The SDK reads JSON in a way that rounds long numbers, such as an ICCID.
  // biome-ignore lint/complexity/useLiteralKeys: it is private in the SDK's types
  const parseResponse = client["parseResponse"].bind(client);
  Object.assign(client, {
    parseResponse(response: Response) {
      response.json = async () => parseJson(await response.text());
      return parseResponse(response);
    },
  });
  return client;
}

export async function callTencent(
  input: unknown,
  options: Options,
  signal: AbortSignal,
  /** The params for the call record: masked, and never with real identifiers. */
  recordedParams: unknown,
): Promise<unknown> {
  const { folder, fakeApi } = options;
  const call = check(Call, input, "Invalid tencent call");

  const allowed = allowlist.get(call.action);
  if (!allowed) {
    throw new Error(
      `"${call.action}" is not on the allowlist. Allowed actions: ${ACTIONS.join(", ")}`,
    );
  }
  const account = ACCOUNTS.find((name) => name === call.account);
  if (!account) {
    const problem =
      call.account === undefined ? "Missing account" : "Unknown account";
    throw new Error(`${problem}. Valid accounts: ${ACCOUNTS.join(", ")}`);
  }
  const params = check(
    allowed.params,
    call.params,
    `Invalid params for ${call.action}`,
  );

  const [product, action] = call.action.split(".") as [string, string];
  return whenFree(async () => {
    const { key, refresh } = await readKey(account, options);
    const client = tencentClient(product, allowed.version, key, fakeApi);
    try {
      return await withRetries(async () => {
        signal.throwIfAborted();
        const sent = {
          account,
          action: call.action,
          params: recordedParams,
          signal,
        };
        return recorded(folder, sent, () =>
          client.request(action, params, { signal }),
        );
      }, signal);
    } catch (error) {
      if (error instanceof RecordFailed) throw new CallFailed(error.message);
      const { code, httpCode, message } = error as TencentError;
      const problem = keyProblem(code, account, refresh);
      if (problem) throw new CallFailed(problem);
      const reason = code ?? (httpCode && `HTTP ${httpCode}`);
      throw new CallFailed(
        `${call.action} on ${account} failed: ${[reason, message].filter(Boolean).join(": ")}`,
      );
    }
  });
}
