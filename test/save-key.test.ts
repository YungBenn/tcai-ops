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
import { join } from "node:path";
import { credentialFile, planTccli, tccliCalls } from "./fake-tccli.ts";
import { ROOT } from "./helpers.ts";

// Longer than the 1,024 bytes a terminal accepts per line outside raw mode.
const TOKEN = `fake-token-${"t".repeat(3000)}`;
const PASTED = `TENCENTCLOUD_SECURITY_TOKEN=${TOKEN}
TENCENTCLOUD_TOKEN=${TOKEN}
TENCENTCLOUD_SECRET_ID=fake-id
TENCENTCLOUD_SECRET_KEY=fake-secret`;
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
  answer = () => ({ Uin: "300003", OwnerUin: "100001", RequestId: "r1" });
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

const paste = (text = PASTED): [string, string][] => [["Paste", `${text}\r`]];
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
  expect(requests[0]?.url).toBe("http://cam.intl.tencentcloudapi.com/");
  expect(requests[0]?.headers.get("x-tc-action")).toBe("GetUserAppId");
  expect(requests[0]?.headers.get("x-tc-version")).toBe("2019-01-16");
  expect(requests[0]?.headers.get("x-tc-token")).toBe(TOKEN);
});

test("the call that checks a key is recorded without the key or its account ID", async () => {
  await run(["dt"], [...paste(), YES]);
  const [file = ""] = readdirSync(join(folder, "records"));
  const record = await Bun.file(join(folder, "records", file)).text();
  expect(JSON.parse(record)).toMatchObject({
    account: "dt",
    action: "cam.GetUserAppId",
    params: {},
    requestId: "r1",
    status: "ok",
  });
  for (const value of ["fake-", "100001"]) {
    expect(record).not.toContain(value);
  }
});

const prompt = "[cloudshell@TencentCloudshell ~]$";
test.each([
  [
    "with the command and prompt around it",
    `${prompt} env | grep TENCENTCLOUD\n${PASTED}\n${prompt} `,
  ],
  ["with long values cut into lines", PASTED.replace(/t{80}/g, "$&\n")],
  [
    "in another order, with other variables",
    `HOME=/root\nTENCENTCLOUD_REGION=x\n${PASTED.split("\n").reverse().join("\nTERM=xterm\n")}`,
  ],
  [
    "with one copy of the token and Windows line ends",
    PASTED.split("\n").slice(1).join("\r\n"),
  ],
])("the output can be pasted %s", async (_, text) => {
  const { exitCode } = await run(["dt"], [...paste(text), YES]);
  expect(exitCode).toBe(0);
  expect((await keyFile().json()).dt).toMatchObject(SAVED);
});

test("a paste without a last line end waits for Enter", async () => {
  const { exitCode } = await run(
    ["dt"],
    [["Paste", PASTED], ["Press Enter", "\r"], YES],
  );
  expect(exitCode).toBe(0);
  expect((await keyFile().json()).dt).toMatchObject(SAVED);
});

