// The entry of the compiled executable, for a laptop without Bun:
//   tcai-ops.exe [save-key <dt|api> | draft-map]
// Without a command it is the MCP server. `bun run build-exe` turns off the
// .env and bunfig.toml loading that src/main.ts is started without.
import { homedir } from "node:os";
import { join } from "node:path";
import { draftMap } from "./draft-map.ts";
import { saveKey } from "./save-key.ts";
import { serve } from "./server.ts";

const options = { folder: join(homedir(), ".config", "tcai-ops") };
const [command, ...args] = process.argv.slice(2);

if (command === undefined) await serve(options);
else if (command === "save-key") await saveKey(args, options);
else if (command === "draft-map") await draftMap(options);
else {
  console.error("Unknown command. Use save-key <dt|api> or draft-map.");
  process.exitCode = 1;
}
