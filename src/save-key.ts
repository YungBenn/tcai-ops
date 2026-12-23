import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { z } from "zod";
import {
  ACCOUNTS,
  type Account,
  commandLine,
  type Key,
  type Keys,
  keyProblem,
  type Options,
  PRIVATE_FOLDER,
  readKeys,
  SAVE_KEY,
  tencentClient,
} from "./guard.ts";
import { RecordFailed, recorded } from "./records.ts";

// What `env | grep TENCENTCLOUD` prints in CloudShell. It has the token twice.
const VARIABLES = [
  { field: "secretId", label: "TENCENTCLOUD_SECRET_ID", name: /^SECRET_ID$/ },
  {
    field: "secretKey",
    label: "TENCENTCLOUD_SECRET_KEY",
    name: /^SECRET_KEY$/,
  },
  {
    field: "token",
    label: "TENCENTCLOUD_TOKEN",
    name: /^(?:SECURITY_|SESSION_)?TOKEN$/,
  },
] as const;
const PASTE_ENDS_MS = 300; // A paste arrives without pauses this long.

const Identity = z.object({ OwnerUin: z.string().min(1) });

export async function saveKey(args: string[], options: Options) {
  try {
    const account = ACCOUNTS.find((name) => name === args[0]);
    if (!account || args.length !== 1) {
      throw new Error(
        `Usage: ${commandLine(SAVE_KEY)}\nThe key itself is asked for at a hidden prompt. Never pass it as an argument.`,
      );
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error(
        "Saving a key needs an interactive terminal. Run this command yourself, in your own terminal.",
      );
    }
    await promptAndSave(account, options);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

async function promptAndSave(account: Account, options: Options) {
  // Readline keeps the terminal in raw mode, so nothing typed or pasted is
  // echoed and a long token isn't cut off. Its own echo goes nowhere.
  const readline = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0,
  });
  const cancel = () => {
    console.error("\nCancelled. Nothing was saved.");
    process.exit(1);
  };
  readline.once("close", cancel); // Ctrl+C, Ctrl+D or a closed terminal
  const lines = readline[Symbol.asyncIterator]();
  // Shared, because the paste ends while the next line is already awaited.
  let next = lines.next();
  const ask = async (prompt: string) => {
    process.stdout.write(prompt);
    let line = "";
    while (!line) {
      const read = await next;
      if (read.done) return cancel();
      next = lines.next();
      line = read.value.trim();
    }
    process.stdout.write("\n");
    return line;
  };
  /** Reads the pasted variables, in any order and with other text around them. */
  const readPaste = async () => {
    const found = new Map<string, string>();
    let current = "";
    let hint = "";
    while (true) {
      const line = await Promise.race([next, Bun.sleep(PASTE_ENDS_MS)]);
      if (line) {
        if (line.done) return cancel();
        next = lines.next();
        const text = line.value.trim();
        const [, name, value = ""] =
          /^(?:export )?TENCENTCLOUD_(\w+)=(.*)$/.exec(text) ?? [];
        if (name) {
          current = name;
          found.set(name, value);
        } else if (current && /^[\w+/.~*-]+={0,2}$/.test(text)) {
          // A long value can be copied as several lines.
          found.set(current, found.get(current) + text);
        } else if (text) current = "";
        continue;
      }
      const missing = VARIABLES.filter(
        ({ name }) =>
          ![...found].some(([key, value]) => name.test(key) && value),
      ).map(({ label }) => label);
      let now = "";
      // The last line is only complete after Enter.
      if (readline.line) now = "Press Enter to finish.";
      else if (!missing.length) return found;
      else if (found.size) now = `Still missing: ${missing.join(", ")}`;
      if (now && now !== hint) console.log(now);
      hint = now;
    }
  };
  const askKey = async () => {
    const found = await readPaste();
    const values = VARIABLES.map(({ field, label, name }) => {
      const [value = "", ...others] = [...found]
        .filter(([key, value]) => name.test(key) && value)
        .map(([, value]) => value);
      // Also keeps the value out of errors about invalid HTTP headers.
      if (!/^[\x21-\x7e]+$/.test(value)) {
        throw new Error(
          `${label} has spaces or characters that a key never has. Nothing was saved.`,
        );
      }
      if (others.some((other) => other !== value)) {
        throw new Error(
          "The two copies of the token differ, so part of it wasn't copied. Copy the whole output again. Nothing was saved.",
        );
      }
      return [field, value];
    });
    return Object.fromEntries(values) as Key;
  };

  try {
    console.log(
      `Saving the CloudShell key for ${account}. In CloudShell run: env | grep TENCENTCLOUD
Paste its whole output here, then press Enter. It stays hidden.`,
    );
    const key = await askKey();
    const accountId = await fetchAccountId(account, key, options);
    const saved = await readKeys(options.folder);
    refuseWrongAccount(saved, account, accountId);
    if (!saved[account]?.accountId) {
      const answer = await ask(
        `This key belongs to account ID ${accountId}. Type yes to save it as ${account} (hidden too): `,
      );
      if (answer.toLowerCase() !== "yes") {
        throw new Error("Not confirmed. Nothing was saved.");
      }
    }
    // Read again, because the other key may have been saved in the meantime.
    const latest = await readKeys(options.folder);
    refuseWrongAccount(latest, account, accountId);
    readline.off("close", cancel);
    await writeKeys(options.folder, {
      ...latest,
      [account]: { ...key, accountId },
    });
    console.log(`Saved the key for ${account}, account ID ${accountId}.`);
  } finally {
    readline.off("close", cancel);
    readline.close();
  }
}

