// Reads the metrics that Tencent Cloud Observability Platform keeps for TKE.
import { z } from "zod";
import { PERIOD, type Run, readPeriod, UNITS } from "./cls.ts";
import { ACCOUNTS, CallFailed, check } from "./guard.ts";
import { clock, WIB } from "./records.ts";

/**
 * The metric behind each column. Memory leaves out the cache, which Kubernetes
 * can take back, so it doesn't lead to an OOM kill.
 */
const METRICS = {
  workload: {
    memoryMB: "K8sWorkloadMemNoCacheBytes",
    memoryPercent: "K8sWorkloadRateMemNoCacheBytesResource",
    cpuCores: "K8sWorkloadCpuCoreUsed",
    cpuPercent: "K8sWorkloadRateCpuCoreUsedResource",
    restarts: "K8sWorkloadPodRestartTotal",
    abnormal: "K8sWorkloadAbnormal",
  },
  pod: {
    memoryMB: "K8sPodMemNoCacheBytes",
    memoryPercent: "K8sPodRateMemNoCacheLimit",
    cpuCores: "K8sPodCpuCoreUsed",
    cpuPercent: "K8sPodRateCpuCoreUsedLimit",
    restarts: "K8sPodRestartTotal",
    ready: "K8sPodStatusReady",
  },
  node: {
    memoryPercent: "K8sNodeMemUsage",
    cpuPercent: "K8sNodeCpuUsage",
    restarts: "K8sNodePodRestartTotal",
    ready: "K8sNodeStatusReady",
  },
};
/** The dimensions that tell the rows apart, and their column names. */
const DIMENSIONS = {
  workload: {
    namespace: "namespace",
    workload_kind: "kind",
    workload_name: "workload",
  },
  pod: {
    namespace: "namespace",
    workload_name: "workload",
    pod_name: "pod",
    node: "node",
  },
  node: { node: "node", un_instance_id: "instance" },
};

const CLUSTERS_PAGE = 100;
// Tencent keeps each interval for a limited time, and limits the period too.
const INTERVALS = [
  { seconds: 60, longest: 12 * UNITS.h, oldest: 15 * UNITS.d },
  { seconds: 300, longest: 3 * UNITS.d, oldest: 31 * UNITS.d },
  { seconds: 3600, longest: 30 * UNITS.d, oldest: 93 * UNITS.d },
  { seconds: 86_400, longest: 186 * UNITS.d, oldest: 186 * UNITS.d },
];

const Name = z.string().trim().min(1).optional();
const Tke = z
  .strictObject({
    account: z.enum(ACCOUNTS),
    by: z.enum(["workload", "pod", "node"]).default("workload"),
    cluster: Name,
    namespace: Name,
    workload: Name,
    node: Name,
    ...PERIOD,
  })
  // Tencent's own rule for pod metrics.
  .refine(({ by, workload, node }) => by !== "pod" || workload || node, {
    error: 'by: "pod" needs a workload or a node',
  })
  .refine(({ by, node }) => by !== "workload" || !node, {
    error: 'node needs by: "pod" or by: "node"',
  })
  .refine(
    ({ by, namespace, workload }) => by !== "node" || !(namespace || workload),
    { error: 'by: "node" can\'t be combined with a namespace or workload' },
  );

type Cluster = { ClusterId: string; ClusterName: string };
type Point = {
  Dimensions: { Name: string; Value: string }[];
  Values: { Timestamp: number; Value: number | null }[] | null;
};
type Found = { Data?: { MetricName: string; Points: Point[] | null }[] | null };
type Sample = { time: number; value: number };

async function listClusters(account: string, run: Run) {
  const clusters: Cluster[] = [];
  let found: { Clusters?: Cluster[] | null; TotalCount?: number };
  let Offset = 0;
  do {
    found = (await run.tencent({
      action: "tke.DescribeClusters",
      account,
      params: { Offset, Limit: CLUSTERS_PAGE },
    })) as typeof found;
    clusters.push(...(found.Clusters ?? []));
    // By what came back, in case Tencent gives smaller pages than asked for.
    Offset += found.Clusters?.length ?? 0;
  } while (found.Clusters?.length && Offset < (found.TotalCount ?? 0));
  return clusters;
}

const wib = (time: number) => `${clock(time, WIB).slice(0, 19)}+07:00`;
const round = (value: number) => Math.round(value * 100) / 100;

/** The columns of one metric. Usage is the peak, so that a short one shows. */
function summarise(column: string, found: Sample[]) {
  const samples = found.toSorted((a, b) => a.time - b.time);
  const values = samples.map(({ value }) => value);
  const peak = round(Math.max(...values));
  if (column === "restarts") {
    return {
      restartsStart: samples[0]?.value,
      restartsEnd: samples.at(-1)?.value,
    };
  }
  if (column === "ready") return { ready: Math.min(...values) };
  if (column !== "memoryPercent") return { [column]: peak };
  const at = samples.find(({ value }) => round(value) === peak);
  return { memoryPercent: peak, memoryPeakAt: at && wib(at.time) };
}

