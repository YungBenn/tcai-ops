import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  answerWith,
  api,
  client,
  execute,
  folder,
  KEYS,
  type Received,
  ROOT,
  received,
  useServer,
} from "./helpers.ts";

useServer();

const fields = { traceId: "trace", level: "level", message: "msg" };
beforeEach(async () => {
  await Bun.write(
    join(folder, "services.json"),
    JSON.stringify({
      gateway: { account: "api", topicId: "t1", sharesTraceId: true, fields },
      orders: { account: "dt", topicId: "t2", sharesTraceId: true, fields },
    }),
  );
});

const TENCENT = `tencent({ action: "cls.DescribeTopics", account: "dt" })`;
const REFRESH = `bun run --cwd "${ROOT}" save-key dt`;
const failure = (Code: string, Message = "details") => ({
  Error: { Code, Message },
  RequestId: "r1",
});
const found = {
  Results: [
    {
      Time: 1,
      PkgId: "p",
      PkgLogId: "1",
      LogJson: `{"trace":"t","msg":"502"}`,
    },
  ],
  ListOver: true,
};
/** Fails for the account dt only. */
const dtFails =
  (Code: string) =>
  ({ headers }: Received) =>
    headers.get("x-tc-token") === KEYS.api.token ? found : failure(Code);

test("the tool description explains what a failed call returns", async () => {
  const { tools } = await client.listTools();
  expect(tools[0]?.description).toContain("resolves to null");
  expect(tools[0]?.description).toContain("often []");
});

test("a failed call returns no data and adds a warning naming the account", async () => {
  answerWith(() => failure("FailedOperation.X", "topic is gone"));
  const { text, isError } = await execute(
    `return JSON.stringify([await cls({ service: "orders" }), await ${TENCENT}]);`,
  );
  expect(isError).toBe(false);
  const lines = text.split("\n");
  expect(lines).toHaveLength(3);
  for (const [i, action] of ["SearchLog", "DescribeTopics"].entries()) {
    expect(lines[i]).toStartWith("Warning: The result is incomplete");
    expect(lines[i]).toContain(
      `cls.${action} on dt failed: FailedOperation.X: topic is gone`,
    );
  }
  expect(lines[2]).toBe(`"[[],null]"`);
});

test("cls keeps the rows it read when a later page fails", async () => {
  answerWith(() =>
    received.length === 1
      ? { ...found, ListOver: false, Context: "next" }
      : failure("FailedOperation.X"),
  );
  const { text } = await execute(
    `return (await cls({ service: "orders", limit: 2000 })).length`,
  );
  expect(text).toStartWith("Warning: The result is incomplete");
  expect(text).toContain("The 1 orders rows that were read are kept");
  expect(text).toEndWith("\n1");
});

test("cls keeps the rows of the other trace IDs when one batch fails", async () => {
  answerWith(({ body }) =>
    body.includes("id100") ? failure("FailedOperation.X") : found,
  );
  const { text } = await execute(`
    const traceIds = Array.from({ length: 250 }, (_, i) => "id" + i);
    return (await cls({ service: "orders", traceIds })).length`);
  expect(text).toStartWith("Warning: The result is incomplete");
  expect(text).toContain("others are missing");
  expect(text).toEndWith("\n2");
  expect(received).toHaveLength(3);
});

test("one expired key gives a warning and the other account's rows", async () => {
  answerWith(dtFails("AuthFailure.TokenFailure"));
  const { text, isError } = await execute(`
    const both = await Promise.all([cls({ service: "orders" }), cls({ service: "gateway" })]);
    return both.flat().map((row) => row.account + " " + row.message);`);
  expect(isError).toBe(false);
  expect(text).toStartWith("Warning: The result is incomplete");
  expect(text).toContain("dt");
  expect(text).toContain("api 502");
  expect(received).toHaveLength(2); // Not retried.
});

test.each([
  "AuthFailure",
  "AuthFailure.TokenFailure",
  "AuthFailure.SecretIdNotFound",
])("%s is reported as a key to refresh from CloudShell", async (code) => {
  // Tencent may echo the key, so its own message must not be shown.
  answerWith(() => failure(code, "bad key dt-id"));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("CloudShell");
  expect(text).toContain(REFRESH);
  expect(text).not.toContain("bad key");
});

