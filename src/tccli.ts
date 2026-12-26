// Signs in with TCCLI, Tencent's own command line tool, and reads the key that
// it keeps. TCCLI renews that key itself, but only while it runs a command.
import { rmSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Account, Key, Options } from "./guard.ts";
import { RecordFailed, recorded } from "./records.ts";

export type SignIn = "browser" | "sso";

// TCCLI renews a key only when it has 5 minutes or less left.
const RENEW_WITHIN = 5 * 60;
const RENEW_TIMEOUT_MS = 20_000;

const Credential = z.object({
  secretId: z.string().min(1),
  secretKey: z.string().min(1),
  token: z.string().min(1),
  /** In seconds since 1970. */
  expiresAt: z.number(),
});
type Credential = z.infer<typeof Credential>;

const profileOf = (account: Account) => `tcai-ops-${account}`;
/** A new sign-in stays apart until its account ID is checked. */
const newProfileOf = (account: Account) => `${profileOf(account)}-new`;
const credentialFile = (folder: string, profile: string) =>
  join(folder, ".tccli", `${profile}.credential`);

function findTccli({ fakeTccli }: Options) {
  const program = Bun.which("tccli");
  const command = fakeTccli ?? (program && [program]);
  if (command) return command;
  throw new Error(
    "TCCLI was not found. Install it as docs/setup-windows.md says",
  );
}

/** Runs TCCLI with the private folder as its home, where it keeps the sign-in. */
function runTccli(
  command: string[],
  folder: string,
  stdio: "inherit" | "ignore",
  timeout?: number,
) {
  return Bun.spawn(command, {
    cwd: folder,
    // Kept out of ~/.tccli, so a tccli command that Claude runs has no sign-in.
    env: { ...process.env, HOME: folder, USERPROFILE: folder },
    stdin: stdio,
    stdout: stdio,
    stderr: stdio,
    timeout,
    windowsHide: true,
  }).exited;
}

async function readCredential(folder: string, profile: string) {
  try {
    const file = Bun.file(credentialFile(folder, profile));
    return Credential.parse(await file.json());
  } catch {
    return undefined; // Never the parser's message, which can quote the file.
  }
}

const secondsLeft = ({ expiresAt }: Credential) =>
  expiresAt - Date.now() / 1000;

/** Lets the user sign in, and returns the key without replacing the old one. */
export async function signIn(
  account: Account,
  ssoUrl: string | undefined,
  options: Options,
): Promise<Key> {
  const { folder } = options;
  const tccli = findTccli(options);
  await mkdir(join(folder, ".tccli"), { recursive: true, mode: 0o700 });
  dropNewSignIn(folder, account);
  const shared = ["--profile", newProfileOf(account), "--language", "en-US"];
  const run = (args: string[]) =>
    runTccli([...tccli, ...args, ...shared], folder, "inherit");
  if (ssoUrl) {
    await run(["sso", "configure", "--url", ssoUrl]);
    await run(["sso", "login"]);
  } else await run(["auth", "login"]);
  // TCCLI can exit with 0 after a sign-in that failed, so only the file counts.
  const credential = await readCredential(folder, newProfileOf(account));
  if (!credential) {
    throw new Error("The TCCLI sign-in didn't finish. Nothing was saved.");
  }
  return credential;
}

/** Makes the new sign-in the one that is used. */
export const keepNewSignIn = (folder: string, account: Account) =>
  rename(
    credentialFile(folder, newProfileOf(account)),
    credentialFile(folder, profileOf(account)),
  );

// Not async, because it also runs right before the process exits.
export const dropNewSignIn = (folder: string, account: Account) =>
  rmSync(credentialFile(folder, newProfileOf(account)), { force: true });

export const dropSignIn = (folder: string, account: Account) =>
  rmSync(credentialFile(folder, profileOf(account)), { force: true });

const renewals = new Map<Account, Promise<void>>();
/** The expiry time of a key that TCCLI didn't renew, so it isn't asked again. */
const notRenewed = new Map<Account, number>();

/** The current key of a sign-in, or undefined when the sign-in has ended. */
export async function signedInKey(
  account: Account,
  options: Options,
): Promise<Key | undefined> {
  const read = () => readCredential(options.folder, profileOf(account));
  let credential = await read();
  if (!credential) return undefined;
  const { expiresAt } = credential;
  const left = secondsLeft(credential);
  if (left > RENEW_WITHIN) return credential;
  if (left <= 0 || notRenewed.get(account) !== expiresAt) {
    await renew(account, options);
    credential = (await read()) ?? credential;
    if (credential.expiresAt === expiresAt) notRenewed.set(account, expiresAt);
  }
  return secondsLeft(credential) > 0 ? credential : undefined;
}

/** Calls that need the key at the same time share one renewal. */
function renew(account: Account, options: Options) {
  let renewal = renewals.get(account);
  if (!renewal) {
    renewal = runRenewal(account, options).finally(() =>
      renewals.delete(account),
    );
    renewals.set(account, renewal);
  }
  return renewal;
}

// Any command renews the key. This one only reads the account ID, which is
// thrown away. Whether it worked shows in the file.
async function runRenewal(account: Account, options: Options) {
  const command = [
    ...findTccli(options),
    ...["cam", "GetUserAppId", "--region", "ap-jakarta"],
    ...["--profile", profileOf(account)],
  ];
  const { folder } = options;
  const sent = { account, action: "cam.GetUserAppId", params: {} };
  try {
    await recorded(folder, sent, async () => {
      const exitCode = await runTccli(
        command,
        folder,
        "ignore",
        RENEW_TIMEOUT_MS,
      );
      if (exitCode !== 0) throw new Error("TCCLI failed");
      return {};
    });
  } catch (error) {
    if (error instanceof RecordFailed) throw error;
  }
}
