import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  answerWith,
  client,
  execute,
  folder,
  type Received,
  received,
  useServer,
} from "./helpers.ts";

useServer();

const service = (account: string, topicId: string, more: object = {}) => ({
  account,
  topicId,
  sharesTraceId: true,
  fields: { traceId: "trace_id", level: "level", message: "msg" },
  ...more,
});
const MAP = {
  gateway: service("api", "topic-gateway"),
  orders: service("dt", "topic-orders", { mask: ["customerName"] }),
  batch: service("dt", "topic-batch", { sharesTraceId: false }),
};
const saveMap = (map: object) =>
  Bun.write(join(folder, "services.json"), JSON.stringify(map));
beforeEach(async () => {
  await saveMap(MAP);
});

const TIME = Date.UTC(2026, 11, 23, 7, 5, 6);
const MINUTE = 60_000;
const log = (fields: object, time = TIME) => ({
  Time: time,
  PkgId: "pkg-1",
  PkgLogId: "7",
  LogJson: JSON.stringify(fields),
});
const found = (Results: unknown[]) => ({ Results, ListOver: true });
const failure = { Error: { Code: "FailedOperation.X", Message: "details" } };
const sent = () => received.map(({ body }) => JSON.parse(body));
const topic = ({ body }: Received) => JSON.parse(body).TopicId;
/** The value that a script returns, and the warnings above it. */
async function run(script: string) {
  const { text, isError } = await execute(
    `return JSON.stringify(await (async () => {${script}})())`,
  );
  expect(isError).toBe(false);
  const lines = text.split("\n");
  return {
    value: JSON.parse(JSON.parse(lines.pop() ?? "")),
    warnings: lines.join("\n"),
  };
}

test("the tool description names every function", async () => {
  const { tools } = await client.listTools();
  for (const name of [
    "services(",
    "trend(",
    "trace(",
    "around(",
    "group:",
    "tke(",
  ]) {
    expect(tools[0]?.description).toContain(name);
  }
});

test("the server tells Claude how to investigate, within Claude Code's limit", () => {
  const instructions = client.getInstructions() ?? "";
  for (const name of [
    "services()",
    "trend()",
    "group: true",
    "trace()",
    "tke()",
  ]) {
    expect(instructions).toContain(name);
  }
  expect(instructions).toContain("around(");
  // Older versions of Claude Code cut a longer one without a word.
  expect(instructions.length).toBeLessThanOrEqual(2048);
});

test("services lists the names and fields, but no topic IDs", async () => {
  const { value, warnings } = await run("return services()");
  expect(value).toHaveLength(3);
  expect(value[1]).toEqual({
    service: "orders",
    account: "dt",
    sharesTraceId: true,
    fields: { traceId: "trace_id", level: "level", message: "msg" },
  });
  expect(JSON.stringify(value)).not.toContain("topic-");
  expect(warnings).toBe("");
  expect(received).toEqual([]);
});

test("extra fields of a log are returned, masked like the rest", async () => {
  answerWith(() =>
    found([
      log({
        status: 502,
        http: { path: "/orders" },
        password: "x1",
        customerName: "Budi",
        phone: "081234567890",
      }),
    ]),
  );
  const { value } = await run(`return cls({ service: "orders",
    fields: ["status", "http.path", "password", "customerName", "phone", "none"] })`);
  expect(value[0].fields).toEqual({
    status: 502,
    "http.path": "/orders",
    password: "[removed]",
    customerName: expect.stringMatching(/^masked_/),
    phone: expect.stringMatching(/^phone_/),
    none: null,
  });
});

