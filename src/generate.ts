// The maintainer's command that regenerates src/allowlist.json from Tencent's
// API spec (ADR 0002). See docs/allowlist.md.
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const USAGE =
  "Usage: bun run allowlist <spec folder> [product.Action@YYYY-MM-DD ...]";
const SECRET =
  /password|passwd|pwd|secret|token|private_?key|access_?key|credential|kubeconfig|user_?script/i;
const READ_NAME = /^(Describe|Get|List|Search|Query|Inquire|Inquiry|Check)/;
const WRITE_WORD =
  /\b(add|appl(y|ie)|bind|creat|delet|destroy|disabl|enabl|execut|modif|reboot|remov|renew|reset|restart|send|set|start|stop|switch|terminat|unbind|updat|upload)(e?s|e|e?d|y)?\b/i;

type Member = {
  name: string;
  type: string;
  member: string;
  document?: string;
  required?: boolean;
  disabled?: boolean;
};
type Spec = {
  actions: Record<
    string,
    { input: string; output: string; name: string; document: string }
  >;
  objects: Record<string, { members: Member[] }>;
};
type Listed = Record<
  string,
  { version: string; description?: string; params?: unknown }
>;

const SCALARS: Record<string, string> = {
  string: "string",
  date: "string",
  datetime: "string",
  datetime_iso: "string",
  int64: "integer",
  uint64: "integer",
  float: "number",
  bool: "boolean",
};

/** One line of text, without the HTML and links in Tencent's descriptions. */
const plainText = (document = "") =>
  document
    .replace(/\[([^\]]*)\]\(https?:[^)]*\)/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

function objectSchema(spec: Spec, name: string, seen: string[]): object {
  const object = spec.objects[name];
  if (!object || seen.includes(name)) {
    throw new Error(`The spec type ${name} is missing or contains itself`);
  }
  const members = object.members.filter((member) => !member.disabled);
  const required = members.filter((m) => m.required).map((m) => m.name);
  return {
    type: "object",
    properties: Object.fromEntries(
      members.map((member) => {
        const scalar = SCALARS[member.member];
        const value = scalar
          ? { type: scalar }
          : objectSchema(spec, member.member, [...seen, name]);
        const description = plainText(member.document);
        return [
          member.name,
          {
            ...(member.type === "list"
              ? { type: "array", items: value }
              : value),
            ...(description && { description }),
          },
        ];
      }),
    ),
    ...(required.length && { required }),
    additionalProperties: false,
  };
}

/** Paths of the secret-looking fields in a response type. */
function secretFields(spec: Spec, name: string, seen: string[]): string[] {
  return (spec.objects[name]?.members ?? []).flatMap((member) => [
    ...(SECRET.test(member.name) ? [member.name] : []),
    ...(seen.includes(member.member)
      ? []
      : secretFields(spec, member.member, [...seen, member.member]).map(
          (path) => `${member.name}.${path}`,
        )),
  ]);
}

async function readAction(folder: string, action: string, version: string) {
  const [product = "", name = ""] = action.split(".");
  const file = Bun.file(
    join(
      folder,
      "tccli/services",
      product,
      `v${version.replaceAll("-", "")}`,
      "api.json",
    ),
  );
  const spec: Spec | undefined = (await file.exists())
    ? await file.json()
    : undefined;
  const found = spec && Object.hasOwn(spec.actions, name) && spec.actions[name];
  if (!spec || !found) {
    throw new Error(`${action}@${version} is not in the spec at ${folder}`);
  }

  const flags = secretFields(spec, found.output, [found.output]).map(
    (path) => `secret-looking response field ${path}`,
  );
  if (!READ_NAME.test(name)) flags.push("the name suggests a write");
  const word = `${found.name}\n${found.document}`.match(WRITE_WORD)?.[0];
  if (word) flags.push(`the description mentions a write ("${word}")`);

  return {
    entry: {
      version,
      description: plainText(found.document),
      params: objectSchema(spec, found.input, []),
    },
    flags: flags.map((flag) => `${action}: ${flag}`),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: {
        type: "string",
        default: join(import.meta.dir, "allowlist.json"),
      },
    },
  });
  const [folder, ...additions] = positionals;
  if (!folder) throw new Error(USAGE);

  const out = resolve(values.out);
  const listed: Listed = await Bun.file(out).json();
  for (const addition of additions) {
    const match = /^([a-z0-9]+\.[A-Za-z0-9]+)@(\d{4}-\d{2}-\d{2})$/.exec(
      addition,
    );
    if (!match) throw new Error(`Cannot add "${addition}". ${USAGE}`);
    const [, action = "", version = ""] = match;
    listed[action] = { version };
  }

  // Everything is read before anything is written, so an error changes nothing.
  const next: Listed = {};
  const flags: string[] = [];
  for (const [action, { version }] of Object.entries(listed)) {
    const read = await readAction(folder, action, version);
    next[action] = read.entry;
    flags.push(...read.flags);
  }

  // Formatted like the rest of the repo, so the diff shows only spec changes.
  const formatted = Bun.spawnSync(
    [
      process.execPath,
      "x",
      "--bun",
      "--no-install",
      "biome",
      "format",
      "--stdin-file-path=allowlist.json",
    ],
    {
      cwd: resolve(import.meta.dir, ".."),
      stdin: Buffer.from(JSON.stringify(next, null, 2)),
    },
  );
  if (!formatted.success) throw new Error(formatted.stderr.toString());
  await Bun.write(out, formatted.stdout);

  console.log(flags.length ? `Review these flags:` : "No flags.");
  for (const flag of flags) console.log(`  ${flag}`);
  console.log(`Wrote ${out}. Review the diff before committing.`);
}

await main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