test("a missing variable is named and can be pasted after", async () => {
  const [first = "", ...rest] = PASTED.split("\n").reverse();
  const { exitCode } = await run(
    ["dt"],
    [
      ...paste(rest.join("\n")),
      ["missing: TENCENTCLOUD_SECRET_KEY", `${first}\r`],
      YES,
    ],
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
  answer = () => ({ Uin: "300003", OwnerUin: id, RequestId: "r1" });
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
  ["InvalidParameter.AccessKeyNotSupport", "couldn't check this key"],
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

test.each([
  ["a value with spaces", PASTED.replace("fake-id", "fake-id with spaces")],
  ["two different tokens", PASTED.replace("ttt\n", "\n")],
])("%s is refused before sending", async (_, text) => {
  const { screen, exitCode } = await run(["dt"], paste(text));
  expect(screen).toContain("Nothing was saved");
  expect(exitCode).toBe(1);
  expect(requests).toEqual([]);
});

test.each([
  [[]],
  [["ess"]],
  [["dt", "fake-secret"]],
  [["dt", "--tccli", "fake-secret"]],
  [["dt", "--sso"]],
  [["dt", "--sso", "--profile"]],
  [["dt", "--sso", "http://example.com/login"]],
])(
  "the arguments %j show how to use the command, without repeating them",
  async (args) => {
    const { screen, exitCode } = await run(args, []);
    expect(screen).toContain("bun run save-key <dt|api>");
    expect(exitCode).toBe(1);
  },
);

test("without an interactive terminal the command refuses to run", async () => {
  const child = Bun.spawn(command(["dt"]), {
    stdin: new Blob([`${PASTED}\nyes\n`]),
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

const LATER = Math.floor(Date.now() / 1000) + 7200;
const signedIn = { ...SAVED, expiresAt: LATER };

test("a TCCLI sign-in is saved without copying its key", async () => {
  planTccli(folder, { login: signedIn });
  const { screen, exitCode } = await run(["dt", "--tccli"], [YES]);
  expect(screen).toContain("100001");
  expect(exitCode).toBe(0);
  expect(await keyFile().json()).toEqual({
    dt: { tccli: "browser", accountId: "100001" },
  });
  expect(await Bun.file(credentialFile(folder, "dt")).json()).toEqual(signedIn);
  expect(readdirSync(join(folder, ".tccli"))).toHaveLength(1);
  expect(tccliCalls(folder).map((args) => args.slice(0, 2))).toEqual([
    ["auth", "login"],
  ]);
  expect(requests[0]?.headers.get("x-tc-token")).toBe(TOKEN);
});

test("a company SSO sign-in sets the login URL first", async () => {
  planTccli(folder, { login: signedIn });
  const url = "https://example.com/x/login";
  const { exitCode } = await run(["dt", "--sso", url], [YES]);
  expect(exitCode).toBe(0);
  expect((await keyFile().json()).dt.tccli).toBe("sso");
  const [configure, login] = tccliCalls(folder);
  expect(configure?.slice(0, 4)).toEqual(["sso", "configure", "--url", url]);
  expect(login?.slice(0, 2)).toEqual(["sso", "login"]);
});

test("a TCCLI sign-in that didn't finish saves nothing", async () => {
  planTccli(folder, {});
  const { screen, exitCode } = await run(["dt", "--tccli"], []);
  expect(screen).toContain("didn't finish");
  expect(exitCode).toBe(1);
  expect(requests).toEqual([]);
  expect(await keyFile().exists()).toBe(false);
});

test.each([
  ["another account", "999999", [] as [string, string][]],
  ["no confirmation", "100001", [["yes", "no\r"]] as [string, string][]],
  ["Ctrl+C", "100001", [["yes", "\x03"]] as [string, string][]],
])(
  "a new sign-in is dropped after %s, and the old one kept",
  async (_, id, replies) => {
    const old = { ...signedIn, token: "old" };
    await Bun.write(credentialFile(folder, "dt"), JSON.stringify(old));
    if (id === "999999") {
      await seed({ dt: { tccli: "browser", accountId: "100001" } });
    }
    answer = () => ({ OwnerUin: id, RequestId: "r1" });
    planTccli(folder, { login: signedIn });
    const { screen, exitCode } = await run(["dt", "--tccli"], replies);
    expect(screen).toContain("Nothing was saved");
    expect(exitCode).toBe(1);
    expect(await Bun.file(credentialFile(folder, "dt")).json()).toEqual(old);
    expect(readdirSync(join(folder, ".tccli"))).toHaveLength(1);
  },
);

test("a pasted key replaces a TCCLI sign-in, which is deleted", async () => {
  await Bun.write(credentialFile(folder, "dt"), JSON.stringify(signedIn));
  await seed({ dt: { tccli: "browser", accountId: "100001" } });
  const { exitCode } = await run(["dt"], paste());
  expect(exitCode).toBe(0);
  expect((await keyFile().json()).dt).toEqual({
    ...SAVED,
    accountId: "100001",
  });
  expect(await Bun.file(credentialFile(folder, "dt")).exists()).toBe(false);
});