test("group counts messages that differ only in numbers and IDs", async () => {
  const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
  answerWith(() =>
    found([
      log({ msg: "db down\n  at line 1", level: "ERROR" }, TIME + 3000),
      log(
        {
          msg: `order 12 of 081234567890 took 312 ms (${uuid})`,
          level: "ERROR",
          trace_id: "t2",
        },
        TIME + 2000,
      ),
      log(
        {
          msg: `order 3456 of 081298765432 took 5 ms (${uuid.replace("0f", "1a")})`,
          level: "ERROR",
          trace_id: "t1",
        },
        TIME,
      ),
    ]),
  );
  const { value } = await run(`return cls({ service: "orders", group: true })`);
  expect(value).toMatchObject([
    {
      account: "dt",
      service: "orders",
      count: 2,
      first: "2026-12-23T14:05:06.000+07:00",
      last: "2026-12-23T14:05:08.000+07:00",
      level: "ERROR",
      message: "order * of phone_* took * ms (*)",
      traceId: "t2",
      context: { PkgId: "pkg-1" },
    },
    { count: 1, message: "db down", traceId: null },
  ]);
});

test("group keeps HTTP statuses and extra fields apart", async () => {
  const rows = [
    { msg: "upstream returned 502", path: "/orders/1234" },
    { msg: "upstream returned 502", path: "/orders/5678" },
    { msg: "upstream returned 503", path: "/orders/1234" },
    { msg: "upstream returned 503", path: "/bills/1234" },
  ];
  answerWith(() => found(rows.map((row) => log(row))));
  const { value } = await run(
    `return cls({ service: "gateway", fields: ["path"], group: true })`,
  );
  expect(
    value.map((one: { count: number; message: string; fields: object }) => [
      one.count,
      one.message,
      one.fields,
    ]),
  ).toEqual([
    [2, "upstream returned 502", { path: "/orders/*" }],
    [1, "upstream returned 503", { path: "/orders/*" }],
    [1, "upstream returned 503", { path: "/bills/*" }],
  ]);
});

test("group doesn't take an ID or an amount for an HTTP status", async () => {
  const messages = ["id=502 slow", "id=77 slow", "took 503 ms", "took 9 ms"];
  answerWith(() => found(messages.map((msg) => log({ msg }))));
  const { value } = await run(`return cls({ service: "orders", group: true })`);
  expect(value).toMatchObject([
    { count: 2, message: "id=* slow" },
    { count: 2, message: "took * ms" },
  ]);
});

test("group keeps apart the statuses in JSON and in extra fields", async () => {
  const messages = [
    `{"status":502,"ms":12}`,
    `{"status":404,"ms":7}`,
    "status:502 errorCode: 503",
    "status:404 errorCode: 503",
  ];
  answerWith(() => found(messages.map((msg) => log({ msg }))));
  const inText = await run(`return cls({ service: "orders", group: true })`);
  expect(
    inText.value.map(({ message }: { message: string }) => message),
  ).toEqual([
    `{"status":502,"ms":*}`,
    `{"status":404,"ms":*}`,
    "status:502 errorCode: 503",
    "status:404 errorCode: 503",
  ]);

  const statuses = [499, "200", 520, 200].map((status) =>
    log({ msg: "x", http: { status }, took: status }),
  );
  answerWith(() => found(statuses));
  const { value } = await run(
    `return cls({ service: "orders", fields: ["http.status", "took"], group: true })`,
  );
  expect(value).toMatchObject([
    { count: 2, fields: { "http.status": "200", took: "*" } },
    { count: 1, fields: { "http.status": "499", took: "*" } },
    { count: 1, fields: { "http.status": "520", took: "*" } },
  ]);
});

test("group compares long messages after their IDs are left out", async () => {
  const messages = [7, 123456789].map(
    (id) => `order ${id} failed ${"x".repeat(400)}`,
  );
  answerWith(() => found(messages.map((msg) => log({ msg }))));
  const { value } = await run(`return cls({ service: "orders", group: true })`);
  expect(value).toMatchObject([{ count: 2 }]);
  expect(value[0].message).toHaveLength(300);
});

