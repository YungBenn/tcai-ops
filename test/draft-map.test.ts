import { expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  answerWith,
  api,
  execute,
  folder,
  KEYS,
  type Received,
  ROOT,
  received,
  useServer,
} from "./helpers.ts";

useServer();

type Topic = { TopicName: string; TopicId: string; Index?: boolean };
type Account = "dt" | "api";

const topic = (TopicName: string, TopicId: string): Topic => ({
  TopicName,
  TopicId,
  Index: true,
});

const accountOf = ({ headers }: Received): Account =>
  headers.get("authorization")?.includes("dt-id/") ? "dt" : "api";
const action = ({ headers }: Received) => headers.get("x-tc-action");

const failure = (Code: string) => ({
  Error: { Code, Message: "refused" },
  RequestId: "r1",
});

/** Each account's topics, and the sample row of each topic. */
function tencentHas(
  topics: Record<Account, Topic[]>,
  rows: Record<string, unknown> = {},
) {
  answerWith((request) => {
    const params = JSON.parse(request.body);
    if (action(request) === "DescribeTopics") {
      const all = topics[accountOf(request)];
      const { Offset = 0, Limit = 20 } = params;
      return {
        Topics: all.slice(Offset, Offset + Limit),
        TotalCount: all.length,
        RequestId: "r1",
      };
    }
    const row = rows[params.TopicId];
    const log = {
      Time: Date.now(),
      PkgId: "p1",
      PkgLogId: "1",
      LogJson: typeof row === "string" ? row : JSON.stringify(row),
    };
    return { Results: row ? [log] : [], ListOver: true, RequestId: "r1" };
  });
}

