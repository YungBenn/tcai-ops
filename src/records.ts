// A local record of every call to Tencent, to show what was read and when.
// It never holds returned data.
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export const WIB = 7 * 60 * 60 * 1000;

/** A time as "YYYY-MM-DDTHH:MM:SS.sss" at the given distance from UTC. */
export const clock = (time: number, offset: number) =>
  new Date(time + offset).toISOString().slice(0, -1);

const KEPT_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const FILE = /^\d{4}-\d\d-\d\d\.jsonl$/;

const recordsFolder = (folder: string) => join(folder, "records");
const day = (time: number) => clock(time, WIB).slice(0, 10);

// One file for each day, so that old records are deleted a file at a time and
// sessions that run at once only ever append.
export async function deleteOldRecords(folder: string) {
  const path = recordsFolder(folder);
  const oldest = `${day(Date.now() - KEPT_DAYS * DAY)}.jsonl`;
  const files = await readdir(path).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await Promise.all(
    files
      .filter((file) => FILE.test(file) && file < oldest)
      .map((file) => rm(join(path, file), { force: true })),
  );
}

/** The call may have worked, but what it returned must not be used. */
export class RecordFailed extends Error {}

async function write(folder: string, time: number, record: object) {
  const path = recordsFolder(folder);
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await appendFile(
      join(path, `${day(time)}.jsonl`),
      `${JSON.stringify(record)}\n`,
      { mode: 0o600 },
    );
    await deleteOldRecords(folder);
  } catch (error) {
    throw new RecordFailed(
      `Couldn't write the call record in ${path}: ${(error as Error).message}`,
    );
  }
}

type Sent = {
  account: string;
  action: string;
  /** Masked, because it is written to disk. */
  params: unknown;
  signal?: AbortSignal;
};

/** Sends one request to Tencent and records it, whether or not it works. */
export async function recorded<T>(
  folder: string,
  { signal, ...call }: Sent,
  send: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  let status = "ok";
  let requestId: string | undefined;
  try {
    const response = await send();
    requestId = (response as { RequestId?: string }).RequestId;
    return response;
  } catch (error) {
    // Never the message, which can repeat the query or returned data.
    const failed = error as {
      code?: string;
      httpCode?: number;
      requestId?: string;
    };
    status =
      failed.code ||
      (failed.httpCode && `HTTP ${failed.httpCode}`) ||
      (signal?.aborted ? "cancelled" : "no answer");
    requestId = failed.requestId || undefined;
    throw error;
  } finally {
    await write(folder, start, {
      time: `${clock(start, WIB)}+07:00`,
      ...call,
      requestId,
      status,
      durationMs: Date.now() - start,
    });
  }
}
