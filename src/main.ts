// Start with Bun's own .env and bunfig.toml loading turned off, because Claude
// Code may start this from any folder and a bunfig.toml can run code:
//   bun --no-env-file --config=<repo>/empty.toml <repo>/src/main.ts
import { PRIVATE_FOLDER } from "./guard.ts";
import { serve } from "./server.ts";

await serve({ folder: PRIVATE_FOLDER });
