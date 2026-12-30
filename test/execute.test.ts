import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  answerWith,
  api,
  client,
  connect,
  execute,
  folder,
  KEYS,
  type Received,
  received,
  useServer,
} from "./helpers.ts";

const SEARCH = `{ TopicId: "t1", From: 1, To: 2, QueryString: "level:ERROR" }`;

useServer();

test("a client sees two tools, and what a script can use", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(["execute", "search"]);
  for (const text of [
    "tencent(",
    "the search tool",
    "dt",
    "api",
    "about 6,000 tokens",
    "At most 10 run at once",
    "after 60 seconds",
    "256 MB",
    "Tencent's own response",
  ]) {
    expect(tools[0]?.description).toContain(text);
  }
  // Claude Code cuts a longer one without a word.
  expect(tools[0]?.description?.length).toBeLessThanOrEqual(4096);
});

test("a script gets the answer to an allowlisted call", async () => {
  answerWith(() => ({ Results: [{ LogJson: "boom" }], RequestId: "r1" }));
  const { text, isError } = await execute(`
    const found = await tencent({ action: "cls.SearchLog", account: "dt", params: ${SEARCH} });
    return found.Results[0].LogJson; // a trailing comment is fine`);
  expect({ text, isError }).toEqual({ text: `"boom"`, isError: false });
  expect(JSON.parse(received[0]?.body ?? "")).toEqual({
    TopicId: "t1",
    From: 1,
    To: 2,
    QueryString: "level:ERROR",
    QuerySyntax: 1,
  });
});

test.each([
  ["SearchLog", "QueryString", "QuerySyntax"],
  ["DescribeLogHistogram", "Query", "SyntaxRule"],
])(
  "%s uses CQL unless the script asks for Lucene",
  async (action, query, syntax) => {
    for (const more of ["", `, ${syntax}: 0`]) {
      await execute(`return tencent({ action: "cls.${action}", account: "dt",
      params: { From: 1, To: 2, ${query}: "a:b"${more} } })`);
    }
    expect(received.map(({ body }) => JSON.parse(body)[syntax])).toEqual([
      1, 0,
    ]);
  },
);

test("several calls run in parallel", async () => {
  const bothArrived = Promise.withResolvers<void>();
  answerWith(async ({ headers }) => {
    if (received.length === 2) bothArrived.resolve();
    await bothArrived.promise; // Never answers if the calls run one by one.
    return { from: headers.get("x-tc-token") };
  });
  const { text } = await execute(`
    const call = (account) => tencent({ action: "cls.SearchLog", account, params: ${SEARCH} });
    return (await Promise.all([call("dt"), call("api")])).map((r) => r.from);`);
  expect(JSON.parse(text)).toEqual(["dt-token", "api-token"]);
});

test("a call the script doesn't wait for leaves the server working", async () => {
  expect(
    await execute(`
      const loop = () => { for (;;) {} };
      tencent({ action: "cls.SearchLog", account: "dt", params: ${SEARCH} }).then(loop, loop);
      return 1;`),
  ).toEqual({ text: "1", isError: false });
  expect((await execute("return 2")).text).toBe("2");
});

test.each(["dt", "api", "ess"] as const)(
  "requests are signed with the %s key for the international endpoint",
  async (account) => {
    await execute(
      `return tencent({ action: "cls.SearchLog", account: "${account}", params: ${SEARCH} })`,
    );
    const { url, headers, body } = received[0] as Received;
    expect(url).toBe("http://cls.intl.tencentcloudapi.com/");
    expect(headers.get("x-tc-action")).toBe("SearchLog");
    expect(headers.get("x-tc-version")).toBe("2020-10-16");
    expect(headers.get("x-tc-region")).toBe("ap-jakarta");
    expect(headers.get("x-tc-token")).toBe(KEYS[account].token);

    // Tencent's documented TC3-HMAC-SHA256 steps, independent of the SDK.
    const sha256 = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const hmac = (key: string | Buffer, text: string) =>
      createHmac("sha256", key).update(text).digest();
    const timestamp = headers.get("x-tc-timestamp") ?? "";
    const date = new Date(Number(timestamp) * 1000).toISOString().slice(0, 10);
    const scope = `${date}/cls/tc3_request`;
    const request = `POST\n/\n\ncontent-type:application/json\nhost:cls.intl.tencentcloudapi.com\n\ncontent-type;host\n${sha256(body)}`;
    const toSign = `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(request)}`;
    const key = hmac(
      hmac(hmac(`TC3${KEYS[account].secretKey}`, date), "cls"),
      "tc3_request",
    );
    expect(headers.get("authorization")).toBe(
      `TC3-HMAC-SHA256 Credential=${KEYS[account].secretId}/${scope}, SignedHeaders=content-type;host, Signature=${hmac(key, toSign).toString("hex")}`,
    );
  },
);

