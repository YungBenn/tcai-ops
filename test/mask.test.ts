import { beforeEach, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  answerWith,
  api,
  client,
  connect,
  execute,
  folder,
  type Received,
  received,
  useServer,
} from "./helpers.ts";

useServer();

const UUID = "0f8fad5b-d9cb-469f-a165-708676281234";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

beforeEach(async () => {
  const service = (account: string, topicId: string, more = {}) => ({
    account,
    topicId,
    sharesTraceId: true,
    fields: { traceId: "request_id", level: "level", message: "msg" },
    ...more,
  });
  await Bun.write(
    join(folder, "services.json"),
    JSON.stringify({
      gateway: service("api", "t-gateway"),
      orders: service("dt", "t-orders", {
        mask: ["customerName", "address.street"],
      }),
    }),
  );
});

const setTraceId = async (traceId: string) => {
  const file = Bun.file(join(folder, "services.json"));
  const map = await file.json();
  map.orders.fields.traceId = traceId;
  await Bun.write(file, JSON.stringify(map));
};

const found = (...logs: unknown[]) => ({
  Results: logs.map((log) => ({
    Time: 1782198306007,
    PkgId: "628123456789012",
    PkgLogId: "81234567890",
    LogJson: typeof log === "string" ? log : JSON.stringify(log),
  })),
  ListOver: true,
});
const search = (TopicId = "t-orders", QueryString = "*") =>
  `tencent({ action: "cls.SearchLog", account: "dt", params: { From: 1, To: 2, TopicId: "${TopicId}", QueryString: ${JSON.stringify(QueryString)} } })`;

/** What a script gets to see of one log. */
async function seen(log: unknown, topic?: string) {
  answerWith(() => found(log));
  const { text, isError } = await execute(
    `return { log: (await ${search(topic)}).Results[0].LogJson }`,
  );
  expect(isError).toBe(false);
  return JSON.parse(JSON.parse(text).log);
}
const seenText = async (msg: string) => (await seen({ msg })).msg as string;

const PHONE = /^phone_[a-p]{16}$/;

test("identifiers become stand-ins in text, nested JSON and numbers", async () => {
  const real = {
    phone: "081234567890",
    nik: "3201234567890123",
    imsi: "510101234567890",
    iccid: "8962101234567890123",
    email: "Budi.S@example.co.id",
  };
  for (const [type, value] of Object.entries(real)) {
    const log = await seen({
      msg: `failed for ${value}, retry`,
      body: JSON.stringify({ data: JSON.stringify({ list: [value] }) }),
      number: Number(value) ? "NUMBER" : value,
    });
    const standIn = log.msg.split(" ")[2].replace(",", "");
    expect(standIn).toMatch(new RegExp(`^${type}_[a-p]{16}$`));
    expect(log.msg).toBe(`failed for ${standIn}, retry`);
    expect(JSON.parse(JSON.parse(log.body).data)).toEqual({ list: [standIn] });
    if (type === "email") continue;
    const digits = type === "phone" ? "6281234567890" : value;
    expect(
      await seen(`{"number":${digits},"body":"{\\"n\\":${digits}}"}`),
    ).toEqual({ number: standIn, body: JSON.stringify({ n: standIn }) });
  }
});

test.each([
  "6281234567890",
  "+6281234567890",
  "81234567890",
  "006281234567890",
  "+62 812-3456-7890",
  "+62 (0)812 3456 7890",
  "(0812) 3456-7890",
  "0812 3456 7890",
  "0812-3456-7890",
  "812 345 678 90",
  "%2B6281234567890",
  "%226281234567890%22",
  "0812 3456 7890 5 times",
  "0812-3456-7890 200 OK",
  "081234567890 200 OK",
  "081234567890 081234567890",
  "081-234-567-890",
  "081 234 567 890",
  "+62 81 234 567 890",
  "0812.3456.7890",
  "081.234.567.890",
  "+62.812.3456.7890",
  "62.812.3456.7890",
  "812.3456.7890",
  "0812.34567890",
])("the phone number %s gets the same stand-in", async (written) => {
  const standIn = await seenText("081234567890");
  expect(standIn).toMatch(PHONE);
  const text = await seenText(`to=${written};`);
  expect(text).toContain(standIn);
  expect(text).not.toMatch(/\d{4}/);
});

