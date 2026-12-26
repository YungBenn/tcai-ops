// Accounts whose key TCCLI keeps and renews. The sign-in itself is in
// save-key.test.ts.
import { beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { credentialFile, planTccli, tccliCalls } from "./fake-tccli.ts";
import {
  answerWith,
  execute,
  folder,
  KEYS,
  ROOT,
  received,
  useServer,
} from "./helpers.ts";

useServer();

const TENCENT = `tencent({ action: "cls.DescribeTopics", account: "dt" })`;

/** What TCCLI writes, with this many seconds left. */
const credential = (token: string, left: number) => ({
  secretId: "tccli-id",
  secretKey: "tccli-secret",
  token,
  expiresAt: Math.floor(Date.now() / 1000) + left,
});
const signedIn = (how: string, left: number) =>
  Promise.all([
    Bun.write(
      join(folder, "keys.json"),
      JSON.stringify({ ...KEYS, dt: { tccli: how, accountId: "100001" } }),
    ),
    Bun.write(
      credentialFile(folder, "dt"),
      JSON.stringify(credential("old", left)),
    ),
  ]);
const tokens = () => received.map(({ headers }) => headers.get("x-tc-token"));

beforeEach(() => {
  answerWith(() => ({ Topics: [], RequestId: "r1" }));
  planTccli(folder, { renewed: credential("renewed", 7200) });
});

test("the key of a TCCLI sign-in is used without starting TCCLI", async () => {
  await signedIn("browser", 3600);
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toBe(`{"Topics":[],"RequestId":"r1"}`);
  expect(tokens()).toEqual(["old"]);
  expect(tccliCalls(folder)).toEqual([]);
});

test.each([
  ["almost expired", 120],
  ["expired", -60],
])("a key that has %s is renewed once for all calls", async (_, left) => {
  await signedIn("browser", left);
  const { text } = await execute(
    `return (await Promise.all([${TENCENT}, ${TENCENT}, ${TENCENT}])).length`,
  );
  expect(text).toBe("3");
  expect(tokens()).toEqual(["renewed", "renewed", "renewed"]);
  expect(tccliCalls(folder)).toEqual([
    [
      ...["cam", "GetUserAppId", "--region", "ap-jakarta"],
      ...["--profile", "tcai-ops-dt"],
    ],
  ]);
});

test("a renewal is recorded without the key", async () => {
  await signedIn("browser", 120);
  await execute(`return ${TENCENT}`);
  const [file = ""] = readdirSync(join(folder, "records"));
  const text = readFileSync(join(folder, "records", file), "utf8");
  const [renewal] = text.split("\n").map((line) => line && JSON.parse(line));
  expect(renewal).toMatchObject({
    account: "dt",
    action: "cam.GetUserAppId",
    status: "ok",
  });
  for (const value of ["tccli-id", "tccli-secret", "renewed"]) {
    expect(text).not.toContain(value);
  }
});

test("a key that can't be renewed is used until it expires, without asking again", async () => {
  planTccli(folder, {});
  await signedIn("browser", 120);
  await execute(`return ${TENCENT}`);
  await execute(`return ${TENCENT}`);
  expect(tokens()).toEqual(["old", "old"]);
  expect(tccliCalls(folder)).toHaveLength(1);
});

test.each([
  ["browser", "--tccli"],
  ["sso", "--sso <login URL>"],
])(
  "a %s sign-in that has ended gives a warning and the other account's data",
  async (how, option) => {
    planTccli(folder, {});
    await signedIn(how, -60);
    const { text, isError } = await execute(
      `return [await ${TENCENT}, await ${TENCENT.replace('"dt"', '"api"')}]`,
    );
    expect(isError).toBe(false);
    expect(text).toStartWith("Warning: The result is incomplete");
    expect(text).toContain("The TCCLI sign-in for dt has ended");
    expect(text).toContain(`bun run --cwd "${ROOT}" save-key dt ${option}`);
    expect(text).not.toContain("CloudShell");
    expect(tokens()).toEqual([KEYS.api.token]);
  },
);

test("a missing sign-in file is reported, and TCCLI isn't started", async () => {
  await signedIn("browser", 3600);
  rmSync(credentialFile(folder, "dt"));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("save-key dt --tccli");
  expect(received).toEqual([]);
  expect(tccliCalls(folder)).toEqual([]);
});

test("a TCCLI key that Tencent refuses says to sign in again", async () => {
  await signedIn("browser", 3600);
  answerWith(() => ({
    Error: { Code: "AuthFailure.TokenFailure", Message: "bad key tccli-id" },
    RequestId: "r1",
  }));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("save-key dt --tccli");
  expect(text).not.toContain("CloudShell");
  expect(text).not.toContain("bad key");
});

test("a script can't use the action that renews the key", async () => {
  await signedIn("browser", 3600);
  const { text, isError } = await execute(
    `return tencent({ action: "cam.GetUserAppId", account: "dt" })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain("not on the allowlist");
});
