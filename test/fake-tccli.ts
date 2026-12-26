// Acts as TCCLI: keeps a key in its home folder, as the plan there says.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const FAKE_TCCLI = [process.execPath, import.meta.path];

type Plan = {
  /** The credential file after a sign-in. Without it, the sign-in fails. */
  login?: object;
  /** The credential file after a renewal. Without it, the key stays the same. */
  renewed?: object;
};

const planFile = (home: string) => join(home, "fake-plan.json");
const callsFile = (home: string) => join(home, "fake-calls.txt");
const fileOf = (home: string, profile: string) =>
  join(home, ".tccli", `${profile}.credential`);

export const credentialFile = (home: string, account: string) =>
  fileOf(home, `tcai-ops-${account}`);

export function planTccli(home: string, plan: Plan) {
  mkdirSync(home, { recursive: true });
  writeFileSync(planFile(home), JSON.stringify(plan));
}

/** The arguments of each run. */
export const tccliCalls = (home: string): string[][] =>
  existsSync(callsFile(home))
    ? readFileSync(callsFile(home), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

if (import.meta.main) {
  const home = homedir();
  const args = process.argv.slice(2);
  appendFileSync(callsFile(home), `${JSON.stringify(args)}\n`);
  const plan: Plan = JSON.parse(readFileSync(planFile(home), "utf8"));
  const written = args[1] === "login" ? plan.login : plan.renewed;
  if (written && args[1] !== "configure") {
    const profile = args[args.indexOf("--profile") + 1] ?? "default";
    writeFileSync(fileOf(home, profile), JSON.stringify(written));
  }
  // The real one exits with 0 after some sign-ins that failed.
  if (!written && args[0] === "cam") process.exitCode = 255;
}
