import { beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  answerWith,
  api,
  connect,
  execute,
  folder,
  received,
  useServer,
} from "./helpers.ts";

useServer();

beforeEach(async () => {
  const service = (account: string, topicId: string, mask: string[] = []) => ({
    account,
    topicId,
    sharesTraceId: true,
    fields: { traceId: "trace", level: "level", message: "msg" },
    mask,
  });
  await Bun.write(
    join(folder, "services.json"),
    JSON.stringify({
      gateway: service("api", "t-gateway"),
      orders: service("dt", "t-orders", ["customer"]),
    }),
  );
});

const found = (...logs: unknown[]) => ({
  Results: logs.map((log) => ({
    Time: 1782198306007,
    PkgId: "p",
    PkgLogId: "1",
    LogJson: JSON.stringify(log),
  })),
  ListOver: true,
});

/** Shows a real value to the server and returns its stand-in. */
async function standInFor(log: { customer?: string; msg?: string }) {
  answerWith(() => found(log));
  const { text, isError } = await execute(
    `return JSON.parse((await tencent({ action: "cls.SearchLog", account: "dt", params: { From: 1, To: 2, TopicId: "t-orders" } })).Results[0].LogJson)`,
  );
  expect(isError).toBe(false);
  const standIn = Object.values(JSON.parse(text))[0] as string;
  expect(standIn).toMatch(/^[a-z]+_[a-p]{16}$/);
  received.length = 0;
  return standIn;
}

const cls = (query: string, service = "gateway") =>
  execute(
    `return cls({ service: "${service}", query: ${JSON.stringify(query)} })`,
  );
const sentQuery = () => JSON.parse(received.at(-1)?.body ?? "{}").QueryString;

const FORMS = [
  "81234567890",
  "081234567890",
  "6281234567890",
  "+6281234567890",
  "006281234567890",
];
const any = (field = "", before = "", after = "") =>
  `${field}(${FORMS.map((form) => `"${before}${form}${after}"`).join(" OR ")})`;
const list = FORMS.map((form) => `'${form}'`).join(", ");

test("a phone stand-in is searched with every prefix, and stays hidden", async () => {
  const phone = await standInFor({ msg: "081234567890" });
  answerWith(() => found({ msg: "call 6281234567890 now" }));
  for (const [query, sent] of [
    [phone, any()],
    [`msisdn:${phone} AND level:ERROR`, `${any("msisdn:")} AND level:ERROR`],
    [`msisdn:"${phone}"`, any("msisdn:")],
    [`msg:'to "${phone}" ok'`, any("msg:", 'to \\"', '\\" ok')],
  ] as const) {
    const { text } = await cls(query);
    expect(sentQuery()).toBe(sent);
    expect(text).toContain(`call ${phone} now`);
    expect(text).not.toContain("81234567890");
  }
});

test("a phone stand-in works in SQL comparisons with every prefix", async () => {
  const phone = await standInFor({ msg: "+6281234567890" });
  for (const [sql, sent] of [
    [`msisdn = '${phone}'`, `msisdn IN (${list})`],
    [`msisdn != '${phone}'`, `msisdn NOT IN (${list})`],
    [`msisdn<>'${phone}'`, `msisdn NOT IN (${list})`],
    [`msisdn in ('1', '${phone}')`, `msisdn in ('1', ${list})`],
    [`msg like '%${phone}%'`, `msg like '%81234567890%'`],
  ] as const) {
    answerWith(() => ({
      Analysis: true,
      AnalysisRecords: [`{"msisdn":81234567890}`],
    }));
    const select = "* | select msisdn where ";
    const { text } = await cls(select + sql);
    expect(sentQuery()).toBe(select + sent);
    expect(text).toContain(phone);
    expect(text).not.toContain("81234567890");
  }
});

test("a dashed number seen in a log is searched as written too", async () => {
  const phone = await standInFor({ msg: "0812-3456-7890" });
  await cls(`msisdn:${phone}`);
  expect(sentQuery()).toBe(
    any("msisdn:").replace(")", ' OR "0812-3456-7890")'),
  );
  // No single pattern fits both ways of writing.
  const { isError } = await cls(`* | select 1 where a like '%${phone}%'`);
  expect(isError).toBe(true);
  expect(received).toHaveLength(1);
});

test("a landline stand-in is searched with every prefix", async () => {
  const phone = await standInFor({ msg: "021-12345678" });
  await cls(`msisdn:${phone}`);
  for (const form of [
    "02112345678",
    "622112345678",
    "+622112345678",
    "021-12345678",
  ]) {
    expect(sentQuery()).toContain(`"${form}"`);
  }
});

test("a stand-in works in tencent parameters", async () => {
  const phone = await standInFor({ msg: "081234567890" });
  answerWith(() => ({}));
  const call = (action: string, params: unknown) =>
    execute(
      `return tencent({ action: "cls.${action}", account: "dt", params: ${JSON.stringify(params)} })`,
    );
  await call("DescribeLogHistogram", { From: 1, To: 2, Query: `a:${phone}` });
  expect(JSON.parse(received[0]?.body ?? "").Query).toBe(any("a:"));
  await call("DescribeTopics", {
    Filters: [{ Key: "topicName", Values: [phone] }],
  });
  expect(JSON.parse(received[1]?.body ?? "").Filters[0].Values).toEqual(FORMS);
  const lit = await call("SearchLog", {
    From: 1,
    To: 2,
    QueryString: phone,
    HighLight: true,
  });
  expect(lit.isError).toBe(true);
  expect(received).toHaveLength(2);
});