test("groups of only part of the logs say so", async () => {
  answerWith(() => ({ Results: [log({ msg: "a" })], ListOver: false }));
  const { warnings } = await run(
    `return cls({ service: "orders", group: true })`,
  );
  expect(warnings).toContain("The counts cover only those rows.");
});

test("trace IDs crowded out by a noisy one are reported", async () => {
  answerWith(() => ({
    Results: [log({ trace_id: "noisy" }), log({ trace_id: "noisy" })],
    ListOver: false,
    Context: "more",
  }));
  const { warnings } = await run(
    `return cls({ service: "orders", traceIds: ["noisy", "a", "b", null], limit: 2 })`,
  );
  expect(warnings).toContain("2 of the 3 trace IDs have no orders row");
});

test.each([`fields: ["a"]`, "group: true"])(
  "%s can't be combined with SQL",
  async (option) => {
    const { text, isError } = await execute(
      `return cls({ service: "orders", query: "* | select 1", ${option} })`,
    );
    expect(isError).toBe(true);
    expect(text).toContain("can't be combined with SQL");
    expect(received).toEqual([]);
  },
);

test("trend counts the matching logs over time, in WIB", async () => {
  answerWith(() => ({
    HistogramInfos: [
      { BTime: TIME, Count: 0 },
      { BTime: TIME + MINUTE, Count: 14 },
    ],
  }));
  const { value } = await run(
    `return trend({ service: "orders", query: "level:ERROR" })`,
  );
  const labels = { account: "dt", service: "orders" };
  expect(value).toEqual([
    { ...labels, time: "2026-12-23T14:05:06.000+07:00", count: 0 },
    { ...labels, time: "2026-12-23T14:06:06.000+07:00", count: 14 },
  ]);
  const [body] = sent();
  expect(body).toMatchObject({
    TopicId: "topic-orders",
    Query: "level:ERROR",
    SyntaxRule: 1,
    Interval: MINUTE / 2,
  });
  expect(body.To - body.From).toBe(30 * MINUTE);
});

test("trend warns when it counts nothing for a field that isn't in the map", async () => {
  const trend = (query: string, Count: number) => {
    answerWith(() => ({ HistogramInfos: [{ BTime: TIME, Count }] }));
    return run(`return trend({ service: "orders", query: "${query}" })`);
  };
  const { warnings } = await trend("levle:ERROR", 0);
  expect(warnings).toContain("doesn't list the searched field levle");
  expect((await trend("levle:ERROR", 1)).warnings).toBe("");
  expect((await trend("level:ERROR", 0)).warnings).toBe("");
});

test.each([
  [`since: "2h"`, 5 * MINUTE],
  [`since: "7d"`, 6 * 60 * MINUTE],
  [`since: "90d"`, 2 * 24 * 60 * MINUTE],
  [`since: "2h", interval: "1m"`, MINUTE],
])("trend with %s has an interval of %d ms", async (period, interval) => {
  answerWith(() => ({ HistogramInfos: null }));
  await run(`return trend({ service: "orders", ${period} })`);
  expect(sent()[0].Interval).toBe(interval);
});

