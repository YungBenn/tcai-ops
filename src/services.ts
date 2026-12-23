import { join } from "node:path";
import { z } from "zod";
import { ACCOUNTS, check } from "./guard.ts";

const Service = z.strictObject({
  account: z.enum(ACCOUNTS),
  topicId: z.string().min(1),
  sharesTraceId: z.boolean(),
  // A field name is empty when it isn't known.
  fields: z.strictObject({
    traceId: z.string(),
    level: z.string(),
    message: z.string(),
  }),
  /** Extra fields to mask, such as "customerName" or "customer.name". */
  mask: z.array(z.string().trim().min(1)).optional(),
});
export type Service = z.infer<typeof Service>;
const ServiceMap = z.record(z.string(), Service);

export const serviceMapPath = (folder: string) => join(folder, "services.json");

/** Read on every call, so edits apply without a restart. */
export async function readServices(folder: string) {
  const path = serviceMapPath(folder);
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  let json: unknown;
  try {
    json = await file.json();
  } catch (error) {
    throw new Error(
      `The service map ${path} is not valid JSON: ${(error as Error).message}`,
    );
  }
  return check(ServiceMap, json, `Fix the service map ${path}`);
}