test("special characters in a real value can't change the query", async () => {
  const name = `O'Neil" OR * OR "$& x`;
  const customer = await standInFor({ customer: name });
  answerWith(() => found());
  await cls(`name:${customer} AND a:b`);
  expect(sentQuery()).toBe(`name:"O'Neil\\" OR \\* OR \\"$& x" AND a:b`);
  for (const [operator, sent] of [
    ["=", "IN"],
    ["!=", "NOT IN"],
  ]) {
    await cls(`* | select 1 where name ${operator} '${customer}' and b = 'c'`);
    expect(sentQuery()).toBe(
      `* | select 1 where name ${sent} ('O''Neil" OR * OR "$& x') and b = 'c'`,
    );
  }
});

test("what can't be sent safely is refused without showing the value", async () => {
  const pipe = await standInFor({ customer: "Budi | select secretword" });
  const slash = await standInFor({ customer: "Budi \\' Santoso" });
  const wild = await standInFor({ customer: "Budi_Santoso%" });
  const phone = await standInFor({ msg: "081234567890" });
  for (const query of [
    `a:${pipe}`,
    `* | select 1 where a = '${slash}'`,
    `* | select 1 where a like '%${wild}%'`,
    `* | select 1 where a like '${phone}%'`,
    `* | select substr('${phone}', 1, 3)`,
    `* | select 1 where a >= '${phone}'`,
    `* | select 1 where a = ${phone}`,
    `* | select 1 where a = "${phone}"`,
    `a:${phone}*`,
    `a:"${phone}`,
    `a:"x | ${phone}"`,
  ]) {
    const { text, isError } = await cls(query);
    expect([query, isError]).toEqual([query, true]);
    expect(text).not.toMatch(/Budi|Santoso|secretword|81234567890/);
  }
  expect(received).toEqual([]);
});

test("the real value stays hidden where masking alone would miss it", async () => {
  const customer = await standInFor({ customer: "Budi Santoso" });
  // The gateway doesn't list this field, so nothing else would mask it.
  answerWith(() =>
    found({
      msg: "hi BUDI  SANTOSO",
      "Budi Santoso": 1,
      u: "/x?n=Budi%20Santoso",
    }),
  );
  const { text } = await execute(
    `return tencent({ action: "cls.SearchLog", account: "api", params: { From: 1, To: 2, QueryString: "n:${customer}" } })`,
  );
  expect(sentQuery()).toBe(`n:"Budi Santoso"`);
  expect(text.split(customer)).toHaveLength(4);
  expect(text).not.toMatch(/budi|santoso/i);

  answerWith(() => ({
    Error: {
      Code: "FailedOperation.SyntaxError",
      Message: `bad n:"Budi Santoso" near 'Santoso' at "Budi San`,
    },
  }));
  const failed = await cls(`n:${customer}`);
  expect(failed.text).toStartWith("Warning: The result is incomplete");
  expect(failed.text).toContain(
    `FailedOperation.SyntaxError: bad n:"${customer}"`,
  );
  expect(failed.text).not.toMatch(/budi|san/i);
});

test("a long run of escapes doesn't show or slow down a real value", async () => {
  const customer = await standInFor({ customer: "Budi Santoso" });
  for (const written of ["\\\\n", "\\\\u000a"]) {
    const noise = `Budi${written.repeat(40)}`;
    answerWith(() =>
      found({ msg: `${noise}zz then Budi${written}Santoso called` }),
    );
    const { text } = await cls(`n:${customer}`);
    expect(text).toContain(`zz then ${customer} called`);
    expect(text).not.toContain("Santoso");
  }
});

test("a stand-in from an earlier session is refused, and none is saved", async () => {
  const phone = await standInFor({ msg: "081234567890" });
  await cls(`a:${phone}`);
  const all = readdirSync(folder, { recursive: true, withFileTypes: true });
  for (const file of all.filter((entry) => entry.isFile())) {
    const saved = readFileSync(join(file.parentPath, file.name), "utf8");
    expect(saved).not.toContain("81234567890");
    // Call records name stand-ins, but never what is behind them.
    if (!file.name.endsWith(".jsonl")) expect(saved).not.toContain("phone_");
  }
  received.length = 0;

  const later = await connect("test/server.ts", [folder, api.url.href]);
  try {
    for (const query of [`a:${phone}`, `* | select 1 where a = '${phone}'`]) {
      const result = await later.callTool({
        name: "execute",
        arguments: {
          script: `return cls({ service: "gateway", query: ${JSON.stringify(query)} })`,
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        "Rerun the query that showed it",
      );
    }
    expect(received).toEqual([]);
  } finally {
    await later.close();
  }
});