test.each([
  "02112345678",
  "622112345678",
  "+622112345678",
  "+62 21 1234 5678",
  "(021) 1234-5678",
  "(021) 12345678",
  "021-12345678",
  "021.1234.5678",
])("the landline %s gets the same stand-in", async (written) => {
  const standIn = await seenText("02112345678");
  expect(standIn).toMatch(PHONE);
  expect(await seenText(`to=${written};`)).toContain(standIn);
});

test.each([
  "from 10.20.30.40 to 81.234.156.189:8080 and 62.81.234.156",
  "Chrome/81.0.4044.138 v8.12.3456 build 10.0.22621.3447",
  "took 812.34567890 s, 62812.3456789 s, 0.0812345678901 s",
  "at 1782198306.007 and 20260812.081234 and 0812.123456",
  "12:00:05.021123456 12:00:05,021 1234567 INFO",
  "2026-08-12T08:12:34.081234567+07:00 12.08.2026 08:12:34",
  "Rp 812.500.000.000",
])("other numbers stay intact: %s", async (text) => {
  expect(await seenText(text)).toBe(text);
});

test.each([
  "2026-12-23-budi@gmail.com",
  `${UUID}-budi@gmail.com`,
  "081234567890.budi@gmail.com",
])("the whole email %s becomes one stand-in", async (email) => {
  expect(await seenText(`to ${email}, ok`)).toMatch(/^to email_[a-p]{16}, ok$/);
});

test("1 MB of hostile text is masked quickly", async () => {
  for (const part of [
    "8",
    "8-",
    "0812.",
    "://a:",
    "a.",
    "a@",
    '\\\\"',
    "\\",
    " ",
    ",",
    "<",
    "<a ",
    "<a>",
    "<password>",
    "{",
    "[",
    '["',
    '{"a":',
    '{"api":[',
    "password=[",
    "password=(a",
    "password=x,",
    "password=a;",
    "address.street=a ",
    "customerName=Jl. ",
    "Cookie: a; ",
    "trace_id=[",
    'trace_id=\\"a',
    'a=\\"',
    "eyJ-",
    "a.eyJ-",
    "abc-",
    "Bearer ",
    "-----BEGIN ",
    "0f8fad5b-",
  ]) {
    answerWith(() => found({ msg: part.repeat(1_000_000 / part.length) }));
    const { text, isError } = await execute(
      `const start = Date.now(); await ${search()}; return Date.now() - start`,
    );
    expect([part, isError]).toEqual([part, false]);
    expect([part, Number(text) < 1000 || text]).toEqual([part, true]);
  }
}, 60_000);

test("a customer has the same stand-in in both accounts", async () => {
  answerWith(({ headers }: Received) =>
    headers.get("x-tc-token") === "api-token"
      ? found({ msg: "timeout for +62 812-3456-7890" })
      : found(`{"msg":"no balance","msisdn":81234567890}`),
  );
  const { text } = await execute(`
    const [gateway] = await cls({ service: "gateway" });
    const order = JSON.parse((await ${search()}).Results[0].LogJson);
    return gateway.message === "timeout for " + order.msisdn;`);
  expect(text).toEndWith("\ntrue");
});

test("stand-ins stay the same in a later session, with a private secret", async () => {
  const before = await seenText("081234567890");
  const file = join(folder, "stand-in-secret");
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual(
    [],
  );
  const later = await connect("test/server.ts", [folder, api.url.href]);
  try {
    const result = await later.callTool({
      name: "execute",
      arguments: { script: `return (await ${search()}).Results[0].LogJson` },
    });
    expect(JSON.stringify(result.content)).toContain(before);
  } finally {
    await later.close();
  }
  // Another laptop has another secret.
  await Bun.write(file, "0".repeat(64));
  expect(await seenText("081234567890")).not.toBe(before);
});

