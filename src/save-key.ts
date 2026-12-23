import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { z } from "zod";
import {
  ACCOUNTS,
  commandLine,
  type Key,
  type Keys,
  keyProblem,
  type Options,
  readKeys,
  tencentClient,
} from "./guard.ts";
import { RecordFailed, recorded } from "./records.ts";

type Account = (typeof ACCOUNTS)[number];

const Identity = z.object({ AccountId: z.string().min(1) });

export async function saveKey(args: string[], options: Options) {
  try {
    const account = ACCOUNTS.find((name) => name === args[0]);
    if (!account || args.length !== 1) {
      throw new Error(
        `Usage: ${commandLine(`save-key <${ACCOUNTS.join("|")}>`)}\nThe key itself is asked for at a hidden prompt. Never pass it as an argument.`,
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
  // Buffers lines, so all three values can also be pasted at once.
  const lines = readline[Symbol.asyncIterator]();
  const ask = async (prompt: string) => {
    process.stdout.write(prompt);
    let line = "";
    while (!line) {
      const next = await lines.next();
      if (next.done) return cancel();
      line = next.value.trim();
    }
    process.stdout.write("\n");
    return line;
  };
  const askValue = async (name: string) => {
    const value = await ask(`${name}: `);
    // Also keeps the value out of errors about invalid HTTP headers.
    if (!/^[\x21-\x7e]+$/.test(value)) {
      throw new Error(
        `The ${name} has spaces or characters that a key never has. Nothing was saved.`,
      );
    }
    return value;
  };

  try {
    console.log(
      `Paste the CloudShell key for ${account}. What you type or paste stays hidden.`,
    );
    const key = {
      secretId: await askValue("SecretId"),
      secretKey: await askValue("SecretKey"),
      token: await askValue("Session token"),
    };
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
    const client = tencentClient("sts", "2018-08-13", key, fakeApi);
    const sent = { account, action: "sts.GetCallerIdentity", params: {} };
    const identity = await recorded(folder, sent, () =>
      client.request("GetCallerIdentity", {}),
    );
    return Identity.parse(identity).AccountId;
  } catch (error) {
    if (error instanceof RecordFailed) {
      throw new Error(`${error.message}. Nothing was saved.`);
    }
    // Only the code is shown, because Tencent's message may repeat the key.
    const { code, message } = error as { code?: string; message: string };
    const problem = keyProblem(code);
    if (problem === "clock") {
      throw new Error(
        `Tencent refused the request because this computer's clock is wrong (${code}). Correct the clock and try again. Nothing was saved.`,
      );
    }
    if (problem === "key") {
      throw new Error(
        `Tencent rejected this key: it is invalid or has expired (${code}). Copy a fresh key from CloudShell. Nothing was saved.`,
      );
    }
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
  await saveKey(process.argv.slice(2), {
    folder: join(homedir(), ".config", "tcai-ops"),
  });
}
