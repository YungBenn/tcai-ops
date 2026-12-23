// The compiled executable, for a laptop where Bun itself can't be installed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ROOT } from "./helpers.ts";

let home: string;
let exe: string;
let env: Record<string, string>;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "tcai-ops-exe "));
  exe = join(home, `tcai-ops${process.platform === "win32" ? ".exe" : ""}`);
  // The private folder is in the home directory, so this one is made up.
  env = { ...(process.env as typeof env), HOME: home, USERPROFILE: home };
  const build = Bun.spawnSync(
    [process.execPath, "run", "build-exe", "--outfile", exe],
    { cwd: ROOT },
  );
  if (!build.success) throw new Error(build.stderr.toString());
  // Both would be loaded by Bun, and must not be.
  writeFileSync(join(home, ".env"), "FROM_DOTENV=1\n");
  writeFileSync(join(home, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(home, "preload.ts"), 'console.error("PRELOADED");\n');
}, 60_000);

afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  const child = Bun.spawnSync([exe, ...args], {
    cwd: home,
    env,
    stdin: "ignore",
  });
  const output = child.stdout.toString() + child.stderr.toString();
  expect(output).not.toContain("PRELOADED");
  return { output, exitCode: child.exitCode };
}

/** The command to copy, as the executable's own messages must show it. */
const hint = () => `${process.platform === "win32" ? "& " : ""}"`;

test("without arguments it is the MCP server", async () => {
  const transport = new StdioClientTransport({
    command: exe,
    cwd: home,
    env,
    stderr: "pipe",
  });
  let errors = "";
  transport.stderr?.on("data", (data) => {
    errors += data;
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({
      name: "execute",
      arguments: {
        script: `return tencent({ action: "cls.DescribeTopics", account: "dt" })`,
      },
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain("No key is saved for dt");
    expect(text).toContain("tcai-ops");
    expect(text).toContain("save-key dt");
    expect(text).not.toContain("bun run");
    expect(errors).not.toContain("PRELOADED");
  } finally {
    await client.close();
  }
});

test("save-key runs, and refuses without a terminal", () => {
  const { output, exitCode } = run("save-key", "dt");
  expect(output).toContain("interactive terminal");
  expect(exitCode).toBe(1);
});

test("its messages say how to run it, not how to run Bun", () => {
  for (const args of [["save-key"], ["draft-map"]]) {
    const { output, exitCode } = run(...args);
    expect(output).toContain(hint());
    expect(output).toContain("save-key <dt|api>");
    expect(output).not.toContain("bun run");
    expect(exitCode).toBe(1);
  }
});

test("an unknown command is refused, not served", () => {
  const { output, exitCode } = run("sav-key", "dt");
  expect(output).toContain("Unknown command");
  expect(exitCode).toBe(1);
});
