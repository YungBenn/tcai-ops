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

const MAP = {
  gateway: {
    account: "api",
    topicId: "topic-gateway",
    sharesTraceId: true,
    fields: { traceId: "request_id", level: "severity", message: "error_msg" },
  },
  "order-service": {
    account: "dt",
    topicId: "topic-order",
    sharesTraceId: true,
    fields: { traceId: "trace_id", level: "level", message: "msg" },
  },
  "billing-service": {
    account: "dt",
    topicId: "topic-billing",
    sharesTraceId: false,
    fields: { traceId: "trace", level: "lvl", message: "text" },
    mask: ["customerName"],
  },
};

const saveMap = (map: unknown) =>
  Bun.write(
    join(folder, "services.json"),
    typeof map === "string" ? map : JSON.stringify(map),
  );

beforeEach(async () => {
  await saveMap(MAP);
});

// 2026-12-23 14:05:06.007 in WIB (UTC+7).
const TIME = Date.UTC(2026, 11, 23, 7, 5, 6, 7);
const WIB = "2026-12-23T14:05:06.007+07:00";
const MINUTE = 60_000;

const log = (fields: object, time = TIME) => ({
  Time: time,
  TopicId: "from-response",
  PkgId: "pkg-1",
  PkgLogId: "65536",
  LogJson: JSON.stringify(fields),
});
const found = (results: unknown[], more: object = {}) => ({
  Results: results,
  ListOver: true,
  RequestId: "r1",
  ...more,
});
const sent = () => received.map((request) => JSON.parse(request.body));
// Returned as a string, the rows stay JSON instead of becoming a table.
const rows = async (script: string) => {
  const { text, isError } = await execute(
    `return JSON.stringify(await (async () => {${script}})())`,
  );
  expect(isError).toBe(false);
  // Any warnings are on the lines above.
  return JSON.parse(JSON.parse(text.split("\n").at(-1) ?? ""));
};
const cls = (options: string) => `return cls(${options})`;
const ORDER = `service: "order-service", query: "level:ERROR"`;

test("the tool description explains cls", async () => {
  const { tools } = await client.listTools();
  for (const text of ["cls(", "traceIds", "since", "WIB", "context"]) {
    expect(tools[0]?.description).toContain(text);
  }
});

test("cls finds the account and topic of a service and returns rows", async () => {
  answerWith(() =>
    found([log({ trace_id: "abc", level: "ERROR", msg: "boom" })]),
  );
  expect(await rows(cls(`{ ${ORDER} }`))).toEqual([
    {
      account: "dt",
      service: "order-service",
      time: WIB,
      traceId: "abc",
      level: "ERROR",
      message: "boom",
      context: {
        TopicId: "topic-order",
        BTime: "2026-12-23 15:05:06.007", // Tencent wants UTC+8 here.
        PkgId: "pkg-1",
        PkgLogId: 65536,
      },
    },
  ]);
  expect(received[0]?.headers.get("x-tc-token")).toBe("dt-token");
  const [body] = sent();
  expect(body).toMatchObject({
    TopicId: "topic-order",
    QueryString: "level:ERROR",
    QuerySyntax: 1,
    Limit: 1000,
  });
  expect(body.To - body.From).toBe(30 * MINUTE);
  expect(Math.abs(Date.now() - body.To)).toBeLessThan(MINUTE);
});

test("a row without the mapped fields still shows the whole log", async () => {
  answerWith(() => found([log({ other: "x" })]));
  expect((await rows(cls(`{ ${ORDER} }`)))[0]).toMatchObject({
    traceId: null,
    level: null,
    message: `{"other":"x"}`,
  });
});

test.each([
  ["no LogJson", { LogJson: null, RawLog: "plain text" }, "plain text", null],
  [
    "an empty LogJson",
    { LogJson: "", RawLog: `{"trace_id":"t1","msg":"raw"}` },
    "raw",
    "t1",
  ],
  ["text as LogJson", { LogJson: "not json" }, "not json", null],
])("a log with %s is still shown", async (_, broken, message, traceId) => {
  answerWith(() =>
    found([log({ trace_id: "t0", msg: "fine" }), { ...log({}), ...broken }]),
  );
  expect(await rows(cls(`{ ${ORDER} }`))).toMatchObject([
    { traceId: "t0", message: "fine" },
    { traceId, message },
  ]);
});

