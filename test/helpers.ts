// Starts the real server and a fake Tencent API for each test.
import { afterEach, beforeEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const ROOT = resolve(import.meta.dir, "..");
export const KEYS = {
  dt: { secretId: "dt-id", secretKey: "dt-secret", token: "dt-token" },
  api: { secretId: "api-id", secretKey: "api-secret", token: "api-token" },
  ess: { secretId: "ess-id", secretKey: "ess-secret", token: "ess-token" },
};

export type Received = { url: string; headers: Headers; body: string };

export let folder: string;
export let received: Received[];
let answer: (request: Received) => unknown;
let api: ReturnType<typeof Bun.serve>;
let client: Client;

export { api, client };

export function answerWith(next: typeof answer) {
  answer = next;
}

// The same flags as in src/main.ts.
export const bunArgs = (script: string) => [
  "--no-env-file",
  `--config=${join(ROOT, "empty.toml")}`,
  join(ROOT, script),
];

export async function connect(script: string, args: string[], options = {}) {
  const connected = new Client({ name: "test", version: "1.0.0" });
  await connected.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...bunArgs(script), ...args],
      ...options,
    }),
  );
  return connected;
}

export async function execute(script: string, on = client) {
  const result = await on.callTool({
    name: "execute",
    arguments: { script },
  });
  const [block] = result.content;
  if (block?.type !== "text") throw new Error("Expected one text block");
  return { text: block.text, isError: result.isError ?? false };
}

/** The value that a script returns, and the warnings above it. */
export async function run(script: string) {
  // Returned as a string, rows stay JSON instead of becoming a table.
  const { text, isError } = await execute(
    `return JSON.stringify(await (async () => {${script}})())`,
  );
  expect({ isError, text }).toMatchObject({ isError: false });
  const lines = text.split("\n");
  return {
    value: JSON.parse(JSON.parse(lines.pop() ?? "")),
    warnings: lines.join("\n"),
  };
}

/** One entry of the service map. */
export const service = (account: string, topicId: string, more = {}) => ({
  account,
  topicId,
  sharesTraceId: true,
  fields: { traceId: "trace_id", level: "level", message: "msg" },
  ...more,
});
export const saveMap = (map: unknown) =>
  Bun.write(
    join(folder, "services.json"),
    typeof map === "string" ? map : JSON.stringify(map),
  );

// Bun loads this module once for all test files, so each file calls this.
export function useServer(...serverArgs: string[]) {
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "tcai-ops-"));
    await Bun.write(join(folder, "keys.json"), JSON.stringify(KEYS));
    received = [];
    answer = () => ({ Results: [], RequestId: "r1" });
    api = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const call = {
          url: request.url,
          headers: request.headers,
          body: await request.text(),
        };
        received.push(call);
        const answered = await answer(call);
        return answered instanceof Response
          ? answered
          : Response.json({ Response: answered });
      },
    });
    client = await connect("test/server.ts", [
      folder,
      api.url.href,
      ...serverArgs,
    ]);
  });

  afterEach(async () => {
    await client.close();
    await api.stop(true);
    rmSync(folder, { recursive: true, force: true });
  });
}
