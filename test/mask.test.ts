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
  saveMap,
  service,
  useServer,
} from "./helpers.ts";

useServer();

const UUID = "0f8fad5b-d9cb-469f-a165-708676281234";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";

beforeEach(async () => {
  const fields = { traceId: "request_id", level: "level", message: "msg" };
  await saveMap({
    gateway: service("api", "t-gateway", { fields }),
    orders: service("dt", "t-orders", {
      fields,
      mask: ["customerName", "address.street"],
    }),
  });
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
  "%7B%22to%22%3A%2281234567890%22%7D",
  "0812-3456-7890 200 OK",
  "081234567890 200 OK",
  "081234567890 081234567890",
  "081-234-567-890",
  "081 234 567 890",
  "+62 81 234 567 890",
  "0812.3456.7890",
  "081234.567.890",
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

test.each([
  "budi@example.com",
  "/r?u=%2Fcb%3Femail%3Dbudi%40example.com",
  "%22budi%40example.com%22",
  "100%budi@example.com",
])("the email in %s gets the same stand-in", async (written) => {
  const standIn = await seenText("budi@example.com");
  expect(standIn).toMatch(/^email_[a-p]{16}$/);
  const text = await seenText(`to=${written};`);
  expect(text).toContain(standIn);
  expect(text).not.toContain("budi");
});

test("an encoded + in an email is part of the address", async () => {
  expect(await seenText("budi%2Btag%40example.com")).toBe(
    await seenText("budi+tag@example.com"),
  );
});

test.each([
  ["iccid", "8962101234567890123"],
  ["imsi", "510101234567890"],
])("an %s padded with F gets the same stand-in", async (type, value) => {
  const standIn = await seenText(value);
  expect(standIn).toStartWith(`${type}_`);
  for (const padded of [`${value}F`, `${value}f`]) {
    expect(await seenText(`sim ${padded} ok`)).toBe(`sim ${standIn} ok`);
    expect(await seen({ sim: padded })).toEqual({ sim: standIn });
  }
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
    "password=x|",
    "password=a;b",
    "Cookie: a|",
    "customerName=B - ",
    "customerName=B;",
    "[customerName=B(",
    "Customer(",
    "Customer(name=B, ",
    "20261223 0",
    "62 21 ",
    "a%2B",
    "%22a%22%3A",
    "a%3D",
    "password%3D%22a",
    "%25",
    "\\u0022",
    "--a-",
    "name=a ",
    'name="a" value=',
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
    const { text } = await execute(
      `return (await ${search()}).Results[0].LogJson`,
      later,
    );
    expect(text).toContain(before);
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
    mpin: 123456,
    userpin: "123456",
    pincode: "123456",
    credentials: { user: "hunter2" },
  };
  const log = await seen({
    ...secrets,
    nested: JSON.stringify({ deep: secrets }),
    headers: [{ name: "Cookie", value: "sid=hunter2" }],
    errors: [{ name: "Invalid", field: "password", value: "hunter2" }],
    tokenValid: true,
    author: "me",
    mapping: "x",
    shipping: "x",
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
  ["mysql --db-password hunter2 -h x", "mysql --db-password [removed] -h x"],
  ["run --access-token hunter2 -h x", "run --access-token [removed] -h x"],
  ["user=ann pass=hunter2", "user=ann pass=[removed]"],
  [
    "/r?u=%2Flogin%3Fuser%3Dann%26password%3Dhunter2&n=1",
    "/r?u=%2Flogin%3Fuser%3Dann%26password%3D[removed]&n=1",
  ],
  [
    "body=%7B%22password%22%3A%22hunter2%22%2C%22n%22%3A1%7D",
    "body=%7B%22password%22%3A%22[removed]%22%2C%22n%22%3A1%7D",
  ],
  [
    "u=next%3D%252Fa%253Fpassword%253Dhunter2%2526n%253D1",
    "u=next%3D%252Fa%253Fpassword%253D[removed]%2526n%253D1",
  ],
  [
    "q=%7B%22a%22%3A%7B%22password%22%3A%22hun%5C%22ter2%22%7D%7D",
    "q=%7B%22a%22%3A%7B%22password%22%3A%22[removed]%22%7D%7D",
  ],
  [
    "- name: DB_PASSWORD\n  value: hunter2",
    "- name: DB_PASSWORD\n  value: [removed]",
  ],
  ["q=caf%E9%26token%3Dhunter2", "q=caf%E9%26token%3D[removed]"],
  [
    `got {\\u0022password\\u0022:\\u0022hunter2\\u0022,\\u0022n\\u0022:1}`,
    `got {\\"password\\":\\"[removed]\\",\\"n\\":1}`,
  ],
  ["got password\\u003dhunter2\\u0026n=1", "got password=[removed]&n=1"],
  [
    `sent [{"name":"Cookie","value":"sid=hunter2"},{"name":"Host","value":"x"}]`,
    `sent [{"name":"Cookie","value":"[removed]"},{"name":"Host","value":"x"}]`,
  ],
  [
    `sent {\\"name\\":\\"Cookie\\",\\"value\\":\\"sid=hunter2\\"}`,
    `sent {\\"name\\":\\"Cookie\\",\\"value\\":\\"[removed]\\"}`,
  ],
  [
    "sent [{name=password, value=hunter2}, {name=retries, value=3}]",
    "sent [{name=password, value=[removed]}, {name=retries, value=3}]",
  ],
  [
    `<add key="password" value="hunter2"/><add key="retries" value="3"/>`,
    `<add key="password" value="[removed]"/><add key="retries" value="3"/>`,
  ],
  [
    "<name>password</name><value>hunter2</value><n>1</n>",
    "<name>password</name><value>[removed]</value><n>1</n>",
  ],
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
  ["trace", { trace: "budi@mail.com" }],
  ["ctx.trace", { trace: "3201234567890123" }],
])("the trace ID field %s doesn't exempt %j", async (traceId, log) => {
  await setTraceId(traceId);
  expect(JSON.stringify(await seen(log))).not.toMatch(
    /081234567890|budi@|3201234567890123/,
  );
});

test.each([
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
  expect(
    await seenText("/r?u=%2Fa%3FcustomerName%3DBudi%20Santoso%26n%3D1"),
  ).toBe(`/r?u=%2Fa%3FcustomerName%3D${masked.customerName}%26n%3D1`);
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
  await setMask(mask);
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
  `* | select "customername" x`,
  "* | select address as x",
  "* | select json_extract_scalar(body, '$.password') as x",
  "* | select access_token as x",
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

/** What a script gets to see of many messages at once. */
async function seenAll(messages: string[]): Promise<string[]> {
  answerWith(() => found(...messages.map((msg) => ({ msg }))));
  const { text, isError } = await execute(
    `return JSON.stringify((await ${search()}).Results.map((r) => JSON.parse(r.LogJson).msg))`,
  );
  expect(isError).toBe(false);
  const json = text.slice(text.indexOf('"['));
  return JSON.parse(JSON.parse(json));
}
const setMask = async (...mask: string[]) => {
  const file = Bun.file(join(folder, "services.json"));
  const map = await file.json();
  map.orders.mask = mask;
  await Bun.write(file, JSON.stringify(map));
};

test.each(["req-81234567890-7f", "REQ-081234567890"])(
  "the trace ID %s stays intact in its own field",
  async (id) => {
    const log = { request_id: id };
    expect(await seen(log)).toEqual(log);
  },
);

test.each(["081234567890", "0812-3456-7890", "02112345678"])(
  "a trace ID field that holds only the phone number %s is masked",
  async (id) => {
    expect((await seen({ request_id: id })).request_id).toMatch(PHONE);
  },
);

test.each([
  ["6221-1234-5678", true],
  ["62 21 1234 5678", true],
  ["(62) 21 12345678", true],
  ["+622112345000", true],
  ["021-1234-5678", true],
  ["021 1234 5678", true],
  ["(0251) 321-234", true],
  ["20261223 02112345678", true],
  ["20261223 0812 3456 7890", true],
  ["20261223 081234567890", true],
  ["n=12,081234567890", true],
  // Without a + these look like an amount.
  ["62 500 000 000", false],
])("%s is a phone number: %s", async (text, isPhone) => {
  expect(/phone_[a-p]{16}/.test(await seenText(text))).toBe(isPhone);
});

// No customer data and no secrets, so nothing may change.
const ORDINARY = [
  '10.0.0.1 - - [23/Dec/2026:09:15:30 +0700] "GET /orders?page=2 HTTP/1.1" 200 6235 "-" "curl/8.12.1"',
  '10.0.0.1 - - [23/Dec/2026:09:15:30 +0700] "POST /v1/pay HTTP/1.1" 502 157 "https://shop.example.com/" "Mozilla/5.0 (X11; Linux x86_64) Chrome/81.0.4044.138" 0.812 0.811',
  "10.0.0.1 200 6235 120 118",
  "10.0.0.1 200 8123 45 120",
  "10.0.0.1 200 812 345 678",
  "10.0.0.1 200 6235 1200 118",
  "10.0.0.1 8123 45 120 118",
  "10.0.0.1:8080 10.0.0.12:9092 200 0.045 8412 6250",
  "20261223 091530123 INFO started",
  "20261223 021530123456 INFO started",
  "20261223 091530 123456 INFO started",
  "20261223 081530 123456 INFO started",
  "20261223 081530123 200 45",
  "20261223-091530-123456 INFO started",
  "20261223 091530.1234567 WARN slow",
  "2026/12/23 08:15:30 [error] 6212#6212: *81234 upstream timed out (110: Connection timed out) while reading response header from upstream",
  "2026-12-23 09:15:30.123  INFO 6235 --- [nio-8080-exec-1] c.e.o.OrderController : Completed 200 OK in 812 ms",
  "2026-12-23T09:15:30.123+07:00 ERROR 1 --- [order-service,4bf92f3577b34da6a3ce929d0e0e4736,00f067aa0ba902b7] c.e.o.Repo : Connection refused",
  "2026-12-23 09:15:30,123 [main] DEBUG org.hibernate.SQL - select o.id from orders o where o.status=?",
  "java.lang.IllegalStateException: Order 62351 not found\n\tat com.example.OrderService.find(OrderService.java:812)\n\tat java.base/java.lang.Thread.run(Thread.java:840)",
  "HikariPool-1 - Connection is not available, request timed out after 30000ms (total=10, active=10, idle=0, waiting=62)",
  "Order(id=62351, status=PAID, amount=62500000000, items=[Item(sku=A-81, qty=2)])",
  "Order{id=62351, status='FAILED', reason='stock empty'}",
  '{"level":"info","ts":1782198306.007,"caller":"http/server.go:812","msg":"request done","status":200,"bytes":6235,"dur_ms":118}',
  'x {"level":30,"time":1782198306007,"pid":6235,"hostname":"order-7f9c","msg":"done","responseTime":81.2}',
  "time=2026-12-23T09:15:30.123+07:00 level=ERROR msg=timeout service=orders attempt=3 elapsed=8.123456789s",
  "ERROR [Consumer clientId=consumer-orders-1, groupId=orders] Offset commit failed on partition orders-3 at offset 6235120: The coordinator is not aware of this member.",
  "topic=orders partition=3 offset=6235120118 lag=812345 epoch=62",
  "kafka orders-3 6235120 6235238 118 consumer-orders-1",
  "ORA-00001: unique constraint (APP.ORDERS_PK) violated",
  "SQLSTATE[40001]: Serialization failure: 1213 Deadlock found when trying to get lock; try restarting transaction",
  'ERROR: duplicate key value violates unique constraint "orders_pkey" Detail: Key (id)=(62351) already exists.',
  "2026-12-23|09:15:30|POST|/orders|500|timeout|6235|120",
  "2026-12-23;POST;/orders;500;timeout",
  "2026-12-23\tPOST\t/orders\t500\t6235\t812",
  "[2026-12-23 09:15:30][order-service][ERROR][timeout to db]",
  "amount 62500000000",
  "amount=62500000000.00 currency=IDR fee=6500",
  "Rp 62.500.000.000 of Rp 812.500.000",
  "bytes=6235120118 heap=812MB/2048MB gc=45ms",
  "v8.12.3 build 20261223.1 commit 9f8e7d6 took 812ms",
  "I1223 09:15:30.123456 6235 controller.go:812] Reconciling pod order-7f9c8d-x2x4z",
  "exit code 137 after 86400 s, restarted 62 times, next at 1782198306",
  "GET /health 200 2ms - 6235",
  "token bucket is full, 200 requests dropped",
  "authentication failed for client 10.0.0.12: connection reset; retry in 30 s",
];

test("ordinary log lines don't change", async () => {
  expect(await seenAll(ORDINARY)).toEqual(ORDINARY);
});

test("pairs, URL-encoded fields and options without a secret stay as they are", async () => {
  const lines = [
    `retry {"name":"attempts","value":"3"} for {"key":"region","value":"west"}`,
    "/r?u=%2Forders%3Fpage%3D2%26sort%3Dname&n=1",
    "run --dry-run now --keep-going yes",
  ];
  expect(await seenAll(lines)).toEqual(lines);
});

test("customer data and secrets don't survive in the same lines", async () => {
  const planted: [string, RegExp][] = [
    ["081234567890", /34567890/],
    ["+62 812-9457-7891", /9457|7891/],
    ["0812 9457 7891", /9457|7891/],
    ["021-1234-5678", /1234-5678/],
    ["3201234567890123", /320123456/],
    ["budi.s@example.co.id", /budi/],
    ["token=Xk9hunter2", /hunter2/],
    ["password: hunter2", /hunter2/],
    ["Bearer Xk9hunter2hunter2", /hunter2/],
  ];
  for (const [value, real] of planted) {
    const lines = ORDINARY.flatMap((line) => [
      `${line} ${value}`,
      `${value} ${line}`,
      `${line}|${value}|x`,
      `[${value}]${line}`,
      // In the middle, in place of a space.
      line.replace(/ (?=\S*$)/, ` ${value} `),
    ]);
    const shown = await seenAll(lines);
    expect(shown.filter((line) => real.test(line))).toEqual([]);
  }
}, 30_000);

test.each([
  [
    "2026-12-23|token=abc|POST|/orders|500|timeout",
    "|POST|/orders|500|timeout",
  ],
  ["token=abc|POST|/orders|500|timeout", "|POST|/orders|500|timeout"],
  ["2026-12-23|token=abc|timeout", "|timeout"],
  ["token=abc | POST | timeout", " | POST | timeout"],
  ["2026-12-23;token=abc;POST;500", ";POST;500"],
  ["token=abc;POST;/orders;500;timeout", ";POST;/orders;500;timeout"],
  ["2026-12-23\ttoken=abc\tPOST\t500", "\tPOST\t500"],
  ["INFO - token=abc - order failed", " - order failed"],
  [
    "[token=abc][order-service][ERROR][timeout to db]",
    "][order-service][ERROR][timeout to db]",
  ],
  ["(token=abc)(orders) timeout", ")(orders) timeout"],
  ["{token=abc}{orders} timeout", "}{orders} timeout"],
  ['"token=abc","POST","timeout"', '","POST","timeout"'],
  ["|Cookie: a=abc; b=abc|POST|timeout", "|POST|timeout"],
  ["[Authorization: Bearer abc][POST]", "][POST]"],
  [
    "customerName=Budi | order failed | DB timeout",
    " | order failed | DB timeout",
  ],
  ["customerName=Budi|POST", "|POST"],
  ["x;customerName=Budi Abc;POST;500", ";POST;500"],
  ["customerName=Budi; order failed", "; order failed"],
  ["customerName=Budi - order failed", " - order failed"],
  ["INFO - customerName=Budi - ERROR x", " - ERROR x"],
  ["customerName=Budi\tPOST\t500", "\tPOST\t500"],
  ["[customerName=Budi (x) Abc][ERROR][timeout]", "][ERROR][timeout]"],
  ["(customerName=Budi Abc) order failed", ") order failed"],
])("what follows a removed value stays: %s", async (text, rest) => {
  const shown = await seenText(text);
  expect(shown).toEndWith(rest);
  expect(shown).toMatch(/\[removed\]|masked_/);
  // The letters of a stand-in can spell abc.
  expect(shown.replace(/masked_[a-p]{16}/, "")).not.toMatch(/abc|Budi/i);
});

test.each([
  // Could be one password or one address, so all of it goes.
  "password=Xk9|hunter2",
  "password=Xk9;hunter2",
  "password=Xk9)hunter2",
  "Cookie: a=1|2|hunter2; b=hunter2",
  "Cookie: a=1;b=2;c=3;d=hunter2",
  "user[password]=Xk9]hunter2",
  "customerName=Jl. Mawar 5 - Hunter2",
  "customerName=Jl. Mawar 5; Hunter2",
  "customerName=jl. mawar 5 - hunter2",
  "customerName=Jl. Mawar 5 - lantai hunter2",
])("an ambiguous value is removed whole: %s", async (text) => {
  expect(await seenText(text)).not.toMatch(/hunter2/i);
});

test.each([
  ["Customer(name=Budi Santoso, id=1)", ", id=1)"],
  ["Customer(id=1, name=Budi Santoso) failed", ") failed"],
  ["Customer{name='Budi Santoso', id=1}", "', id=1}"],
  ["Customer [name=Budi Santoso, id=1]", ", id=1]"],
  ["com.x.Order$Customer(name=Budi Santoso, id=1)", ", id=1)"],
  ["id=7 saved Customer(name=Budi Santoso, id=1)", ", id=1)"],
  ["buyer=Customer(name=Budi Santoso, id=1)", ", id=1)"],
  ["customer=Person(name=Budi Santoso, id=1)", ", id=1)"],
  ["Order(id=2, customer=Person(name=Budi Santoso, id=1))", ", id=1))"],
  ['&main.Customer{Name:"Budi Santoso", ID:1}', '", ID:1}'],
])("a dotted extra field is masked in an object: %s", async (text, rest) => {
  await setMask("customer.name");
  const shown = await seenText(text);
  expect(shown).toMatch(/masked_[a-p]{16}/);
  expect(shown).not.toMatch(/Budi|Santoso/);
  expect(shown).toEndWith(rest);
});

test("a dotted extra field leaves other objects alone", async () => {
  await setMask("customer.name");
  const text = "Order(customer=Person(id=1), shop=Shop(name=Main Street))";
  expect(await seenText(text)).toBe(text);
  const token = "TokenRequest(id=5, type=x)";
  expect(await seenText(token)).toBe(token);
});

test("an APM span keeps its IDs, and hides customer data and secrets", async () => {
  answerWith(() => ({
    Instances: [{ InstanceId: "apm-ab12cd34", Token: "made-up-1" }],
    Spans: [
      {
        TraceID: TRACE,
        SpanID: SPAN,
        ParentSpanID: SPAN,
        OperationName: "GET /orders/081234567890",
        Tags: [
          {
            Type: "string",
            Key: "db.statement",
            Value:
              "select 1 where msisdn='6281234567890' and password='made-up-2'",
          },
          {
            Type: "string",
            Key: "http.request.header.authorization",
            Value: "Bearer made-up-3",
          },
        ],
      },
    ],
  }));
  const { text, isError } =
    await execute(`return JSON.stringify(await tencent({ account: "dt",
    action: "apm.DescribeGeneralSpanList", params: { InstanceId: "apm-ab12cd34", StartTime: 1, EndTime: 2,
      Filters: [{ Type: "in", Key: "traceID", Value: "${TRACE}" }] } }))`);
  expect(isError).toBe(false);
  expect(JSON.parse(received[0]?.body ?? "").Filters[0].Value).toBe(TRACE);
  expect(text).not.toMatch(/made-up|81234567890/);
  const { Instances, Spans } = JSON.parse(JSON.parse(text));
  expect(Instances[0]).toEqual({
    InstanceId: "apm-ab12cd34",
    Token: "[removed]",
  });
  expect(Spans[0]).toMatchObject({
    TraceID: TRACE,
    SpanID: SPAN,
    ParentSpanID: SPAN,
  });
  // The same customer, although the number is written in two ways.
  const [phone] = Spans[0].OperationName.match(/phone_\w+/);
  expect(Spans[0].Tags[0].Value).toContain(phone);
});
