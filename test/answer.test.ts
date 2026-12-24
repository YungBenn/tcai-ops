import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  answerWith,
  execute,
  folder,
  type Received,
  received,
  useServer,
} from "./helpers.ts";

useServer();

const service = (account: string) => ({
  account,
  topicId: "topic",
  sharesTraceId: true,
  fields: { traceId: "trace", level: "level", message: "msg" },
});

beforeEach(async () => {
  await Bun.write(
    join(folder, "services.json"),
    JSON.stringify({ orders: service("dt") }),
  );
});

const log = (msg: string) => ({
  Time: Date.UTC(2026, 11, 23),
  PkgId: "p",
  PkgLogId: "1",
  LogJson: JSON.stringify({ trace: "t", level: "ERROR", msg }),
});
const answer = async (script: string) => (await execute(script)).text;
const CAP = 24_000; // About 6,000 tokens.

test("a list of rows is a table with each column name once", async () => {
  expect(
    await answer(`return [
      { name: "a", count: 1, detail: { ok: true, tags: ["x"] } },
      { name: "b", count: null, extra: {} },
    ]`),
  ).toBe(`name|count|detail.ok|detail.tags|extra\na|1|true|["x"]|\nb||||{}`);
});

test("values that never change are written once, above the table", async () => {
  expect(
    await answer(`return [1, 2, 3].map((i) =>
      ({ service: "a|b", i, context: { topic: "t", empty: null } }))`),
  ).toBe(
    "Same in every row: service=a\\|b|context.topic=t|context.empty=\ni\n1\n2\n3",
  );
});

test.each([
  [
    "a value missing from one row",
    `[{ i: 1, a: "x" }, { i: 2 }, { i: 3, a: "x" }]`,
    "i|a\n1|x\n2|\n3|x",
  ],
  ["rows that are all equal", `[{ a: 1 }, { a: 1 }, { a: 1 }]`, "a\n1\n1\n1"],
])("%s stays in the table", async (_, rows, table) => {
  expect(await answer(`return ${rows}`)).toBe(table);
});

test("a cut answer still shows the values written on top", async () => {
  const text = await answer(
    `return Array.from({ length: 5000 }, (_, i) => ({ service: "orders", text: i + "x".repeat(50) }))`,
  );
  const [warning, shared, header, ...lines] = text.split("\n");
  expect(warning).toContain(`showing ${lines.length} of 5000 rows`);
  expect(shared).toBe("Same in every row: service=orders");
  expect(header).toBe("text");
  expect(text.length).toBeLessThan(CAP + 200);
});

test.each([
  `{ total: 2 }`,
  `[1, 2]`,
  `[{ a: 1 }, 2]`,
  `[[1]]`,
  `[]`,
  `[{}]`,
  `"text"`,
])("%s is not a list of rows and stays JSON", async (value) => {
  expect(await answer(`return ${value}`)).toBe(
    JSON.stringify(new Function(`return ${value}`)()),
  );
});

test("line breaks and separators inside a value don't break the table", async () => {
  answerWith(() => ({ Results: [log("a|b\r\nc\\nd\u2028e")], ListOver: true }));
  const lines = (await answer(`return cls({ service: "orders" })`)).split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("|a\\|b\\r\\nc\\\\nd\\u2028e|");
});

test("a long answer is cut between rows and says how many are shown", async () => {
  const text = await answer(
    `return Array.from({ length: 1000 }, (_, i) => ({ i, text: i % 2 + "x".repeat(99) }))`,
  );
  const [warning, header, ...lines] = text.split("\n");
  expect(warning).toBe(
    `Warning: The answer was shortened: showing ${lines.length} of 1000 rows. Narrow the question to see the rest.`,
  );
  expect(header).toBe("i|text");
  expect(lines.at(-1)).toBe(
    `${lines.length - 1}|${(lines.length - 1) % 2}${"x".repeat(99)}`,
  );
  expect(text.length).toBeLessThan(CAP + 200);
  expect(text.length).toBeGreaterThan(CAP - 200);
});

test("a very long value is shortened and marked, and keeps the other rows", async () => {
  const text = await answer(
    `return [{ v: "x".repeat(100000) }, { v: "second" }, { v: "third" }]`,
  );
  const [warning, , long, ...rest] = text.split("\n");
  expect(warning).toStartWith("Warning: Long values were shortened");
  expect(long).toEndWith("…[shortened from 100000 characters]");
  expect(rest).toEqual(["second", "third"]);
});