test.each([
  [`since: "7d", interval: "1m"`, "more than 200 counts"],
  [`interval: "0m"`, "more than 200 counts"],
  [`query: "* | select 1"`, "SQL"],
])("trend with %s is refused", async (option, reason) => {
  const { text, isError } = await execute(
    `return trend({ service: "orders", ${option} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain(reason);
  expect(received).toEqual([]);
});

test("trace finds one request in every service that shares the trace ID", async () => {
  answerWith((request) =>
    topic(request) === "topic-gateway"
      ? found([log({ trace_id: "t1", msg: "504" }, TIME + 3000)])
      : found([
          log({ trace_id: "t1", msg: "timeout" }, TIME + 2000),
          log({ trace_id: "t1", msg: "start" }, TIME),
        ]),
  );
  const { value, warnings } = await run(
    `return trace({ traceId: "t1", since: "2h", fields: ["msg"] })`,
  );
  expect(
    value.map((row: { service: string; message: string }) => [
      row.service,
      row.message,
    ]),
  ).toEqual([
    ["orders", "start"],
    ["orders", "timeout"],
    ["gateway", "504"],
  ]);
  expect(value[0].fields).toEqual({ msg: "start" });
  expect(warnings).toContain("Not searched");
  expect(warnings).toContain("batch");
  expect(sent().map((body) => body.QueryString)).toEqual([
    `trace_id:"t1"`,
    `trace_id:"t1"`,
  ]);
});

test("trace goes on when one account fails, and says when it finds nothing", async () => {
  answerWith((request) =>
    topic(request) === "topic-gateway"
      ? failure
      : found([log({ trace_id: "t1" })]),
  );
  const partly = await run(`return trace({ traceId: "t1" })`);
  expect(partly.value).toHaveLength(1);
  expect(partly.warnings).toContain("The result is incomplete");
  expect(partly.warnings).not.toContain("Try a longer period");

  answerWith(() => found([]));
  const none = await run(`return trace({ traceId: "t1" })`);
  expect(none.value).toEqual([]);
  expect(none.warnings).toContain("Try a longer period");
});

test("trace is refused when no service shares its trace ID", async () => {
  await saveMap({ batch: MAP.batch });
  const { text, isError } = await execute(`return trace({ traceId: "t1" })`);
  expect(isError).toBe(true);
  expect(text).toContain("No service in the service map shares");
});

test("around returns the lines around a row as rows, masked", async () => {
  answerWith(({ headers }) =>
    headers.get("x-tc-action") === "SearchLog"
      ? found([log({ msg: "boom" })])
      : {
          LogContextInfos: [
            {
              BTime: "2026-12-23 15:05:07.000", // UTC+8, as in Tencent's example.
              PkgId: "pkg-1",
              PkgLogId: 8,
              Content: `{"msg":"after","customerName":"Budi"}`,
            },
            {
              BTime: TIME - 1000,
              PkgId: "pkg-1",
              PkgLogId: 6,
              Content: "",
              RawLog: "call 081234567890",
            },
          ],
        },
  );
  const { value } = await run(`
    const [row] = await cls({ service: "orders" });
    return around({ row, before: 3, fields: ["customerName"] });`);
  expect(sent()[1]).toEqual({
    TopicId: "topic-orders",
    BTime: "2026-12-23 15:05:06.000",
    PkgId: "pkg-1",
    PkgLogId: 7,
    PrevLogs: 3,
    NextLogs: 10,
  });
  expect(value).toMatchObject([
    {
      service: "orders",
      time: "2026-12-23T14:05:05.000+07:00",
      message: expect.stringMatching(/^call phone_[a-p]{16}$/),
    },
    {
      time: "2026-12-23T14:05:07.000+07:00",
      message: "after",
      fields: { customerName: expect.stringMatching(/^masked_/) },
      context: { PkgLogId: 8 },
    },
  ]);
});

test("around works on a group, and refuses a row without a context", async () => {
  answerWith(({ headers }) =>
    headers.get("x-tc-action") === "SearchLog"
      ? found([log({ msg: "boom" })])
      : { LogContextInfos: null },
  );
  const { value } = await run(`
    const [row] = await cls({ service: "orders", group: true });
    return around({ row });`);
  expect(value).toEqual([]);
  const { text, isError } = await execute(
    `return around({ row: { service: "orders", n: 1 } })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain("context");
});

test.each([
  `trend({ service: "orders" })`,
  `around({ row: { service: "orders", context: { BTime: "1", PkgId: "p", PkgLogId: 1 } } })`,
])("%s gives no rows and a warning when the account fails", async (call) => {
  answerWith(() => failure);
  const { value, warnings } = await run(`return ${call}`);
  expect(value).toEqual([]);
  expect(warnings).toStartWith("Warning: The result is incomplete");
});
