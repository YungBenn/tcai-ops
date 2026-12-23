import { join } from "node:path";
import { CommonClient } from "tencentcloud-sdk-nodejs-common";
import { z } from "zod";
import allowlistJson from "./allowlist.json";

export type Options = {
  /** Folder in the user's home directory that holds all private data. */
  folder: string;
  /** Address of the fake Tencent API. Only test code may set this. */
  fakeApi?: string;
};

export const ACCOUNTS = ["dt", "api"] as const;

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
const Keys = z.partialRecord(z.enum(ACCOUNTS), Key);
export type Key = z.infer<typeof Key>;
export type Keys = z.infer<typeof Keys>;

export function check<T>(
  schema: z.ZodType<T>,
  value: unknown,
  what: string,
): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new Error(`${what}: ${z.prettifyError(result.error)}`);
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
async function readKey(folder: string, account: (typeof ACCOUNTS)[number]) {
  const key = (await readKeys(folder))[account];
  if (!key) {
    throw new Error(
      `No key is saved for ${account} in ${join(folder, "keys.json")}`,
    );
  }
  return key;
}

export function tencentClient(
  product: string,
  version: string,
  credential: Key,
  fakeApi?: string,
) {
  return new CommonClient(`${product}.intl.tencentcloudapi.com`, version, {
    credential,
    region: "ap-jakarta",
    // The fake API acts as an HTTP proxy, so tests see the real host name.
    profile: fakeApi
      ? { httpProfile: { protocol: "http://", proxy: fakeApi } }
      : {},
  });
}

export async function callTencent(
  input: unknown,
  { folder, fakeApi }: Options,
): Promise<unknown> {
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
  const client = tencentClient(
    product,
    allowed.version,
    await readKey(folder, account),
    fakeApi,
  );
  try {
    return await client.request(action, params);
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    throw new Error(
      `${call.action} on ${account} failed: ${code ? `${code}: ` : ""}${message}`,
    );
  }
}