test("a damaged secret stops the script instead of being replaced", async () => {
  await Bun.write(join(folder, "stand-in-secret"), "");
  const { text, isError } = await execute(`return ${search()}`);
  expect(isError).toBe(true);
  expect(text).toContain("stand-in-secret");
  expect(received).toEqual([]);
});

test("long numbers keep every digit", async () => {
  expect(await seen(`{"id":12345678901234567}`)).toEqual({
    id: "12345678901234567",
  });
  // These two differ only in digits that a JavaScript number would lose.
  const log = await seen(
    `{"a":8962101234567890123,"b":8962101234567890124,"n":7,"f":0.30000000000000004}`,
  );
  expect(log.a).toMatch(/^iccid_/);
  expect(log.b).toMatch(/^iccid_/);
  expect(log.a).not.toBe(log.b);
  expect(log).toMatchObject({ n: 7, f: 0.30000000000000004 });

  // Also when the response itself holds the number.
  answerWith(
    () =>
      new Response(
        `{"Response":{"Results":[],"A":8962101234567890123,"B":12345678901234567}}`,
      ),
  );
  const { text } = await execute(`return ${search()}`);
  expect(JSON.parse(text)).toEqual({
    Results: [],
    A: log.a,
    B: "12345678901234567",
  });
});

test("secrets are removed by field name", async () => {
  const secrets = {
    password: "hunter2",
    userPassword: "hunter2",
    access_token: "hunter2",
    "X-Api-Key": "hunter2",
    clientSecret: "hunter2",
    privateKey: "hunter2",
    "Set-Cookie": ["sid=hunter2"],
    Authorization: "hunter2",
    otpCode: 123456,
    credentials: { user: "hunter2" },
  };
  const log = await seen({
    ...secrets,
    nested: JSON.stringify({ deep: secrets }),
    headers: [{ name: "Cookie", value: "sid=hunter2" }],
    tokenValid: true,
    author: "me",
    mapping: "x",
  });
  for (const name of Object.keys(secrets)) expect(log[name]).toBe("[removed]");
  expect(JSON.stringify(log)).not.toMatch(/hunter2|123456/);
  expect(log).toMatchObject({ tokenValid: true, author: "me", mapping: "x" });
});

