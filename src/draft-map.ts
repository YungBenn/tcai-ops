// Writes a draft service map from the log topics in each saved account:
//   bun run draft-map
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNTS,
  CallFailed,
  callTencent,
  commandLine,
  type Options,
  readKeys,
} from "./guard.ts";
import { type Service, serviceMapPath } from "./services.ts";

type Account = (typeof ACCOUNTS)[number];
type Topic = { TopicId: string; TopicName: string; Index?: boolean };

const PAGE = 100; // cls.DescribeTopics returns at most this many.
const SAMPLE_PERIOD = 7 * 24 * 60 * 60 * 1000;

// Compared without case, "_", "-" and ".".
const FIELD_NAMES = {
  traceId: ["traceid", "xtraceid", "xb3traceid"],
  level: ["level", "loglevel", "levelname", "severity", "lvl"],
  message: ["message", "msg", "logmessage", "content"],
};

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** A name is only given when exactly one field of the row fits. */
function guessFields(row: object): Service["fields"] {
  const guess = (candidates: string[]) => {
    const found = Object.keys(row).filter((name) =>
      candidates.includes(name.toLowerCase().replace(/[_.-]/g, "")),
    );
    return found.length === 1 ? (found[0] as string) : "";
  };
  return {
    traceId: guess(FIELD_NAMES.traceId),
    level: guess(FIELD_NAMES.level),
    message: guess(FIELD_NAMES.message),
  };
}

async function listTopics(account: Account, call: Call) {
  const topics: Topic[] = [];
  let found: { Topics?: Topic[]; TotalCount?: number };
  let Offset = 0;
  do {
    found = (await call({
      action: "cls.DescribeTopics",
      account,
      params: { Offset, Limit: PAGE },
    })) as typeof found;
    topics.push(...(found.Topics ?? []));
    Offset += PAGE;
  } while (found.Topics?.length && Offset < (found.TotalCount ?? 0));
  // Only a topic with an index can be searched.
  return topics.filter(({ Index }) => Index);
}

/** The newest row of a topic, or nothing when it isn't a JSON object. */
async function sampleRow(account: Account, TopicId: string, call: Call) {
  const to = Date.now();
  const found = (await call({
    action: "cls.SearchLog",
    account,
    params: {
      TopicId,
      From: to - SAMPLE_PERIOD,
      To: to,
      QueryString: "",
      QuerySyntax: 1, // CQL
      Limit: 1,
      UseNewAnalysis: true,
    },
  })) as { Results?: { LogJson: string }[] };
  try {
    const row = JSON.parse(found.Results?.[0]?.LogJson ?? "{}");
    return row && typeof row === "object" && !Array.isArray(row) ? row : {};
  } catch {
    // The parser's own message would quote the log, so it is dropped.
    return {};
  }
}

type Call = (call: unknown) => Promise<unknown>;

/** A topic name used more than once gets its account, then a number. */
function nameServices(found: [string, Service][]) {
  const uses = Map.groupBy(found, ([name]) => name);
  const map = new Map<string, Service>();
  for (const [topicName, service] of found) {
    const shared = (uses.get(topicName)?.length ?? 0) > 1;
    const base = shared ? `${topicName} (${service.account})` : topicName;
    let name = base;
    for (let n = 2; map.has(name); n++) name = `${base} ${n}`;
    map.set(name, service);
  }
  return Object.fromEntries(map);
}

async function writeDraft(options: Options) {
  const { folder } = options;
  const path = join(folder, "services.draft.json");
  const exists = `${path} already exists and may hold your corrections. Rename or delete it, then run this again.`;
  if (await Bun.file(path).exists()) throw new Error(exists);

  const keys = await readKeys(folder);
  if (!ACCOUNTS.some((account) => keys[account])) {
    throw new Error(
      `No key is saved. First run: ${commandLine("save-key <dt|api>")}`,
    );
  }

  // The params hold no customer data, so they are recorded as they are.
  const call: Call = (input) =>
    callTencent(
      input,
      options,
      new AbortController().signal,
      (input as { params: unknown }).params,
    );
  const unsampled: string[] = [];
  const perAccount = await Promise.all(
    ACCOUNTS.map(async (account): Promise<[string, Service][]> => {
      if (!keys[account]) {
        console.log(
          `No key is saved for ${account}, so its topics are not listed.`,
        );
        return [];
      }
      let topics: Topic[];
      try {
        topics = await listTopics(account, call);
      } catch (error) {
        if (!(error instanceof CallFailed)) throw error;
        console.error(error.message);
        process.exitCode = 1;
        return [];
      }
      console.log(`${account}: ${count(topics.length, "searchable topic")}`);
      return Promise.all(
        topics.map(
          async ({ TopicId, TopicName }): Promise<[string, Service]> => {
            let row: object = {};
            try {
              row = await sampleRow(account, TopicId, call);
            } catch (error) {
              if (!(error instanceof CallFailed)) throw error;
              unsampled.push(error.message);
            }
            const service = {
              account,
              topicId: TopicId,
              // Nothing in the topic tells, so the user has to.
              sharesTraceId: false,
              fields: guessFields(row),
            };
            return [TopicName, service];
          },
        ),
      );
    }),
  );

  const found = perAccount.flat();
  if (!found.length) throw new Error("No topics to list, so no draft written.");
  if (unsampled.length) {
    console.log(
      `Couldn't read a sample row from ${count(unsampled.length, "topic")}, so the field names are empty. First reason: ${unsampled[0]}`,
    );
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(nameServices(found), null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  console.log(`Wrote ${path}
Correct it: rename the services, remove the ones you don't need, set sharesTraceId to true where the trace ID matches the gateway's, check the field names, and add "mask" for extra fields to hide.
Then save it as ${serviceMapPath(folder)}, or copy entries into that file.`);
}

export async function draftMap(options: Options) {
  try {
    await writeDraft(options);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

// In the executable, import.meta.main is true in every file.
if (import.meta.main && !Bun.isStandaloneExecutable) {
  await draftMap({ folder: join(homedir(), ".config", "tcai-ops") });
}
