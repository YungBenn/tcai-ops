import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { ACCOUNTS, ACTIONS, callTencent, type Options } from "./guard.ts";
import { runScript } from "./sandbox.ts";

const DESCRIPTION = `Run a JavaScript script that reads from Tencent Cloud, and get back only what it returns.

The script is the body of an async function: use await, and return the answer as a JSON value. Filter and match inside the script so that the answer stays small.

Available to the script:
  await tencent({ action, params, account })
    Calls one read-only Tencent API action and resolves to its response. Throws if the call is refused or fails.
    action: ${ACTIONS.join(", ")}
    params: the parameters of that action, as in Tencent's API documentation
    account: ${ACCOUNTS.join(" or ")} (required)
Use Promise.all to run several calls in parallel.
Nothing else is available: no files, network, environment variables, imports or timers.
A script is stopped after 60 seconds, including waiting, or at 256 MB of memory.

Example:
  const to = Date.now();
  const found = await tencent({
    action: "cls.SearchLog",
    account: "dt",
    params: { TopicId: "...", From: to - 30 * 60 * 1000, To: to, QueryString: "level:ERROR", QuerySyntax: 1 },
  });
  return found.Results.map((row) => row.LogJson);`;

export async function serve(options: Options) {
  const server = new McpServer({ name: "tcai-ops", version: "0.1.0" });
  server.registerTool(
    "execute",
    {
      description: DESCRIPTION,
      inputSchema: z.object({
        script: z.string().describe("Body of an async JavaScript function"),
      }),
    },
    async ({ script }) => {
      const { text, isError } = await runScript(
        script,
        (call) => callTencent(call, options),
        options.timeLimitMs,
      );
      return { content: [{ type: "text", text }], isError };
    },
  );
  await server.connect(new StdioServerTransport());
}