async function draft() {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${join(ROOT, "empty.toml")}`,
      join(ROOT, "test/draft-map.ts"),
      folder,
      api.url.href,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output: out + err, exitCode };
}

const draftFile = () => Bun.file(join(folder, "services.draft.json"));
const mapFile = () => Bun.file(join(folder, "services.json"));

const blank = { traceId: "", level: "", message: "" };
const entry = (account: Account, topicId: string, fields = blank) => ({
  account,
  topicId,
  sharesTraceId: false,
  fields,
});

test("the draft lists every searchable topic of each saved account", async () => {
  tencentHas({
    dt: [
      topic("order-service", "t-order"),
      { TopicName: "no-index", TopicId: "t-none", Index: false },
    ],
    api: [topic("gateway", "t-gateway")],
  });
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(0);
  expect(output).toContain(join(folder, "services.draft.json"));
  expect(await draftFile().json()).toEqual({
    "order-service": entry("dt", "t-order"),
    gateway: entry("api", "t-gateway"),
  });
  expect(await mapFile().exists()).toBe(false);
});

test("its calls to Tencent are recorded", async () => {
  tencentHas({ dt: [topic("order-service", "t-order")], api: [] });
  await draft();
  const [file = ""] = readdirSync(join(folder, "records"));
  const records = await Bun.file(join(folder, "records", file)).text();
  expect(records).toContain('"action":"cls.DescribeTopics"');
  expect(records).toContain('"action":"cls.SearchLog"');
});

test("an account without a saved key is named and not called", async () => {
  await Bun.write(join(folder, "keys.json"), JSON.stringify({ dt: KEYS.dt }));
  tencentHas({ dt: [topic("order-service", "t-order")], api: [] });
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(0);
  expect(output).toContain("No key is saved for api");
  expect(received.map(accountOf)).not.toContain("api");
});

test("without any saved key the command says to save one", async () => {
  rmSync(join(folder, "keys.json"));
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(1);
  expect(output).toContain("save-key");
  expect(received).toEqual([]);
  expect(await draftFile().exists()).toBe(false);
});

test("more topics than fit on one page are all listed", async () => {
  const many = Array.from({ length: 250 }, (_, i) =>
    topic(`service-${i}`, `t-${i}`),
  );
  tencentHas({ dt: many, api: [] });
  expect((await draft()).exitCode).toBe(0);
  const map = await draftFile().json();
  expect(Object.keys(map)).toHaveLength(250);
  expect(map["service-249"]).toEqual(entry("dt", "t-249"));
});

test("field names are guessed from a sample row, and left empty when unclear", async () => {
  tencentHas(
    {
      dt: [
        topic("clear", "t-clear"),
        topic("unclear", "t-unclear"),
        topic("quiet", "t-quiet"),
        topic("plain", "t-plain"),
      ],
      api: [],
    },
    {
      "t-clear": { trace_id: "a", LogLevel: "INFO", msg: "hi", other: 1 },
      // Two candidates for one field, and none for another.
      "t-unclear": { level: "INFO", severity: "1", "message.id": "m" },
      "t-plain": "not JSON 081234567890",
    },
  );
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(0);
  expect(output).not.toContain("081234567890");
  const map = await draftFile().json();
  expect(map.clear.fields).toEqual({
    traceId: "trace_id",
    level: "LogLevel",
    message: "msg",
  });
  expect(map.unclear.fields).toEqual(blank);
  expect(map.quiet.fields).toEqual(blank);
  expect(map.plain.fields).toEqual(blank);
});

test("the draft works as the service map once corrected", async () => {
  tencentHas(
    { dt: [topic("order-service", "t-order")], api: [] },
    { "t-order": { traceId: "abc", level: "ERROR", message: "boom" } },
  );
  await draft();
  const map = await draftFile().json();
  map["order-service"].sharesTraceId = true;
  await Bun.write(mapFile(), JSON.stringify(map));

  const { text, isError } = await execute(
    `return await cls({ service: "order-service" })`,
  );
  expect(isError).toBe(false);
  expect(text).toContain("boom");
  expect(text).not.toContain("Warning");
});

test("an existing service map stays as it is", async () => {
  await Bun.write(mapFile(), "my corrections");
  tencentHas({ dt: [topic("order-service", "t-order")], api: [] });
  const { exitCode } = await draft();
  expect(exitCode).toBe(0);
  expect(await mapFile().text()).toBe("my corrections");
  expect(await draftFile().exists()).toBe(true);
});

test("an existing draft, which may hold corrections, is not overwritten", async () => {
  await Bun.write(draftFile(), "half corrected");
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(1);
  expect(output).toContain("services.draft.json");
  expect(await draftFile().text()).toBe("half corrected");
  expect(received).toEqual([]);
});

test("topics with the same name are all kept", async () => {
  tencentHas({
    dt: [topic("audit", "t-1"), topic("audit", "t-2")],
    api: [topic("audit", "t-3")],
  });
  expect((await draft()).exitCode).toBe(0);
  expect(await draftFile().json()).toEqual({
    "audit (dt)": entry("dt", "t-1"),
    "audit (dt) 2": entry("dt", "t-2"),
    "audit (api)": entry("api", "t-3"),
  });
});

test("the command prints no log content", async () => {
  tencentHas(
    { dt: [topic("order-service", "t-order")], api: [] },
    { "t-order": { message: "customer 081234567890 secret-word" } },
  );
  const { output } = await draft();
  expect(output).not.toContain("081234567890");
  expect(output).not.toContain("secret-word");
  expect(await draftFile().text()).not.toContain("secret-word");
});

test.each(["dt", "api"] as const)(
  "%s failing doesn't stop the other account",
  async (broken) => {
    const other = broken === "dt" ? "api" : "dt";
    tencentHas({
      dt: [topic("dt-service", "t-dt")],
      api: [topic("api-service", "t-api")],
    });
    const topics = { dt: "t-dt", api: "t-api" };
    answerWith((request) => {
      if (accountOf(request) === broken) {
        return failure("AuthFailure.TokenFailure");
      }
      return action(request) === "DescribeTopics"
        ? {
            Topics: [topic(`${other}-service`, topics[other])],
            TotalCount: 1,
            RequestId: "r1",
          }
        : { Results: [], RequestId: "r1" };
    });
    const { output, exitCode } = await draft();
    expect(exitCode).toBe(1);
    expect(output).toContain(`The key for ${broken} is invalid`);
    expect(await draftFile().json()).toEqual({
      [`${other}-service`]: entry(other, topics[other]),
    });
  },
);

test("when nothing can be listed, no draft is written", async () => {
  answerWith(() => failure("AuthFailure.TokenFailure"));
  expect((await draft()).exitCode).toBe(1);
  expect(await draftFile().exists()).toBe(false);
});

test("a topic whose sample can't be read is still listed", async () => {
  answerWith((request) =>
    action(request) === "DescribeTopics" && accountOf(request) === "dt"
      ? { Topics: [topic("locked", "t-1")], TotalCount: 1, RequestId: "r1" }
      : action(request) === "DescribeTopics"
        ? { Topics: [], TotalCount: 0, RequestId: "r1" }
        : failure("FailedOperation"),
  );
  const { output, exitCode } = await draft();
  expect(exitCode).toBe(0);
  expect(output).toContain("Couldn't read a sample row from 1 topic");
  expect((await draftFile().json()).locked).toEqual(entry("dt", "t-1"));
});