test("a log that Tencent couldn't index is masked too", async () => {
  answerWith(() =>
    found([
      { ...log({}), LogJson: null, RawLog: "call 081234567890 password=x1" },
    ]),
  );
  const [{ message }] = await rows(cls(`{ ${ORDER} }`));
  expect(message).toMatch(/^call phone_[a-p]{16} password=\[removed\]$/);
});

test.each([
  [`query: "status:>=500 AND level:ERROR"`, "field status."],
  [`query: "level:ERROR"`, undefined],
  [`query: 'msg:"a: b"'`, undefined],
  [`query: ""`, undefined],
])(
  "no rows for %s warns of a field that isn't mapped: %p",
  async (query, warning) => {
    const { text } = await execute(
      cls(`{ service: "order-service", ${query} }`),
    );
    if (!warning) expect(text).toBe("[]");
    else {
      expect(text).toStartWith("Warning: No order-service log matched");
      expect(text).toContain(warning);
      expect(text).toContain("trace_id, level, msg");
    }
  },
);

test("a row can be used to ask for the lines around it", async () => {
  answerWith(({ headers }: Received) =>
    headers.get("x-tc-action") === "SearchLog"
      ? found([log({ msg: "boom" })])
      : { LogContextInfos: [], RequestId: "r2" },
  );
  await rows(`
    const [row] = await cls({ ${ORDER} });
    return tencent({ action: "cls.DescribeLogContext", account: row.account, params: row.context });`);
  expect(sent()[1]).toMatchObject({ TopicId: "topic-order", PkgLogId: 65536 });
});

test("one call matches gateway errors to service errors across accounts", async () => {
  answerWith(({ headers }: Received) =>
    headers.get("x-tc-token") === "api-token"
      ? found([
          log({ request_id: "t1", severity: "error", error_msg: "502" }),
          log({ request_id: "t2", severity: "error", error_msg: "503" }),
          log({ severity: "error", error_msg: "no trace" }),
        ])
      : found([log({ trace_id: "t2", level: "ERROR", msg: "db down" })]),
  );
  const matches = await rows(`
    const gateway = await cls({ service: "gateway", query: "status:>=500" });
    const errors = await cls({ ${ORDER}, traceIds: gateway.map((row) => row.traceId) });
    return errors.map((error) => ({ error, gateway: gateway.find((row) => row.traceId === error.traceId) }));`);
  expect(matches).toMatchObject([
    {
      error: { account: "dt", service: "order-service", message: "db down" },
      gateway: { account: "api", service: "gateway", message: "503" },
    },
  ]);
  expect(sent()[1].QueryString).toBe(
    `(level:ERROR) AND (trace_id:"t1" OR trace_id:"t2")`,
  );
});

test.each([
  ["[]", "the list of trace IDs is empty"],
  ["[null, null]", "every trace ID given is null"],
])("traceIds %s searches nothing and says so", async (traceIds, reason) => {
  const { text } = await execute(cls(`{ ${ORDER}, traceIds: ${traceIds} }`));
  expect(text).toStartWith("Warning: order-service was not searched");
  expect(text).toContain(reason);
  expect(text.split("\n").at(-1)).toBe("[]");
  expect(received).toEqual([]);
});

test("rows that can't be matched by trace ID add a warning", async () => {
  answerWith(() => found([log({ msg: "a" }), log({ trace_id: "" })]));
  const none = await execute(cls(`{ ${ORDER} }`));
  expect(none.text).toStartWith("Warning: No order-service row");
  expect(none.text).toContain('"trace_id"');

  await saveMap({
    x: { ...MAP.gateway, fields: { ...MAP.gateway.fields, traceId: "" } },
  });
  const unset = await execute(cls(`{ service: "x" }`));
  expect(unset.text).toStartWith("Warning: fields.traceId is empty for x");

  await saveMap(MAP);
  answerWith(() => found([log({ msg: "a" }), log({ trace_id: "t" })]));
  expect((await execute(cls(`{ ${ORDER} }`))).text).not.toContain("Warning");
});

test("the mapped fields can be nested", async () => {
  await saveMap({
    x: {
      ...MAP.gateway,
      fields: { traceId: "ctx.trace", level: "log.level", message: "log.msg" },
    },
  });
  answerWith(() =>
    found([
      log({ ctx: { trace: "t1" }, log: { level: "ERROR", msg: "nested" } }),
      log({ "ctx.trace": "t2", "log.level": "WARN", "log.msg": "flat" }),
    ]),
  );
  expect(
    await rows(cls(`{ service: "x", traceIds: ["t1", "t2"] }`)),
  ).toMatchObject([
    { traceId: "t1", level: "ERROR", message: "nested" },
    { traceId: "t2", level: "WARN", message: "flat" },
  ]);
  expect(sent()[0].QueryString).toBe('ctx.trace:"t1" OR ctx.trace:"t2"');
});