async function fetchAccountId(
  account: Account,
  key: Key,
  { folder, fakeApi }: Options,
) {
  try {
    // Not sts.GetCallerIdentity, which refuses the type of key CloudShell gives.
    const client = tencentClient("cam", "2019-01-16", key, fakeApi);
    const sent = { account, action: "cam.GetUserAppId", params: {} };
    const identity = await recorded(folder, sent, () =>
      client.request("GetUserAppId", {}),
    );
    return Identity.parse(identity).OwnerUin;
  } catch (error) {
    if (error instanceof RecordFailed) {
      throw new Error(`${error.message}. Nothing was saved.`);
    }
    // Only the code is shown, because Tencent's message may repeat the key.
    const { code, message } = error as { code?: string; message: string };
    const problem = keyProblem(
      code,
      account,
      "Copy a fresh key from CloudShell.",
    );
    if (problem) throw new Error(`${problem} Nothing was saved.`);
    throw new Error(
      `Tencent couldn't check this key: ${code || message}. Nothing was saved.`,
    );
  }
}

function refuseWrongAccount(keys: Keys, account: Account, accountId: string) {
  const expected = keys[account]?.accountId;
  if (expected && expected !== accountId) {
    throw new Error(
      `This key belongs to account ID ${accountId}, but ${account} is account ID ${expected}. Nothing was saved.`,
    );
  }
  const other = ACCOUNTS.find(
    (name) => name !== account && keys[name]?.accountId === accountId,
  );
  if (other) {
    throw new Error(
      `Account ID ${accountId} is already saved as ${other}, so it can't be saved as ${account}. Nothing was saved.`,
    );
  }
}

// Written to a new file and then renamed, so a crash can't damage saved keys
// and the file is never readable by others, not even briefly.
async function writeKeys(folder: string, keys: Keys) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = join(folder, `keys.${process.pid}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(keys, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, join(folder, "keys.json"));
  } catch (error) {
    await rm(temporary, { force: true });
    throw new Error(
      `Couldn't write the key file: ${(error as Error).message}. Nothing was saved.`,
    );
  }
}

// In the executable, import.meta.main is true in every file.
if (import.meta.main && !Bun.isStandaloneExecutable) {
  await saveKey(process.argv.slice(2), { folder: PRIVATE_FOLDER });
}