/** Peak memory and CPU, and restarts, of each workload, pod or node. */
export async function readTke(input: unknown, run: Run) {
  const call = check(Tke, input, "Invalid tke call");
  const { account, by } = call;
  const { from, to } = readPeriod(call, run.now);
  const interval = INTERVALS.find(
    ({ longest, oldest }) => to - from < longest && run.now - from <= oldest,
  );
  if (!interval) {
    throw new Error(
      "Tencent keeps TKE metrics for 186 days. Use a shorter or later period",
    );
  }

  const all = await listClusters(account, run);
  const clusters = all.filter(
    ({ ClusterId, ClusterName }) =>
      !call.cluster || [ClusterId, ClusterName].includes(call.cluster),
  );
  if (call.cluster && clusters.length === 0) {
    const known = all.map((one) => `${one.ClusterName} (${one.ClusterId})`);
    throw new Error(
      `Unknown cluster "${call.cluster}" on ${account}. Known clusters: ${known.join(", ") || "none"}`,
    );
  }
  if (clusters.length === 0) run.warn(`${account} has no TKE clusters.`);

  const columns = Object.entries(METRICS[by]);
  const names = Object.entries(DIMENSIONS[by]);
  const read = async ({ ClusterId, ClusterName }: Cluster) => {
    const conditions = {
      tke_cluster_instance_id: ClusterId,
      namespace: call.namespace,
      workload_name: call.workload,
      node: call.node,
    };
    let found: Found;
    try {
      found = (await run.tencent({
        action: "monitor.DescribeStatisticData",
        account,
        params: {
          Module: "monitor",
          Namespace: "QCE/TKE2",
          MetricNames: columns.map(([, metric]) => metric),
          // Tencent's pages disagree on "=" or "eq", but both list "in".
          Conditions: Object.entries(conditions)
            .filter(([, value]) => value)
            .map(([Key, value]) => ({ Key, Operator: "in", Value: [value] })),
          Period: interval.seconds,
          StartTime: wib(from),
          EndTime: wib(to),
        },
      })) as Found;
    } catch (error) {
      if (!(error instanceof CallFailed)) throw error;
      // The other clusters are still evidence, so they are kept.
      run.warn(
        `The result is incomplete: cluster ${ClusterName} is missing. ${error.message}`,
      );
      return [];
    }

    type Row = { labels: object; samples: Map<string, Sample[]> };
    const rows = new Map<string, Row>();
    for (const { MetricName, Points } of found.Data ?? []) {
      const column = columns.find(([, metric]) => metric === MetricName)?.[0];
      if (!column) continue;
      for (const { Dimensions, Values } of Points ?? []) {
        const samples = (Values ?? []).flatMap(({ Timestamp, Value }) =>
          Value === null ? [] : [{ time: Timestamp * 1000, value: Value }],
        );
        if (samples.length === 0) continue;
        const labels = Object.fromEntries(
          names.map(([dimension, label]) => [
            label,
            Dimensions.find(({ Name }) => Name === dimension)?.Value ?? null,
          ]),
        );
        const key = JSON.stringify(labels);
        const row = rows.get(key) ?? { labels, samples: new Map() };
        row.samples.set(column, [
          ...(row.samples.get(column) ?? []),
          ...samples,
        ]);
        rows.set(key, row);
      }
    }

    if (rows.size === 0) {
      run.warn(
        `Tencent returned no ${by} metrics for cluster ${ClusterName}. Check the names and the period. This doesn't mean that nothing is wrong.`,
      );
    }
    const missing = columns.filter(
      ([column]) => ![...rows.values()].some((row) => row.samples.has(column)),
    );
    if (rows.size > 0 && missing.length > 0) {
      run.warn(
        `Tencent returned no ${missing.map(([column]) => column).join(", ")} for the ${by}s of cluster ${ClusterName}.`,
      );
    }
    return [...rows.values()].map(({ labels, samples }) => ({
      account,
      cluster: ClusterName,
      ...labels,
      ...Object.assign(
        {},
        ...columns.map(([column]) => {
          const found = samples.get(column);
          return found ? summarise(column, found) : { [column]: null };
        }),
      ),
      // A pod that was replaced stops before the end of the period.
      lastSeen: wib(
        Math.max(...[...samples.values()].flat().map(({ time }) => time)),
      ),
    }));
  };
  const rows = (await Promise.all(clusters.map(read))).flat();
  const size = (row: { memoryMB?: number; memoryPercent?: number }) =>
    (by === "node" ? row.memoryPercent : row.memoryMB) ?? -1;
  return rows.sort((a, b) => size(b) - size(a));
}