test("SQL columns named like the labels are kept beside them", async () => {
  answerWith(() =>
    found([], {
      Analysis: true,
      AnalysisRecords: [
        `{"service":"payment","n":2}`,
        `{"service":"billing","n":1}`,
      ],
    }),
  );
  const labels = { account: "dt", searched_service: "order-service" };
  expect(
    await rows(
      cls(
        `{ service: "order-service", query: "* | select service, count(*) as n group by service" }`,
      ),
    ),
  ).toEqual([
    { ...labels, service: "payment", n: 2 },
    { ...labels, service: "billing", n: 1 },
  ]);
});

test.each([
  ["* | select a", 100, true],
  ["* | select a", 99, false],
  ["* | select a limit 100", 100, false],
  ["* | select a LIMIT 100;", 100, false],
  ["* | select a from (select a limit 500)", 100, true],
  ["* | select a where b = 'limit 5'", 100, true],
])("%s with %d rows warns of the default cut: %p", async (query, n, warns) => {
  answerWith(() =>
    found([], {
      Analysis: true,
      AnalysisRecords: Array.from({ length: n }, () => `{"a":1}`),
    }),
  );
  for (const call of [
    `cls({ service: "order-service", query: ${JSON.stringify(query)} })`,
    `tencent({ action: "cls.SearchLog", account: "dt", params: { TopicId: "t", From: 1, To: 2, QueryString: ${JSON.stringify(query)} } })`,
  ]) {
    const { text } = await execute(`await ${call}; return 1`);
    expect(text.includes("100 rows when it has no LIMIT")).toBe(warns);
  }
});

test("many trace IDs are searched in batches, newest rows first", async () => {
  let call = 0;
  answerWith(() => {
    call += 1;
    return found([log({ msg: `batch ${call}` }, TIME + call)]);
  });
  const messages = await rows(`
    const traceIds = Array.from({ length: 250 }, (_, i) => "id" + i);
    return (await cls({ service: "order-service", traceIds, limit: 2 })).map((r) => r.message);`);
  expect(messages).toEqual(["batch 3", "batch 2"]);
  // They are sent at the same time, so they can arrive in any order.
  const queries = sent()
    .map((body) => body.QueryString)
    .sort();
  expect(queries).toHaveLength(3);
  expect(queries[2]).toStartWith(`trace_id:"id200" OR `);
});

test("batches of trace IDs are searched at the same time", async () => {
  const allArrived = Promise.withResolvers<void>();
  answerWith(async () => {
    if (received.length === 3) allArrived.resolve();
    await allArrived.promise; // Never answers if the batches run one by one.
    return found([]);
  });
  await rows(`
    const traceIds = Array.from({ length: 250 }, (_, i) => "id" + i);
    return cls({ service: "order-service", traceIds });`);
  expect(received).toHaveLength(3);
});

test("batches of trace IDs stay under CLS's 12 KB as they are sent", async () => {
  // As trace IDs, phone numbers are masked, and sent in every way of writing them.
  const phones = Array.from({ length: 150 }, (_, i) => `0812345678${i + 100}`);
  answerWith(() =>
    found(
      received.length === 1 ? phones.map((trace_id) => log({ trace_id })) : [],
    ),
  );
  const long = "x".repeat(13_000);
  const { isError } = await execute(`
    const ids = (await cls({ ${ORDER} })).map((row) => row.traceId);
    const uuids = Array.from({ length: 150 }, (_, i) => "a".repeat(150) + i);
    await cls({ ${ORDER}, traceIds: [...ids, "${long}", ...uuids] });`);
  expect(isError).toBe(false);
  const queries = sent()
    .slice(1)
    .map((body) => body.QueryString as string);
  const sizes = queries.map((query) => Buffer.byteLength(query));
  expect(sizes.filter((size) => size > 12_000)).toHaveLength(1);
  const all = queries.join();
  expect(queries.find((query) => query.includes(long))).toBe(
    `(level:ERROR) AND (trace_id:"${long}")`,
  );
  for (const phone of phones) expect(all).toContain(`"${phone}"`);
  for (let i = 0; i < 150; i++) {
    expect(all).toContain(`"${"a".repeat(150)}${i}"`);
  }
});

