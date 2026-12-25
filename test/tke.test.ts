import { expect, test } from "bun:test";
import { answerWith, execute, received, useServer } from "./helpers.ts";

useServer();

const CLUSTERS = [
  { ClusterId: "cls-aaaa1111", ClusterName: "shop" },
  { ClusterId: "cls-bbbb2222", ClusterName: "billing" },
];
const failure = { Error: { Code: "FailedOperation.X", Message: "details" } };
const START = Date.UTC(2026, 11, 23, 7, 0) / 1000;

type Point = [dimensions: Record<string, string>, values: (number | null)[]];
const metric = (MetricName: string, ...points: Point[]) => ({
  MetricName,
  Points: points.map(([dimensions, values]) => ({
    Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({
      Name,
      Value,
    })),
    Values: values.map((Value, i) => ({ Timestamp: START + i * 60, Value })),
  })),
});

type Query = {
  MetricNames: string[];
  Conditions: { Key: string; Operator: string; Value: string[] }[];
};
/** Answers as Tencent, with these metrics for a cluster. */
function answerMetrics(
  metrics: (cluster: string, query: Query) => unknown,
  clusters = CLUSTERS,
) {
  answerWith(({ headers, body }) => {
    const params = JSON.parse(body);
    if (headers.get("x-tc-action") === "DescribeClusters") {
      return {
        Clusters: clusters.slice(params.Offset, params.Offset + params.Limit),
        TotalCount: clusters.length,
      };
    }
    const cluster = params.Conditions.find(
      ({ Key }: { Key: string }) => Key === "tke_cluster_instance_id",
    );
    const Data = metrics(cluster.Value[0], params);
    return Array.isArray(Data) ? { Data } : Data;
  });
}
const calls = (action: string) =>
  received
    .filter(({ headers }) => headers.get("x-tc-action") === action)
    .map(({ body }) => JSON.parse(body));

/** The value that a script returns, and the warnings above it. */
async function run(script: string) {
  const { text, isError } = await execute(
    `return JSON.stringify(await (async () => {${script}})())`,
  );
  expect({ isError, text }).toMatchObject({ isError: false });
  const lines = text.split("\n");
  return {
    value: JSON.parse(JSON.parse(lines.pop() ?? "")),
    warnings: lines.join("\n"),
  };
}

const orders = {
  namespace: "shop",
  workload_kind: "Deployment",
  workload_name: "order-service",
};
const WORKLOAD = (point: Record<string, string>, memory: number) => [
  metric("K8sWorkloadMemNoCacheBytes", [point, [100, memory, null]]),
  metric("K8sWorkloadRateMemNoCacheBytesResource", [point, [20, 91.236, 91]]),
  metric("K8sWorkloadCpuCoreUsed", [point, [0.5, 1.5, 0.25]]),
  metric("K8sWorkloadRateCpuCoreUsedResource", [point, [10, 30, 5]]),
  metric("K8sWorkloadPodRestartTotal", [point, [2, 2, 5]]),
  metric("K8sWorkloadAbnormal", [point, [0, 1, 0]]),
];

test("the workloads of every cluster come with peaks, highest memory first", async () => {
  answerMetrics((cluster) =>
    cluster === "cls-aaaa1111"
      ? WORKLOAD(orders, 812.4)
      : WORKLOAD({ ...orders, workload_name: "bill-service" }, 2048),
  );
  const { value, warnings } = await run(`return tke({ account: "dt" })`);
  expect(warnings).toBe("");
  expect(value).toHaveLength(2);
  expect(value[0]).toMatchObject({ cluster: "billing", memoryMB: 2048 });
  expect(value[1]).toEqual({
    account: "dt",
    cluster: "shop",
    namespace: "shop",
    kind: "Deployment",
    workload: "order-service",
    memoryMB: 812.4,
    memoryPercent: 91.24,
    memoryPeakAt: "2026-12-23T14:01:00+07:00",
    cpuCores: 1.5,
    cpuPercent: 30,
    restartsStart: 2,
    restartsEnd: 5,
    abnormal: 1,
    lastSeen: "2026-12-23T14:02:00+07:00",
  });
});

test("the pods of a workload are asked for by name, in one cluster", async () => {
  const pod = (name: string) => ({
    namespace: "shop",
    workload_name: "order-service",
    pod_name: name,
    node: "10.0.0.1",
    un_instance_id: "ins-ab12cd34",
  });
  const names = ["order-service-7d9f8b6c5d-x2x9k", "order-service-0"];
  answerMetrics((_, { MetricNames }) =>
    MetricNames.map((name) =>
      metric(name, [pod(names[0] ?? ""), [1, 0]], [pod(names[1] ?? ""), [2]]),
    ),
  );
  const { value } = await run(`return tke({ account: "dt", by: "pod",
    cluster: "shop", namespace: "shop", workload: "order-service",
    from: "2026-12-23 14:00", to: "2026-12-23 14:30" })`);
  expect(value).toMatchObject([
    { pod: names[1], node: "10.0.0.1", ready: 2 },
    { pod: names[0], workload: "order-service", ready: 0 },
  ]);
  const [query, ...others] = calls("DescribeStatisticData");
  expect(others).toEqual([]);
  expect(query).toMatchObject({
    Module: "monitor",
    Namespace: "QCE/TKE2",
    Conditions: [
      {
        Key: "tke_cluster_instance_id",
        Operator: "in",
        Value: ["cls-aaaa1111"],
      },
      { Key: "namespace", Operator: "in", Value: ["shop"] },
      { Key: "workload_name", Operator: "in", Value: ["order-service"] },
    ],
    StartTime: "2026-12-23T14:00:00+07:00",
    EndTime: "2026-12-23T14:30:00+07:00",
  });
});