test.each([
  ["login password=hunter2 user=ann", "login password=[removed] user=ann"],
  [`body {\\"pwd\\":\\"hun\\\\\\"ter2\\",\\"n\\":1}`, "[removed]"],
  [
    `got {"secret": "hun\\"ter2", "n": 1}`,
    `got {"secret": "[removed]", "n": 1}`,
  ],
  ["GET /x?api_key=hunter2&n=1", "GET /x?api_key=[removed]&n=1"],
  ["Authorization: Bearer hunter2", "Authorization: [removed]"],
  ["authorization: Basic aHVudGVyMg== ok", "authorization: [removed] ok"],
  ["Cookie: a=hunter2; b=hunter2", "Cookie: [removed]"],
  ["used Bearer hunter2hunter2 there", "used [removed] there"],
  ["db://app:hunter2@host/x", "db://app:[removed]@host/x"],
  [
    `<u:Password Type="Text">hunter2</u:Password><n>1</n>`,
    `<u:Password Type="Text">[removed]</u:Password><n>1</n>`,
  ],
  [`<login password="hunter2">`, `<login password="[removed]">`],
  [
    "key: -----BEGIN RSA PRIVATE KEY-----\nhunter2\nhunter2\n-----END RSA PRIVATE KEY----- end",
    "key: [removed] end",
  ],
  ["jwt eyJhbGciOi.hunter2.hunter2 end", "jwt [removed] end"],
  ["mysql --password hunter2 -h x", "mysql --password [removed] -h x"],
  ["user=ann pass=hunter2", "user=ann pass=[removed]"],
  ["basic authentication failed", "basic authentication failed"],
  ["password=Xk9,hunter2", "password=[removed]"],
  ["password=Xk9&|;)hunter2, user=ann", "password=[removed], user=ann"],
  ["password=(hunter2,user=ann", "password=[removed]"],
  ["password='it''s hunter2' user=ann", "password='[removed]' user=ann"],
  ["mysql --password 'a hunter2' -h x", "mysql --password [removed] -h x"],
  ["Cookie: a=x,hunter2; b=hunter2", "Cookie: [removed]"],
  ["Authorization: Bearer x,hunter2 ok", "Authorization: [removed] ok"],
  [
    `body {"credentials":{"a":{"b":{"c":"hunter2"}}},"n":1}`,
    `body {"credentials":[removed],"n":1}`,
  ],
  [
    `body {"credentials":{"a":"} \\" ]","b":[["hunter2"]]},"n":1}`,
    `body {"credentials":[removed],"n":1}`,
  ],
  [`cut {"credentials":{"a":{"b":"hunter2`, `cut {"credentials":[removed]`],
  [
    "credentials=Login(user=ann, id=hunter2), n=1",
    "credentials=[removed], n=1",
  ],
  [
    "<credentials><id>hunter2</id></credentials><n>1</n>",
    "<credentials>[removed]</credentials><n>1</n>",
  ],
  ["<msg>password=hunter2</msg><n>1</n>", "password=[removed]</msg><n>1</n>"],
  [`body {"api":{"id":1,"key":"hunter2"}}`, `{"id":1,"key":"[removed]"}`],
])("secrets are removed inside text: %s", async (text, expected) => {
  const shown = await seenText(text);
  expect(shown).toContain(expected);
  expect(shown).not.toContain("ter2");
});

test("a secret name can be split over nested fields", async () => {
  const log = await seen({
    api: { key: "hunter2", name: "x" },
    client: "key=hunter2 n=1",
  });
  expect(log).toEqual({
    api: { key: "[removed]", name: "x" },
    client: "key=[removed] n=1",
  });
});

test.each([
  ["id", { customer: { id: "081234567890" } }],
  ["id", { customer: { id: "3201234567890123" } }],
  ["id", { msg: `{"customer":{"id":"3201234567890123"}} x` }],
  ["id", { msg: `x {"customer":{"id":"3201234567890123"}}` }],
  ["trace", { msg: `trace: "customer 081234567890 budi@mail.com"` }],
  ["trace", { trace: "customer 081234567890 budi@mail.com" }],
  ["trace", { trace: "081234567890" }],
  ["trace", { trace: "budi@mail.com" }],
  ["ctx.trace", { trace: "3201234567890123" }],
])("the trace ID field %s doesn't exempt %j", async (traceId, log) => {
  await setTraceId(traceId);
  expect(JSON.stringify(await seen(log))).not.toMatch(
    /081234567890|budi@|3201234567890123/,
  );
});

test.each([
  ["trace", { trace: "3201234567890123" }],
  ["ctx.trace", { ctx: { trace: "3201234567890123" } }],
  ["ctx.trace", { "ctx.trace": "3201234567890123" }],
])("a trace ID like a NIK stays intact in its field %s", async (id, log) => {
  await setTraceId(id);
  expect(await seen(log)).toEqual(log);
});

test("trace IDs, span IDs and UUIDs are left intact", async () => {
  const log = {
    request_id: "3201234567890123", // Looks like a NIK.
    traceId: "1234567890123456",
    span_id: SPAN,
    msg: `trace=${TRACE} span ${SPAN} id ${UUID} at 2026-08-12 08:12:34`,
    parent: `00-${TRACE}-1234567890123456-01`,
    digits: "12345678901234567890123456789012",
  };
  expect(await seen(log)).toEqual(log);
  answerWith(() => found(log));
  const { text } = await execute(
    `return (await cls({ service: "orders" }))[0].traceId`,
  );
  expect(text).toBe(`"3201234567890123"`);
});