test("a missing key is reported with the command to run", async () => {
  await Bun.write(join(folder, "keys.json"), JSON.stringify({ api: KEYS.api }));
  const { text, isError } = await execute(`return ${TENCENT}`);
  expect(isError).toBe(false);
  expect(text).toContain("No key is saved for dt");
  expect(text).toContain("CloudShell");
  expect(text).toContain(REFRESH);
  expect(received).toEqual([]);
});

test("a wrong clock is not reported as an expired key", async () => {
  answerWith(() => failure("AuthFailure.SignatureExpire"));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("dt");
  expect(text).toContain("clock is wrong");
  expect(text).not.toContain("CloudShell");
});

test("a missing permission is not reported as an expired key", async () => {
  answerWith(() => failure("AuthFailure.UnauthorizedOperation"));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("AuthFailure.UnauthorizedOperation");
  expect(text).not.toContain("CloudShell");
});

test("a refreshed key works on the next call without a restart", async () => {
  answerWith(({ headers }) =>
    headers.get("x-tc-token") === "fresh"
      ? { Topics: [] }
      : failure("AuthFailure.TokenFailure"),
  );
  expect((await execute(`return ${TENCENT}`)).text).toContain("CloudShell");
  await Bun.write(
    join(folder, "keys.json"),
    JSON.stringify({ ...KEYS, dt: { ...KEYS.dt, token: "fresh" } }),
  );
  expect((await execute(`return ${TENCENT}`)).text).toBe(`{"Topics":[]}`);
});

test.each([
  ["RequestLimitExceeded", () => failure("RequestLimitExceeded")],
  ["LimitExceeded.LogSearch", () => failure("LimitExceeded.LogSearch")],
  ["HTTP 503", () => new Response("", { status: 503 })],
])("%s is retried", async (_, fail) => {
  answerWith(() => (received.length < 3 ? fail() : { Topics: [] }));
  expect((await execute(`return ${TENCENT}`)).text).toBe(`{"Topics":[]}`);
  expect(received).toHaveLength(3);
});

test("a dropped connection is retried", async () => {
  const { port } = api;
  await api.stop(true);
  const answered = execute(`return ${TENCENT}`);
  await Bun.sleep(150);
  const back = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ Response: { Topics: [] } }),
  });
  try {
    expect((await answered).text).toBe(`{"Topics":[]}`);
  } finally {
    await back.stop(true);
  }
});

test("retrying stops after a few times", async () => {
  answerWith(() => failure("RequestLimitExceeded"));
  const { text } = await execute(`return ${TENCENT}`);
  expect(text).toContain("RequestLimitExceeded");
  expect(received).toHaveLength(4);
});

test.each([
  ["InternalError", () => failure("InternalError")],
  [
    "LimitExceeded.SearchResultTooLarge",
    () => failure("LimitExceeded.SearchResultTooLarge"),
  ],
  ["HTTP 400", () => new Response("", { status: 400 })],
])("%s is not retried", async (_, fail) => {
  answerWith(fail);
  expect((await execute(`return ${TENCENT}`)).text).toStartWith("Warning:");
  expect(received).toHaveLength(1);
});

test("at most 10 calls run at once, across scripts", async () => {
  let running = 0;
  let most = 0;
  answerWith(async () => {
    running += 1;
    most = Math.max(most, running);
    await Bun.sleep(20);
    running -= 1;
    return received.length % 5 ? { Topics: [] } : failure("InternalError");
  });
  const script = `
    const calls = Array.from({ length: 20 }, () => ${TENCENT});
    return (await Promise.all(calls)).length;`;
  const answers = await Promise.all([execute(script), execute(script)]);
  for (const { text } of answers) expect(text).toEndWith("20");
  expect(received).toHaveLength(40);
  expect(most).toBe(10);
});

test("the warnings are still shown when the script fails", async () => {
  answerWith(() => failure("AuthFailure.TokenFailure"));
  const { text, isError } = await execute(`return (await ${TENCENT}).Topics`);
  expect(isError).toBe(true);
  expect(text).toStartWith("Warning: The result is incomplete");
  expect(text).toContain("TypeError");
});
