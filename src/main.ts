// Start with Bun's own .env and bunfig.toml loading turned off, because Claude
// Code may start this from any folder and a bunfig.toml can run code:
//   bun --no-env-file --config=<repo>/empty.toml <repo>/src/main.ts
import { homedir } from "node:os";
import { join } from "node:path";
import { serve } from "./server.ts";

await serve({ folder: join(homedir(), ".config", "tcai-ops") });
