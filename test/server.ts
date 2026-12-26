// The real server, with a temporary folder and the fake API in place of Tencent.
import { serve } from "../src/server.ts";
import { FAKE_TCCLI } from "./fake-tccli.ts";

if (process.env.FROM_DOTENV) throw new Error("The server loaded a .env file");

const [folder, fakeApi, timeLimitMs] = process.argv.slice(2);
if (!folder || !fakeApi) throw new Error("Usage: server.ts <folder> <fakeApi>");
await serve({
  folder,
  fakeApi,
  fakeTccli: FAKE_TCCLI,
  timeLimitMs: timeLimitMs ? Number(timeLimitMs) : undefined,
});
