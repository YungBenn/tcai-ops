import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
// Longer than the 1,024 bytes a terminal accepts per line outside raw mode.
const TOKEN = `fake-token-${"t".repeat(3000)}`;
const PASTED = ["fake-id", "fake-secret", TOKEN];
const SAVED = { secretId: "fake-id", secretKey: "fake-secret", token: TOKEN };

let temp: string;
let folder: string;
let requests: { url: string; headers: Headers }[];
let answer: () => unknown;
let api: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "tcai-ops-"));
  folder = join(temp, "tcai-ops"); // The command has to create it.
  requests = [];
  answer = () => ({ AccountId: "100001", RequestId: "r1" });
  api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch({ url, headers }) {
      requests.push({ url, headers });
      return Response.json({ Response: await answer() });
    },
  });
});

afterEach(async () => {
  await api.stop(true);
  rmSync(temp, { recursive: true, force: true });
});

const command = (args: string[]) => [
  process.execPath,
  "--no-env-file",
  `--config=${join(ROOT, "empty.toml")}`,
  join(ROOT, "test/save-key.ts"),
  folder,
  api.url.href,
  ...args,
];

/** Runs the command in a real terminal, answering each prompt in turn. */
async function run(
  args: string[],
  replies: [prompt: string, text: string][],
  beforeLast = () => {},
) {
  let screen = "";
  let unread = "";
  const left = [...replies];
  const decoder = new TextDecoder();
  const child = Bun.spawn(command(args), {
    terminal: {
      data(terminal, data) {
        const text = decoder.decode(data, { stream: true });
        screen += text;
        unread += text;
        const next = left[0];
        if (next && unread.includes(next[0])) {
          left.shift();
          if (!left.length) beforeLast();
          unread = "";
          terminal.write(next[1]);
        }
      },
    },
  });
  const exitCode = await child.exited;
  child.terminal?.close();
  expect(left).toEqual([]);
  for (const value of ["fake-id", "fake-secret", "fake-token", "ttt"]) {
    expect(screen).not.toContain(value);
  }
  return { screen, exitCode };
}

const paste = (values = PASTED): [string, string][] => [
  ["SecretId", `${values[0]}\r`],
  ["SecretKey", `${values[1]}\r`],
  ["Session token", `${values[2]}\r`],
];
const YES: [string, string] = ["yes", "yes\r"];

const keyFile = () => Bun.file(join(folder, "keys.json"));
const seed = (keys: unknown) =>
  Bun.write(keyFile(), JSON.stringify(keys, null, 2));