test("a larger limit pages until it is reached", async () => {
  answerWith(() =>
    found(
      Array.from({ length: 1000 }, () => log({})),
      { ListOver: false, Context: `page-${received.length}` },
    ),
  );
  expect(
    await rows(`return (await cls({ ${ORDER}, limit: 2500 })).length`),
  ).toBe(2500);
  const bodies = sent();
  expect(bodies.map((body) => body.Context)).toEqual([
    undefined,
    "page-1",
    "page-2",
  ]);
  // Tencent allows only Context to change between pages.
  expect(new Set(bodies.map((b) => `${b.Limit} ${b.From} ${b.To}`)).size).toBe(
    1,
  );
});

test("paging stops when no more logs match", async () => {
  answerWith(() => found([log({})], { Context: "more" }));
  expect(
    await rows(`return (await cls({ ${ORDER}, limit: 10000 })).length`),
  ).toBe(1);
  expect(received).toHaveLength(1);
});

test.each(["0", "10001", "1.5"])("a limit of %s is refused", async (limit) => {
  const { text, isError } = await execute(cls(`{ ${ORDER}, limit: ${limit} }`));
  expect(isError).toBe(true);
  expect(text).toContain("limit");
  expect(received).toEqual([]);
});

test.each([
  ["45s", MINUTE * 0.75],
  ["15m", 15 * MINUTE],
  ["2h", 120 * MINUTE],
  ["7d", 7 * 24 * 60 * MINUTE],
])("since %s searches that period up to now", async (since, length) => {
  answerWith(() => found([]));
  await rows(cls(`{ ${ORDER}, since: "${since}" }`));
  const [{ From, To }] = sent();
  expect(To - From).toBe(length);
  expect(Math.abs(Date.now() - To)).toBeLessThan(MINUTE);
});

test("every search of a script counts back from the same moment", async () => {
  answerWith(async () => {
    await Bun.sleep(30);
    return found([]);
  });
  await rows(`await cls({ ${ORDER} }); return cls({ ${ORDER} })`);
  const [first, second] = sent();
  expect([second.From, second.To]).toEqual([first.From, first.To]);
});

test("a search for trace IDs looks 5 minutes further on both sides", async () => {
  answerWith(() => found([]));
  const period = `from: "2026-12-23 14:05", to: "2026-12-23 15:00"`;
  await rows(cls(`{ ${ORDER}, ${period}, traceIds: ["a"] }`));
  expect(sent()[0]).toMatchObject({
    From: Date.UTC(2026, 11, 23, 7, 0),
    To: Date.UTC(2026, 11, 23, 8, 5),
  });
  // But not into the future.
  await rows(cls(`{ ${ORDER}, traceIds: ["a"] }`));
  const { From, To } = sent()[1];
  expect(To - From).toBe(35 * MINUTE);
  expect(To).toBeLessThanOrEqual(Date.now());
});

test.each([
  "2026-12-23 14:05",
  "2026-12-23T14:05:00",
  "2026-12-23T07:05:00Z",
  "2026-12-23T14:05:00+07:00",
])("the time %s is read correctly", async (from) => {
  answerWith(() => found([]));
  await rows(cls(`{ ${ORDER}, from: "${from}", to: "2026-12-23 15:00" }`));
  expect(sent()[0]).toMatchObject({
    From: Date.UTC(2026, 11, 23, 7, 5),
    To: Date.UTC(2026, 11, 23, 8),
  });
});

test("one end of a period can be left out", async () => {
  answerWith(() => found([]));
  await rows(cls(`{ ${ORDER}, to: "2026-12-23" }`));
  await rows(cls(`{ ${ORDER}, from: "2026-12-23" }`));
  const midnight = Date.UTC(2026, 11, 22, 17);
  expect(sent()[0]).toMatchObject({
    From: midnight - 30 * MINUTE,
    To: midnight,
  });
  expect(sent()[1].From).toBe(midnight);
});

test.each([
  [`since: "soon"`, "since"],
  [`from: "yesterday"`, "from"],
  [`to: "2026-02-31"`, "to"],
  [`since: "1h", from: "2026-12-23"`, "since"],
  [`from: "2026-12-23 15:00", to: "2026-12-23 14:00"`, "before"],
])("the period %s is refused", async (period, named) => {
  const { text, isError } = await execute(cls(`{ ${ORDER}, ${period} }`));
  expect(isError).toBe(true);
  expect(text).toContain(named);
  expect(received).toEqual([]);
});

