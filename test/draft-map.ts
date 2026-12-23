// The real draft-map command, with a temporary folder and the fake API.
import { draftMap } from "../src/draft-map.ts";

const [folder, fakeApi] = process.argv.slice(2);
if (!folder || !fakeApi) throw new Error("Usage: draft-map.ts <folder> <api>");
await draftMap({ folder, fakeApi });