test("values that Tencent needs back are left intact", async () => {
  answerWith(() => ({ ...found({}), Context: "6281234567890" }));
  const { text } = await execute(`return ${search()}`);
  expect(JSON.parse(text)).toMatchObject({
    Context: "6281234567890",
    Results: [{ PkgId: "628123456789012", PkgLogId: "81234567890" }],
  });
});

test("extra fields of the service map become stand-ins", async () => {
  const log = {
    customerName: "Budi Santoso",
    address: { street: "Jalan Mawar 5", city: "Bogor" },
    body: JSON.stringify({ customername: "Budi Santoso" }),
    msg: "saved customerName=Budi Santoso status=ok",
  };
  const masked = await seen(log);
  expect(masked.customerName).toMatch(/^masked_[a-p]{16}$/);
  expect(masked.address.street).toMatch(/^masked_[a-p]{16}$/);
  expect(masked.address.city).toBe("Bogor");
  expect(JSON.parse(masked.body).customername).toBe(masked.customerName);
  expect(masked.msg).toBe(
    `saved customerName=${masked.customerName} status=ok`,
  );
  // A phone number in an extra field still matches elsewhere.
  expect((await seen({ customerName: "081234567890" })).customerName).toBe(
    await seenText("+6281234567890"),
  );
  // Only for the service that lists them.
  expect(await seen(log, "t-gateway")).toEqual(log);

  answerWith(() => found(log));
  const { text } = await execute(
    `return (await cls({ service: "orders" }))[0].message`,
  );
  expect(text).toEndWith(`\n${JSON.stringify(masked.msg)}`);
});

test.each([
  ["address.street", `body {"address":{"street":"SECRET"},"n":1}`],
  ["address.street", `body {"address":{"no":[1,"}"],"street":"SECRET"}}`],
  [
    "address.street",
    `{\\"address\\":{\\"note\\":\\"a } b\\",\\"street\\":\\"SECRET\\"}}`,
  ],
  ["address.street", `cut {"address":{"street":"SEC RET`],
  ["address.street", "saved address=Address(id=1, street=SECRET), n=1"],
  ["address.street", "<address><no>1</no><street>SECRET</street></address>"],
  ["address.street", "address.street=SECRET, n=1"],
  ["address", "address.street=SECRET, n=1"],
])("the extra field %s is masked in text: %s", async (mask, msg) => {
  const file = Bun.file(join(folder, "services.json"));
  const map = await file.json();
  map.orders.mask = [mask];
  await Bun.write(file, JSON.stringify(map));
  const text = await seenText(msg);
  expect(text).toContain("masked_");
  expect(text).not.toMatch(/SEC|RET/);
  if (msg.includes("n=1")) expect(text).toEndWith(", n=1");
  if (msg.includes(`"n":1`)) expect(text).toEndWith(`,"n":1}`);
});

test("a dotted extra field leaves the same name elsewhere alone", async () => {
  const text = `got {"address":{"id":1},"shop":{"street":"Main"}}`;
  expect(await seenText(text)).toBe(text);
});

test.each([
  ["Jl. Sudirman No. 5, Jakarta Selatan", ""],
  ["Jl. Sudirman No. 5, Jakarta Selatan", ", status=ok"],
  ["Jl. Sudirman (Blok B); RT:01/02 No: 5, Jakarta", "; status: ok"],
  ["Jl. D'Angelo & Co", " status=ok"],
])("a masked value runs up to the next field: %s%s", async (value, rest) => {
  expect(await seenText(`customerName=${value}${rest}`)).toMatch(
    new RegExp(`^customerName=masked_[a-p]{16}${rest}$`),
  );
});

