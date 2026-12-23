import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { queryCls } from "./cls.ts";
import { ACCOUNTS, ACTIONS, callTencent, type Options } from "./guard.ts";
import { runScript } from "./sandbox.ts";

const DESCRIPTION = `Run a JavaScript script that reads from Tencent Cloud, and get back only what it returns.

The script is the body of an async function: use await, and return the answer as a JSON value. Filter and match inside the script so that the answer stays small.

Available to the script:
  await cls({ service, query, since, from, to, limit, traceIds })
    Searches the logs of one of our services and resolves to rows, newest first: { account, service, time, traceId, level, message, context }. Times are WIB.
    service: a name from the service map. An unknown name is refused with the list of known ones.
    query: a CQL query, such as level:ERROR. Leave it out for every log. With SQL (query | select ...) the grouped rows are returned instead; SQL has its own LIMIT.
    since: a period up to now, such as "30m", "2h" or "7d". Or give from and/or to, such as "2026-12-23 14:00", read as WIB unless it names a time zone. Default: the last 30 minutes.
    limit: most rows to return, default 1000, at most 10000.
    traceIds: return only logs with one of these trace IDs (nulls are ignored). To match errors, get the gateway rows first, then search the service with their trace IDs.
    To read the lines around a row: tencent({ action: "cls.DescribeLogContext", account: row.account, params: row.context })
  await tencent({ action, params, account })
    Calls one read-only Tencent API action and resolves to its response. Throws if the call is refused or fails.
    action: ${ACTIONS.join(", ")}
    params: the parameters of that action, as in Tencent's API documentation
    account: ${ACCOUNTS.join(" or ")} (required)
Use Promise.all to run several calls in parallel.
Nothing else is available: no files, network, environment variables, imports or timers.

Example:
  const gateway = await cls({ service: "gateway", query: "status:>=500" });
  const errors = await cls({ service: "order-service", query: "level:ERROR", traceIds: gateway.map((row) => row.traceId) });
  return errors.map((error) => ({ error, gateway: gateway.find((row) => row.traceId === error.traceId) }));`;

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
      // Collected outside the sandbox, so a script can't hide them.
      const warnings = new Set<string>();
      const tencent = (call: unknown) => callTencent(call, options);
      const { text, isError } = await runScript(script, {
        tencent,
        cls: (call) =>
          queryCls(call, options, tencent, (warning) =>
            warnings.add(`Warning: ${warning}`),
          ),
      });
      const answer = [...warnings, text].join("\n");
      return { content: [{ type: "text", text: answer }], isError };
    },
  );
  await server.connect(new StdioServerTransport());
}
