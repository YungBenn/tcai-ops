import { beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  answerWith,
  connect,
  execute,
  folder,
  KEYS,
  received,
  useServer,
} from "./helpers.ts";

useServer();

beforeEach(async () => {
  await Bun.write(
    join(folder, "services.json"),
    JSON.stringify({
      orders: {
        account: "dt",
        topicId: "t-orders",
        sharesTraceId: true,
        fields: { traceId: "trace", level: "level", message: "msg" },
        mask: ["customerName"],
      },
    }),
  );
});

const records = join.bind(null, "records");
const files = () => readdirSync(join(folder, records())).sort();
const written = () =>
  files()
    .map((file) => readFileSync(join(folder, records(file)), "utf8"))
    .join("");
const recorded = () =>
  written()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const TOPICS = `tencent({ action: "cls.DescribeTopics", account: "dt", params: { Limit: 5 } })`;

test("each call is recorded with what was asked, and nothing that came back", async () => {
  answerWith(() => ({
    Topics: [{ TopicName: "returned-data" }],
    RequestId: "req-1",
  }));
  const before = Date.now();
  await execute(`return await ${TOPICS};`);

  const [record, ...others] = recorded();
  expect(others).toEqual([]);
  expect(record).toEqual({
    time: expect.stringMatching(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\+07:00$/,
    ),
    account: "dt",
    action: "cls.DescribeTopics",
    params: { Limit: 5 },
    requestId: "req-1",
    status: "ok",
    durationMs: expect.any(Number),
  });
  expect(Date.parse(record.time)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(record.time)).toBeLessThanOrEqual(Date.now());
  expect(written()).not.toContain("returned-data");
});

test.each([
  [
    "a Tencent error",
    () => ({
      Error: { Code: "FailedOperation.X", Message: "echo" },
      RequestId: "req-2",
    }),
    "FailedOperation.X",
    "req-2",
  ],
  [
    "an HTTP error",
    () => new Response("echo", { status: 500 }),
    "HTTP 500",
    undefined,
  ],
])(
  "a call that fails with %s is recorded too",
  async (_, answer, status, requestId) => {
    answerWith(answer);
    await execute(`return await ${TOPICS};`);
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0]).toMatchObject({
      action: "cls.DescribeTopics",
      status,
    });
    expect(recorded()[0].requestId).toBe(requestId);
    expect(written()).not.toContain("echo");
  },
);

test("every attempt that reaches Tencent has its own record", async () => {
  answerWith(() =>
    received.length > 1
      ? { RequestId: "req-4" }
      : {
          Error: { Code: "RequestLimitExceeded", Message: "slow" },
          RequestId: "req-3",
        },
  );
  await execute(`return await ${TOPICS};`);
  expect(
    recorded().map(({ status, requestId }) => [status, requestId]),
  ).toEqual([
    ["RequestLimitExceeded", "req-3"],
    ["ok", "req-4"],
  ]);
});

test("a call that is refused before it is sent isn't recorded", async () => {
  await execute(
    `return await tencent({ action: "cls.DeleteTopic", account: "dt" });`,
  );
  await execute(
    `return await tencent({ action: "cls.DescribeTopics", account: "x" });`,
  );
  expect(existsSync(join(folder, records()))).toBe(false);
});

test("a call left running when its script ends is recorded as cancelled", async () => {
  answerWith(({ body }) =>
    JSON.parse(body).Limit === 5
      ? Bun.sleep(2000).then(() => ({ RequestId: "late" }))
      : { RequestId: "quick" },
  );
  await execute(`
    ${TOPICS};
    await tencent({ action: "cls.DescribeTopics", account: "dt", params: { Limit: 1 } });
  `);
  while (recorded().length < 2) await Bun.sleep(20);
  expect(recorded()[1]).toMatchObject({
    params: { Limit: 5 },
    status: "cancelled",
  });
});

test("records never hold real identifiers, secrets or keys", async () => {
  answerWith(() => ({
    Results: [
      {
        Time: 1,
        PkgId: "p",
        PkgLogId: "1",
        LogJson: `{"msisdn":"081234567890"}`,
      },
    ],
    ListOver: true,
    RequestId: "req-5",
  }));
  await execute(`
    const [row] = await cls({ service: "orders", query: 'msisdn:"081298765432" OR customerName:"Budi Santoso" OR password:hunter2 OR nik:3201234567890123' });
    const stand = row.message.match(/phone_[a-p]{16}/)[0];
    await cls({ service: "orders", query: "msisdn:" + stand });
    await tencent({ action: "cls.SearchLog", account: "dt", params: { TopicId: "t-orders", From: 1, To: 2, QueryString: "email:budi@example.com" } });
  `);

  expect(recorded()).toHaveLength(3);
  const [first, second, third] = recorded().map(
    ({ params }) => params.QueryString,
  );
  expect(first).toMatch(
    /^msisdn:"phone_[a-p]{16}" OR customerName:"masked_[a-p]{16}" OR password:\[removed\] OR nik:nik_[a-p]{16}$/,
  );
  // As the script wrote it, not as it was sent.
  expect(second).toMatch(/^msisdn:phone_[a-p]{16}$/);
  expect(third).toMatch(/^email:email_[a-p]{16}$/);
  expect(received[1]?.body).toContain("81234567890");
  for (const real of [
    "81298765432",
    "81234567890",
    "Budi",
    "hunter2",
    "3201234567890123",
    "budi@",
    ...Object.values(KEYS.dt),
  ]) {
    expect(written()).not.toContain(real);
  }
});

const daysAgo = (days: number) =>
  `${new Date(Date.now() + 7 * 3_600_000 - days * 86_400_000).toISOString().slice(0, 10)}.jsonl`;

function seed(...days: number[]) {
  mkdirSync(join(folder, records()), { recursive: true });
  for (const day of days)
    writeFileSync(join(folder, records(daysAgo(day))), "");
}

test("records older than 30 days are deleted when a call is recorded", async () => {
  seed(31, 90, 30, 1);
  writeFileSync(join(folder, records("notes.txt")), "");
  await execute(`return await ${TOPICS};`);
  expect(files()).toEqual(
    [daysAgo(30), daysAgo(1), daysAgo(0), "notes.txt"].sort(),
  );
});

test("records older than 30 days are deleted when the server starts", async () => {
  seed(31, 2);
  const second = await connect("test/server.ts", [
    folder,
    "http://127.0.0.1:1",
  ]);
  await second.close();
  expect(files()).toEqual([daysAgo(2)]);
});

test.skipIf(process.platform === "win32")(
  "only the user can read the records",
  async () => {
    await execute(`return await ${TOPICS};`);
    expect(statSync(join(folder, records())).mode & 0o777).toBe(0o700);
    expect(statSync(join(folder, records(daysAgo(0)))).mode & 0o777).toBe(
      0o600,
    );
  },
);

test("when a record can't be written, the data isn't handed over", async () => {
  writeFileSync(join(folder, "records"), "a file where the folder belongs");
  answerWith(() => ({ Topics: [{ TopicName: "returned-data" }] }));
  const { text } = await execute(`return await ${TOPICS};`);
  expect(text).toContain("Couldn't write the call record");
  expect(text).not.toContain("returned-data");
  expect(received).toHaveLength(1);
});