test.each([
  "sts.GetCallerIdentity",
  "cam.GetUserAppId",
  "tke.DescribeClusterKubeconfig",
  "tke.DescribeClusterSecurity",
  "cls.DeleteTopic",
  "cls.searchlog",
  "constructor",
  "__proto__",
])("the action %s is refused before sending", async (action) => {
  const { text, isError } = await execute(
    `return tencent({ action: "${action}", account: "dt", params: {} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain(`"${action}" is not on the allowlist`);
  expect(text).toContain("cls.SearchLog");
  expect(received).toEqual([]);
});

test.each([
  ["an unknown parameter", `{ From: 1, To: 2, Nope: 1 }`, "Nope"],
  ["a missing required parameter", `{ From: 1 }`, "To"],
  ["a wrong type", `{ From: "1", To: 2 }`, "From"],
  [
    "an unknown nested parameter",
    `{ From: 1, To: 2, Topics: [{ Nope: 1 }] }`,
    "Nope",
  ],
  ["parameters that are not an object", `[1]`, "params"],
])("%s is refused before sending", async (_, params, named) => {
  const { text, isError } = await execute(
    `return tencent({ action: "cls.SearchLog", account: "dt", params: ${params} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain(named);
  expect(received).toEqual([]);
});

test("a misspelled option is refused, not ignored", async () => {
  const { text, isError } = await execute(
    `return tencent({ action: "cls.DescribeTopics", account: "dt", parms: {} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain("parms");
  expect(received).toEqual([]);
});

test.each(["", `account: "other",`, `account: "constructor",`])(
  "a call with the account given as '%s' lists the valid accounts",
  async (account) => {
    const { text, isError } = await execute(
      `return tencent({ action: "cls.SearchLog", ${account} params: ${SEARCH} })`,
    );
    expect(isError).toBe(true);
    expect(text).toContain("Valid accounts: dt, api, ess");
    expect(received).toEqual([]);
  },
);

test("a broken key file is reported without showing its content", async () => {
  await Bun.write(join(folder, "keys.json"), `{ "dt": dt-secret }`);
  const { text, isError } = await execute(
    `return tencent({ action: "cls.SearchLog", account: "dt", params: ${SEARCH} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain("keys.json");
  expect(text).not.toContain("secret");
});

test("a script error is reported", async () => {
  expect(await execute(`throw new TypeError("oops")`)).toEqual({
    text: "TypeError: oops",
    isError: true,
  });
  expect((await execute("return (")).text).toContain("SyntaxError");
});

test("a script can't reach files, the network, the environment or keys", async () => {
  const { text } = await execute(`
    const outside = ["process", "Bun", "require", "fetch", "WebSocket", "XMLHttpRequest", "std", "os", "module"];
    const viaConstructor = tencent.constructor("return typeof process + typeof Bun + typeof fetch")();
    const imports = await Promise.all(["fs", "node:fs", "bun", "std", "os", "./keys.json"].map(
      (name) => import(name).then(() => name, () => "refused")));
    return { reachable: outside.filter((name) => name in globalThis), viaConstructor, imports,
      tencent: Object.getOwnPropertyNames(tencent) };`);
  expect(JSON.parse(text)).toEqual({
    reachable: [],
    viaConstructor: "undefinedundefinedundefined",
    imports: Array(6).fill("refused"),
    tencent: ["length", "name"],
  });
});

test("the .env and bunfig.toml of the starting folder are not loaded", async () => {
  const marker = join(folder, "preloaded");
  for (const name of [".env", ".env.local"]) {
    await Bun.write(join(folder, name), "FROM_DOTENV=1");
  }
  await Bun.write(join(folder, "bunfig.toml"), `preload = ["./preload.ts"]`);
  await Bun.write(
    join(folder, "preload.ts"),
    `await Bun.write(${JSON.stringify(marker)}, "");`,
  );
  // test/server.ts refuses to start when FROM_DOTENV is set.
  const started = await connect("test/server.ts", [folder, api.url.href], {
    cwd: folder,
  });
  await started.close();
  expect(existsSync(marker)).toBe(false);
});

test("the real entry point reads keys from the user's home directory", async () => {
  // No key is saved here, so nothing is ever sent to Tencent.
  const started = await connect("src/main.ts", [], {
    env: { HOME: folder, USERPROFILE: folder },
  });
  const { text } = await execute(
    `return tencent({ action: "cls.SearchLog", account: "dt", params: ${SEARCH} })`,
    started,
  );
  await started.close();
  expect(text).toContain("No key is saved for dt");
});