test("a long value is left whole when the answer fits", async () => {
  expect(await answer(`return [{ v: "x".repeat(5000) }]`)).toBe(
    `v\n${"x".repeat(5000)}`,
  );
});

test("one row too wide to fit is cut off and says so", async () => {
  const text = await answer(`
    const row = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["c" + i, "x".repeat(3000)]));
    return [row, row];`);
  expect(text).toContain("showing 1 of 2 rows, and that one is cut off");
  expect(text.length).toBeLessThan(CAP + 300);
});

test.each([
  ["a long list of numbers", `return Array.from({ length: 20000 }, () => 1)`],
  ["a long error", `throw new Error("x".repeat(100000))`],
])("%s is cut to the cap", async (_, script) => {
  const text = await answer(script);
  expect(text).toStartWith("Warning: The answer was shortened");
  expect(text.length).toBeLessThan(CAP + 200);
});

test("a long value in JSON doesn't push out the other values", async () => {
  const text = await answer(`return { a: "x".repeat(100000), b: "kept" }`);
  expect(text).toStartWith("Warning: Long values were shortened");
  expect(text).toEndWith(`[shortened from 100000 characters]","b":"kept"}`);
});

const partly = (count: number) => () => ({
  Results: Array.from({ length: count }, () => log("m")),
  ListOver: false,
  Context: "more",
});

test("logs that were not all read add a warning on top", async () => {
  answerWith(partly(3));
  expect(
    await answer(`await cls({ service: "orders", limit: 3 }); return 1`),
  ).toBe(
    "Warning: More orders logs match than the 3 rows read. Narrow the period or the query, or raise limit.\n1",
  );
});

test("rows dropped to keep the limit across batches add the warning", async () => {
  answerWith(() => ({ Results: [log("m"), log("m")], ListOver: true }));
  const text = await answer(`
    const traceIds = Array.from({ length: 150 }, (_, i) => "id" + i);
    await cls({ service: "orders", traceIds, limit: 3 }); return 1`);
  expect(text).toStartWith("Warning: More orders logs match than the 3 rows");
});

test("logs that were all read add no warning", async () => {
  answerWith(() => ({ Results: [log("m")], ListOver: true }));
  expect(await answer(`await cls({ service: "orders" }); return 1`)).toBe("1");
});

test.each([
  [`cls({ service: "orders", query: "* | select count(*)" })`, "orders"],
  [
    `tencent({ action: "cls.SearchLog", account: "dt", params: { TopicId: "topic", From: 1, To: 2 } })`,
    "topic topic on dt",
  ],
])("a sampled count from %s is called approximate", async (call, named) => {
  answerWith(() => ({
    Analysis: true,
    AnalysisRecords: [`{"n":1}`],
    SamplingRate: 0.1,
  }));
  const text = await answer(`await ${call}; return 1`);
  expect(text).toBe(
    `Warning: Tencent sampled the logs of ${named}, so the count is approximate.\n1`,
  );
});

test("an exact count adds no warning", async () => {
  answerWith(() => ({ Analysis: true, AnalysisRecords: [], SamplingRate: 1 }));
  expect(
    await answer(
      `await cls({ service: "orders", query: "* | select 1" }); return 1`,
    ),
  ).toBe("1");
});

test("a direct search that leaves logs unread adds a warning", async () => {
  answerWith(partly(2));
  const text = await answer(`
    await tencent({ action: "cls.SearchLog", account: "dt", params: { TopicId: "topic", From: 1, To: 2 } });
    return 1`);
  expect(text).toStartWith(
    "Warning: More logs of topic topic on dt match than the 2 rows read.",
  );
  expect(received as Received[]).toHaveLength(1);
});

test("a script can't remove a warning", async () => {
  answerWith(partly(1));
  const text = await answer(`
    const rows = await cls({ service: "orders", limit: 1 });
    Set.prototype.add = Set.prototype.clear = () => {};
    Array.prototype.join = () => "";
    return rows.map(() => ({ Warning: "none" }));`);
  expect(text.split("\n")).toEqual([
    expect.stringContaining("Warning: More orders logs match"),
    "Warning",
    "none",
  ]);
});
