// The maintainer's command, run against a small made-up spec.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

const field = (name: string, type: string, member: string, extra = {}) => ({
  name,
  type,
  member,
  required: false,
  disabled: false,
  ...extra,
});
const action = (name: string, document = "Returns information.") => ({
  input: `${name}Request`,
  output: `${name}Response`,
  name: "Gets information",
  document,
});
const object = (...members: unknown[]) => ({ members });

const SPEC = {
  actions: {
    DescribeThings: action("DescribeThings"),
    DescribeDetail: action("DescribeDetail"),
    DescribeQuota: action("DescribeQuota", "This API deletes old quotas."),
    ModifyThing: action("ModifyThing"),
  },
  objects: {
    DescribeThingsRequest: object(
      field("Ids", "list", "string", {
        required: true,
        document: "<p>The IDs,\nfrom [the list](https://example.com/list).</p>",
      }),
      field("Limit", "int", "int64"),
      field("Ratio", "float", "float"),
      field("Deep", "bool", "bool"),
      field("Filters", "list", "Filter"),
      field("Old", "string", "string", { disabled: true }),
    ),
    Filter: object(field("Key", "string", "string", { required: true })),
    DescribeThingsResponse: object(field("Total", "int", "int64")),
    DescribeDetailRequest: object(),
    DescribeDetailResponse: object(field("Items", "list", "Item")),
    Item: object(
      field("Cert", "object", "Cert"),
      field("Children", "list", "Item"),
    ),
    Cert: object(
      field("PublicKey", "string", "string"),
      field("CertificatePrivateKey", "string", "string"),
    ),
    DescribeQuotaRequest: object(),
    DescribeQuotaResponse: object(),
    ModifyThingRequest: object(),
    ModifyThingResponse: object(),
  },
};

let folder: string;
let allowlist: string;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "tcai-ops-11-"));
  allowlist = join(folder, "allowlist.json");
  await Bun.write(allowlist, "{}\n");
  await Bun.write(
    join(folder, "tccli/services/demo/v20200101/api.json"),
    JSON.stringify(SPEC),
  );
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

function generate(...args: string[]) {
  const run = Bun.spawnSync(
    [process.execPath, "run", "allowlist", "--out", allowlist, ...args],
    { cwd: ROOT },
  );
  return {
    ok: run.success,
    output: run.stdout.toString() + run.stderr.toString(),
  };
}

const committed = () => Bun.file(allowlist).text();
const add = (name: string) => generate(folder, `demo.${name}@2020-01-01`);

test("an added action gets its version, description and parameters from the spec", async () => {
  expect(add("DescribeThings").ok).toBe(true);
  expect(JSON.parse(await committed())).toEqual({
    "demo.DescribeThings": {
      version: "2020-01-01",
      description: "Returns information.",
      params: {
        type: "object",
        properties: {
          Ids: {
            type: "array",
            items: { type: "string" },
            description: "The IDs, from the list.",
          },
          Limit: { type: "integer" },
          Ratio: { type: "number" },
          Deep: { type: "boolean" },
          Filters: {
            type: "array",
            items: {
              type: "object",
              properties: { Key: { type: "string" } },
              required: ["Key"],
              additionalProperties: false,
            },
          },
        },
        required: ["Ids"],
        additionalProperties: false,
      },
    },
  });
});

test("regenerating reproduces the list and adds nothing", async () => {
  add("DescribeThings");
  add("DescribeDetail");
  const before = await committed();
  expect(generate(folder).ok).toBe(true);
  expect(await committed()).toBe(before);
  expect(Object.keys(JSON.parse(before))).toEqual([
    "demo.DescribeThings",
    "demo.DescribeDetail",
  ]);
});

test("a secret field at any depth of the response is flagged", () => {
  const { output } = add("DescribeDetail");
  expect(output).toContain(
    "demo.DescribeDetail: secret-looking response field Items.Cert.CertificatePrivateKey",
  );
  expect(output).not.toContain("PublicKey");
});

test("a name or description that suggests a write is flagged", () => {
  expect(add("ModifyThing").output).toContain(
    "demo.ModifyThing: the name suggests a write",
  );
  const { output } = add("DescribeQuota");
  expect(output).toContain(
    `demo.DescribeQuota: the description mentions a write ("deletes")`,
  );
  // Flags are shown for every listed action, not only the new ones.
  expect(output).toContain("demo.ModifyThing: the name suggests a write");
  expect(add("DescribeThings").output).not.toContain("demo.DescribeThings:");
});

test.each([
  "demo.DescribeNothing@2020-01-01",
  "demo.constructor@2020-01-01",
  "demo.DescribeThings@2021-01-01",
  "nope.DescribeThings@2020-01-01",
  "demo.DescribeThings",
])("%s is an error and leaves the list unchanged", async (addition) => {
  add("DescribeDetail");
  const before = await committed();
  const { ok, output } = generate(
    folder,
    "demo.DescribeThings@2020-01-01",
    addition,
  );
  expect(ok).toBe(false);
  expect(output).toContain(addition);
  expect(await committed()).toBe(before);
});

test("a listed action that left the spec is an error", async () => {
  await Bun.write(
    allowlist,
    `{ "demo.Gone": { "version": "2020-01-01", "params": {} } }`,
  );
  const before = await committed();
  const { ok, output } = generate(folder);
  expect(ok).toBe(false);
  expect(output).toContain("demo.Gone@2020-01-01");
  expect(await committed()).toBe(before);
});
