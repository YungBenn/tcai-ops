// The real save-key command, with a temporary folder and the fake API.
import { saveKey } from "../src/save-key.ts";
import { FAKE_TCCLI } from "./fake-tccli.ts";

const [folder, fakeApi, ...args] = process.argv.slice(2);
if (!folder || !fakeApi) throw new Error("Usage: save-key.ts <folder> <api>");
await saveKey(args, { folder, fakeApi, fakeTccli: FAKE_TCCLI });
