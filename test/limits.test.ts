import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { answerWith, execute, folder, received, useServer } from "./helpers.ts";

const CALL = `tencent({ action: "cls.DescribeTopics", account: "dt", params: {} })`;

async function expectNextCallToWork() {
  expect(await execute(`await ${CALL}; return 2`)).toEqual({
    text: "2",
    isError: false,
  });
}

describe("time limit", () => {
  const LIMIT = 500;
  useServer(String(LIMIT));

  test.each([
    ["loops forever", "for (;;) {}"],
    ["catches being stopped", "for (;;) { try { for (;;) {} } catch {} }"],
    ["loops forever over await", "for (;;) await null"],
    [
      "queues new work forever",
      "const again = () => Promise.resolve().then(again, again); await again()",
    ],
    ["loops forever after a call", `await ${CALL}; for (;;) {}`],
    ["waits forever", "await new Promise(() => {})"],
  ])("a script that %s is stopped", async (_, script) => {
    const started = performance.now();
    const { text, isError } = await execute(script);
    expect(performance.now() - started).toBeGreaterThanOrEqual(LIMIT);
    expect(isError).toBe(true);
    expect(text).toContain("stopped after 0.5 seconds");
    await expectNextCallToWork();
  });

  test("a script waiting on cls is stopped", async () => {
    const fields = { traceId: "", level: "", message: "" };
    const orders = {
      account: "dt",
      topicId: "t1",
      sharesTraceId: true,
      fields,
    };
    await Bun.write(join(folder, "services.json"), JSON.stringify({ orders }));
    answerWith(() => (received.length === 1 ? new Promise(() => {}) : {}));
    const { text, isError } = await execute(
      `return cls({ service: "orders" })`,
    );
    expect(isError).toBe(true);
    // No warning on top about the call that was left behind.
    expect(text).toStartWith("The script was stopped after 0.5 seconds");
    expect(received).toHaveLength(1);
    await expectNextCallToWork();
  });

  test("calls left behind by a stopped script don't hold up the next one", async () => {
    answerWith(() => (received.length <= 10 ? new Promise(() => {}) : {}));
    const { text } = await execute(
      `return Promise.all(Array.from({ length: 15 }, () => ${CALL}))`,
    );
    expect(text).toStartWith("The script was stopped after 0.5 seconds");
    await expectNextCallToWork();
    // The 5 calls still waiting for their turn were never sent.
    expect(received).toHaveLength(11);
  });

  test("warnings from before the stop are still shown", async () => {
    answerWith(() => ({ Error: { Code: "InternalError", Message: "down" } }));
    const { text, isError } = await execute(
      `await ${CALL}; await new Promise(() => {})`,
    );
    expect(isError).toBe(true);
    expect(text).toStartWith("Warning: The result is incomplete");
    expect(text).toContain("\nThe script was stopped after 0.5 seconds");
  });

  test("a script waiting on a call is stopped, and its late answer is harmless", async () => {
    const late = Promise.withResolvers<unknown>();
    answerWith(() => (received.length === 1 ? late.promise : {}));
    const { text, isError } = await execute(`await ${CALL}; return 1`);
    expect(isError).toBe(true);
    expect(text).toContain("stopped after 0.5 seconds");
    late.resolve({ Topics: [] });
    await expectNextCallToWork();
    await Bun.sleep(100); // Time for the late answer to do damage.
    await expectNextCallToWork();
  });
});

describe("memory limit", () => {
  useServer();

  test.each([
    ["fills memory", "const a = []; for (;;) a.push({})"],
    [
      "fills memory after a call",
      `await ${CALL}; const a = []; for (;;) a.push({})`,
    ],
    [
      "fills memory with text",
      'const a = []; for (;;) a.push("row " + a.length)',
    ],
    [
      "catches running out of memory",
      "const a = []; for (;;) { try { for (;;) a.push({}) } catch {} }",
    ],
    [
      "keeps more than the limit in small objects",
      "return Array.from({ length: 6_000_000 }, () => ({})).length",
    ],
    ["returns more than fits", 'return "x".repeat(200 * 1024 * 1024)'],
    ["asks for too much at once", "return new ArrayBuffer(257 * 1024 * 1024)"],
  ])("a script that %s is stopped", async (_, script) => {
    const { text, isError } = await execute(script);
    expect(isError).toBe(true);
    expect(text).toContain("more than 256 MB of memory");
    await expectNextCallToWork();
  });

  test("a script can use memory up to near the limit", async () => {
    expect(
      await execute("return new ArrayBuffer(240 * 1024 * 1024).byteLength"),
    ).toEqual({ text: String(240 * 1024 * 1024), isError: false });
  });

  test.each([
    ["rows", () => Array(3_000_000).fill({ a: {} })],
    ["text", () => "x".repeat(300 * 1024 * 1024)],
  ])(
    "an answer with too many %s stops the script",
    async (_, topics) => {
      answerWith(() => (received.length === 1 ? { Topics: topics() } : {}));
      const { text, isError } = await execute(`await ${CALL}; return 1`);
      expect(isError).toBe(true);
      expect(text).toContain("more than 256 MB of memory");
      await expectNextCallToWork();
    },
    20_000,
  );

  test("endless recursion is reported", async () => {
    const { text, isError } = await execute(
      `await ${CALL}; const again = () => again(); again()`,
    );
    expect(isError).toBe(true);
    expect(text).toContain("stack overflow");
    await expectNextCallToWork();
  });
});