test.each([
  "* | select customerName as x",
  `* | select "customername" x`,
  "* | select address as x",
  "* | select json_extract_scalar(body, '$.password') as x",
  "* | select access_token as x",
  `* | select "api.key" as k`,
  `* | select "api"."key" as k`,
  "* | select api . key as k",
  `* | select json_extract_scalar(body, '$["api"]["key"]') as k`,
  `msg:"a | select customerName"`,
])("SQL that names a masked or secret field is refused: %s", async (query) => {
  for (const script of [
    search("t-orders", query),
    `cls({ service: "orders", query: ${JSON.stringify(query)} })`,
    `tencent({ action: "cls.SearchLog", account: "dt", params: { From: 1, To: 2, Topics: [{ TopicId: "t-orders" }], QueryString: ${JSON.stringify(query)} } })`,
  ]) {
    const { text, isError } = await execute(`return ${script}`);
    expect(isError).toBe(true);
    expect(text).toContain("SQL can't name the masked or secret field");
  }
  expect(received).toEqual([]);
});

test("a masked or secret word in the search part is allowed", async () => {
  answerWith(() => found());
  const { isError } = await execute(
    `return ${search("t-orders", "customerName:x AND password | select count(*) as n")}`,
  );
  expect(isError).toBe(false);
  expect(received).toHaveLength(1);
});

test("SQL results are masked, also under the name of a trace ID", async () => {
  const records = (query: string) =>
    execute(
      `return JSON.stringify(await cls({ service: "orders", query: ${JSON.stringify(query)} }))`,
    );
  answerWith(() => ({
    Analysis: true,
    AnalysisRecords: [`{"request_id":"3201234567890123","n":81234567890}`],
  }));
  const plain = await records("* | select request_id, count(*) as n");
  expect(plain.text).toContain("3201234567890123");
  expect(plain.text).not.toContain("81234567890");
  for (const sql of ["nik as request_id", "nik request_id"]) {
    const { text } = await records(`* | select ${sql}`);
    expect(text).toContain("nik_");
    expect(text).not.toContain("3201234567890123");
  }

  // The older form of the results names the field in a value.
  answerWith(() => ({
    AnalysisResults: [{ Data: [{ Key: "customerName", Value: "Budi" }] }],
  }));
  const { text } = await execute(`return ${search()}`);
  expect(text).toContain("masked_");
  expect(text).not.toContain("Budi");
});

test("errors and warnings are masked", async () => {
  answerWith(() => ({
    Error: {
      Code: "FailedOperation.SyntaxError",
      Message: `near msisdn:"0812-3456-7890" AND customerName:"Budi" password=hunter2 ${UUID}`,
    },
  }));
  const warned = await execute(`return ${search()}`);
  expect(warned.text).toStartWith("Warning: The result is incomplete");
  expect(warned.text).toContain("FailedOperation.SyntaxError");
  expect(warned.text).toMatch(/msisdn:"phone_[a-p]{16}"/);
  expect(warned.text).toContain(UUID);
  expect(warned.text).not.toMatch(/3456|Budi|hunter2/);

  const thrown = await execute(`throw new Error("no 081234567890")`);
  expect(thrown.isError).toBe(true);
  expect(thrown.text).toMatch(/no phone_[a-p]{16}$/);
});

test("the script itself never holds a real value", async () => {
  answerWith(() => found({ msg: "call 081234567890 password=hunter2" }));
  const { text } = await execute(
    `return [...JSON.stringify(await ${search()})].map((c) => c.charCodeAt(0)).join()`,
  );
  const held = String.fromCharCode(...JSON.parse(text).split(",").map(Number));
  expect(held).toContain("phone_");
  expect(held).not.toMatch(/081234567890|hunter2/);
});

test("the tool description explains stand-ins", async () => {
  const { tools } = await client.listTools();
  expect(tools[0]?.description).toContain("stand-in");
  expect(tools[0]?.description).toContain("[removed]");
});