test("the first key is saved after the user confirms its account ID", async () => {
  const { screen, exitCode } = await run(["dt"], [...paste(), YES]);
  expect(screen).toContain("100001");
  expect(exitCode).toBe(0);
  expect(await keyFile().json()).toEqual({
    dt: { ...SAVED, accountId: "100001" },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe("http://sts.intl.tencentcloudapi.com/");
  expect(requests[0]?.headers.get("x-tc-action")).toBe("GetCallerIdentity");
  expect(requests[0]?.headers.get("x-tc-version")).toBe("2018-08-13");
  expect(requests[0]?.headers.get("x-tc-token")).toBe(TOKEN);
});

test("the call that checks a key is recorded without the key or its account ID", async () => {
  await run(["dt"], [...paste(), YES]);
  const [file = ""] = readdirSync(join(folder, "records"));
  const record = await Bun.file(join(folder, "records", file)).text();
  expect(JSON.parse(record)).toMatchObject({
    account: "dt",
    action: "sts.GetCallerIdentity",
    params: {},
    requestId: "r1",
    status: "ok",
  });
  for (const value of ["fake-", "100001"]) {
    expect(record).not.toContain(value);
  }
});

test("all three values can be pasted at once", async () => {
  const { exitCode } = await run(
    ["dt"],
    [["SecretId", `${PASTED.join("\n")}\n`], YES],
  );
  expect(exitCode).toBe(0);
  expect((await keyFile().json()).dt).toMatchObject(SAVED);
});

test.skipIf(process.platform === "win32")(
  "only the user can read the key file, and nothing else is left behind",
  async () => {
    await run(["dt"], [...paste(), YES]);
    expect(statSync(join(folder, "keys.json")).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readdirSync(folder).sort()).toEqual(["keys.json", "records"]);
  },
);

test.each([
  ["another answer", "no\r"],
  ["Ctrl+C", "\x03"],
  ["Ctrl+D", "\x04"],
])("%s at the confirmation saves nothing", async (_, reply) => {
  const { screen, exitCode } = await run(["dt"], [...paste(), ["yes", reply]]);
  expect(screen).toContain("Nothing was saved");
  expect(exitCode).toBe(1);
  expect(await keyFile().exists()).toBe(false);
});

test("a refreshed key from the same account is saved without asking", async () => {
  const api = { ...SAVED, secretId: "other", accountId: "200002" };
  await seed({ dt: { ...SAVED, token: "old", accountId: "100001" }, api });
  const { exitCode } = await run(["dt"], paste());
  expect(exitCode).toBe(0);
  expect(await keyFile().json()).toEqual({
    dt: { ...SAVED, accountId: "100001" },
    api,
  });
});

test.each([
  ["a key from another account", "dt", "999999"],
  ["the account ID already saved under the other name", "api", "999999"],
])("%s is rejected and the file stays unchanged", async (_, name, id) => {
  await seed({ dt: { ...SAVED, accountId: name === "api" ? id : "100001" } });
  const before = await keyFile().text();
  answer = () => ({ AccountId: id, RequestId: "r1" });
  const { screen, exitCode } = await run([name], paste());
  expect(screen).toContain(id);
  expect(screen).toContain("Nothing was saved");
  expect(exitCode).toBe(1);
  expect(await keyFile().text()).toBe(before);
});

test("a key saved from a second terminal during the confirmation is kept", async () => {
  const other = { ...SAVED, accountId: "200002" };
  await run(["dt"], [...paste(), YES], () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "keys.json"), JSON.stringify({ api: other }));
  });
  expect(Object.keys(await keyFile().json()).sort()).toEqual(["api", "dt"]);
});

test.each([
  ["AuthFailure.TokenFailure", "invalid or has expired"],
  ["AuthFailure.SignatureExpire", "clock"],
  ["InternalError", "InternalError"],
])("nothing is saved when Tencent answers %s", async (Code, shown) => {
  // Tencent may echo the key, so its own message must not be shown.
  answer = () => ({
    Error: { Code, Message: "bad key fake-id" },
    RequestId: "r1",
  });
  const { screen, exitCode } = await run(["dt"], paste());
  expect(screen).toContain(shown);
  expect(screen).toContain("Nothing was saved");
  expect(exitCode).toBe(1);
  expect(await keyFile().exists()).toBe(false);
});

test("a value that can't be a key is refused before sending", async () => {
  const { screen, exitCode } = await run(
    ["dt"],
    [["SecretId", "fake-id with spaces\r"]],
  );
  expect(screen).toContain("Nothing was saved");
  expect(exitCode).toBe(1);
  expect(requests).toEqual([]);
});

test.each([[[]], [["ess"]], [["dt", "fake-secret"]]])(
  "the arguments %j show how to use the command, without repeating them",
  async (args) => {
    const { screen, exitCode } = await run(args, []);
    expect(screen).toContain("bun run save-key <dt|api>");
    expect(exitCode).toBe(1);
  },
);

test("without an interactive terminal the command refuses to run", async () => {
  const child = Bun.spawn(command(["dt"]), {
    stdin: new Blob([`${PASTED.join("\n")}\nyes\n`]),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stderr).text()).toContain(
    "interactive terminal",
  );
  expect(requests).toEqual([]);
  expect(await keyFile().exists()).toBe(false);
});
