// The entry of the compiled executable, and of the save-key and
// draft-map scripts in package.json:
//   tcai-ops.exe [save-key <account> [--tccli | --sso <login URL>] | draft-map]
// Without a command it is the MCP server. `bun run build-exe` turns off the
// .env and bunfig.toml loading that src/main.ts is started without.
import { draftMap } from "./draft-map.ts";
import { PRIVATE_FOLDER, SAVE_KEY } from "./guard.ts";
import { saveKey } from "./save-key.ts";
import { serve } from "./server.ts";

const options = { folder: PRIVATE_FOLDER };
const [command, ...args] = process.argv.slice(2);

if (command === undefined) await serve(options);
else if (command === "save-key") await saveKey(args, options);
else if (command === "draft-map") await draftMap(options);
else {
  console.error(`Unknown command. Use ${SAVE_KEY} or draft-map.`);
  process.exitCode = 1;
}