test("a query with SQL returns the grouped rows", async () => {
  answerWith(() =>
    found([], {
      Analysis: true,
      AnalysisRecords: [
        `{"level":"ERROR","total":7}`,
        `{"level":"WARN","total":2}`,
      ],
    }),
  );
  const labels = { account: "dt", service: "order-service" };
  expect(
    await rows(
      cls(
        `{ service: "order-service", query: "* | select level, count(*) as total group by level" }`,
      ),
    ),
  ).toEqual([
    { ...labels, level: "ERROR", total: 7 },
    { ...labels, level: "WARN", total: 2 },
  ]);
  expect(sent()[0]).toMatchObject({ UseNewAnalysis: true, QuerySyntax: 1 });
  expect(received).toHaveLength(1);
});

test("trace IDs can't be combined with SQL", async () => {
  const { text, isError } = await execute(
    cls(
      `{ service: "order-service", query: "* | select count(*)", traceIds: ["a"] }`,
    ),
  );
  expect(isError).toBe(true);
  expect(text).toContain("SQL");
  expect(received).toEqual([]);
});

test("a pipe inside quotes is not SQL", async () => {
  answerWith(() => found([]));
  await rows(
    cls(`{ service: "order-service", query: 'msg:"a|b"', traceIds: ["a"] }`),
  );
  expect(received).toHaveLength(1);
});

test("a trace ID that could change the query is refused", async () => {
  const { isError } = await execute(
    cls(`{ ${ORDER}, traceIds: ['a" OR "b'] }`),
  );
  expect(isError).toBe(true);
  expect(received).toEqual([]);
});

test.each(["payment-service", "constructor", "__proto__"])(
  "the unknown service %s is refused with the known ones",
  async (service) => {
    const { text, isError } = await execute(cls(`{ service: "${service}" }`));
    expect(isError).toBe(true);
    expect(text).toContain(
      "Known services: gateway, order-service, billing-service",
    );
    expect(received).toEqual([]);
  },
);

test("edits to the service map apply without a restart", async () => {
  answerWith(() => found([]));
  await rows(cls(`{ ${ORDER} }`));
  await saveMap({
    "order-service": { ...MAP["order-service"], topicId: "moved" },
  });
  await rows(cls(`{ ${ORDER} }`));
  expect(sent().map((body) => body.TopicId)).toEqual(["topic-order", "moved"]);
});

test.each([
  ["that is not JSON", "{", "JSON"],
  [
    "with an unknown account",
    { x: { ...MAP.gateway, account: "ess" } },
    "x.account",
  ],
  [
    "with a missing entry",
    { x: { ...MAP.gateway, topicId: undefined } },
    "x.topicId",
  ],
  ["with a misspelled entry", { x: { ...MAP.gateway, masks: [] } }, "masks"],
])("a service map %s says what to fix", async (_, map, named) => {
  await saveMap(map);
  const { text, isError } = await execute(cls(`{ service: "x" }`));
  expect(isError).toBe(true);
  expect(text).toContain("services.json");
  expect(text).toContain(named);
});

test("a missing service map says where to create it", async () => {
  await Bun.file(join(folder, "services.json")).delete();
  const { text, isError } = await execute(cls(`{ ${ORDER} }`));
  expect(isError).toBe(true);
  expect(text).toContain(join(folder, "services.json"));
});

test("trace IDs can't be searched while the trace ID field is unknown", async () => {
  await saveMap({
    x: { ...MAP.gateway, fields: { traceId: "", level: "", message: "" } },
  });
  const { text, isError } = await execute(
    cls(`{ service: "x", traceIds: ["a"] }`),
  );
  expect(isError).toBe(true);
  expect(text).toContain("fields.traceId");
  expect(received).toEqual([]);
});

test("a service without the gateway's trace ID adds one warning on top", async () => {
  answerWith(() => found([]));
  const { text } = await execute(`
    await cls({ service: "billing-service" });
    await cls({ service: "billing-service", traceIds: ["a"] });
    return "done";`);
  expect(text).toBe(
    `Warning: billing-service does not share its trace ID with the gateway, so an empty match proves nothing.\n"done"`,
  );
  // The next script starts without it.
  expect((await execute(`return 1`)).text).toBe("1");
});

test("the warning stays when the script fails", async () => {
  answerWith(() => found([]));
  const { text, isError } = await execute(`
    await cls({ service: "billing-service" });
    throw new Error("oops");`);
  expect(isError).toBe(true);
  expect(text).toStartWith("Warning: billing-service");
  expect(text).toContain("oops");
});
