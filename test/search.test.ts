import { expect, test } from "bun:test";
import { client, received, useServer } from "./helpers.ts";

useServer();

async function search(query: string) {
  const result = await client.callTool({
    name: "search",
    arguments: { query },
  });
  const [block] = result.content;
  if (block?.type !== "text") throw new Error("Expected one text block");
  return block.text;
}

test.each([
  ["log topics", "cls.DescribeTopics"],
  ["kubernetes node instances", "tke.DescribeClusterInstances"],
  ["cluster log switches", "tke.DescribeLogSwitches"],
  ["memory metrics", "monitor.DescribeStatisticData"],
  ["alarm records", "cls.DescribeAlertRecordHistory"],
  ["node pools", "tke.DescribeClusterNodePools"],
  ["slow requests in apm spans", "apm.DescribeGeneralSpanList"],
  ["product events", "monitor.DescribeProductEventList"],
])("%s finds %s first", async (query, action) => {
  expect(await search(query)).toStartWith(`${action}: `);
});

test("a match shows its parameters, and which ones are required", async () => {
  const text = await search("node instances in a cluster");
  expect(text).toContain("  ClusterId* (string): Cluster ID");
  expect(text).toContain("  Filters (list of object): ");
  // The parameters inside a list are indented further.
  expect(text).toContain("    Name* (string)");
});

test("a search without a match still names every allowed action", async () => {
  const text = await search("zzz");
  expect(text).toContain('No allowed action matches "zzz".');
  expect(text).toContain("cls.SearchLog");
  expect(text).toContain("tke.DescribeLogSwitches");
});

test("a search sends nothing to Tencent", async () => {
  await search("log topics");
  expect(received).toEqual([]);
});