test("nodes are sorted by their share of memory", async () => {
  answerMetrics((_, { MetricNames }) =>
    MetricNames.map((name) =>
      metric(name, [{ node: "10.0.0.1" }, [40]], [{ node: "10.0.0.2" }, [95]]),
    ),
  );
  const { value } = await run(
    `return tke({ account: "dt", by: "node", cluster: "cls-aaaa1111" })`,
  );
  expect(value.map((row: { node: string }) => row.node)).toEqual([
    "10.0.0.2",
    "10.0.0.1",
  ]);
});

test("every page of clusters is read", async () => {
  const many = Array.from({ length: 101 }, (_, i) => ({
    ClusterId: `cls-${i}`,
    ClusterName: `c${i}`,
  }));
  answerMetrics(() => WORKLOAD(orders, 1), many);
  const { value } = await run(`return tke({ account: "dt", cluster: "c100" })`);
  expect(value).toHaveLength(1);
  expect(calls("DescribeClusters")).toHaveLength(2);
});

test("a cluster that fails is named, and the others are kept", async () => {
  answerMetrics((cluster) =>
    cluster === "cls-aaaa1111" ? failure : WORKLOAD(orders, 1),
  );
  const { value, warnings } = await run(`return tke({ account: "dt" })`);
  expect(value).toHaveLength(1);
  expect(warnings).toContain("The result is incomplete: cluster shop");
});

test("no metrics, or only some of them, is never read as healthy", async () => {
  answerMetrics((cluster) =>
    cluster === "cls-aaaa1111" ? [] : WORKLOAD(orders, 1).slice(0, 4),
  );
  const { value, warnings } = await run(`return tke({ account: "dt" })`);
  expect(value).toMatchObject([{ restarts: null, abnormal: null }]);
  expect(warnings).toContain("no workload metrics for cluster shop");
  expect(warnings).toContain("no restarts, abnormal for the workloads");
});

test.each([
  ["30m", 60],
  ["12h", 300],
  ["7d", 3600],
  ["60d", 86_400],
])("a period of %s uses an interval of %d seconds", async (since, seconds) => {
  answerMetrics(() => WORKLOAD(orders, 1));
  await run(
    `return tke({ account: "dt", cluster: "shop", since: "${since}" })`,
  );
  expect(calls("DescribeStatisticData")[0].Period).toBe(seconds);
});

test.each([
  [`by: "pod"`, "needs a workload or a node"],
  [`node: "10.0.0.1"`, "node needs by"],
  [`by: "node", workload: "x"`, "can't be combined"],
  [`since: "300d"`, "186 days"],
  [`cluster: "nope"`, "Known clusters: shop (cls-aaaa1111)"],
])("tke with %s is refused", async (option, reason) => {
  answerMetrics(() => WORKLOAD(orders, 1));
  const { text, isError } = await execute(
    `return tke({ account: "dt", ${option} })`,
  );
  expect(isError).toBe(true);
  expect(text).toContain(reason);
  expect(calls("DescribeStatisticData")).toEqual([]);
});

test("tke needs a known account", async () => {
  const { text, isError } = await execute(`return tke({ by: "node" })`);
  expect(isError).toBe(true);
  expect(text).toContain(`"dt"|"api"`);
  expect(received).toEqual([]);
});

test("the startup scripts of a node are removed", async () => {
  const script = Buffer.from("export DB_PASSWORD=made-up-1").toString("base64");
  answerWith(() => ({
    InstanceSet: [
      {
        InstanceId: "ins-ab12cd34",
        InstanceState: "failed",
        FailedReason: "disk full",
        InstanceAdvancedSettings: {
          UserScript: script,
          PreStartUserScript: script,
        },
      },
    ],
  }));
  const { value } = await run(`return tencent({ account: "dt",
    action: "tke.DescribeClusterInstances", params: { ClusterId: "cls-aaaa1111" } })`);
  expect(value.InstanceSet[0]).toEqual({
    InstanceId: "ins-ab12cd34",
    InstanceState: "failed",
    FailedReason: "disk full",
    InstanceAdvancedSettings: {
      UserScript: "[removed]",
      PreStartUserScript: "[removed]",
    },
  });
});

test.each(["DescribeClusterKubeconfig", "DescribeClusterSecurity"])(
  "tke.%s, which returns credentials, is refused",
  async (action) => {
    const { text, isError } = await execute(
      `return tencent({ action: "tke.${action}", account: "dt", params: { ClusterId: "cls-aaaa1111" } })`,
    );
    expect(isError).toBe(true);
    expect(text).toContain("is not on the allowlist");
    expect(received).toEqual([]);
  },
);
