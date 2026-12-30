// Finds allowed actions, so that the tool description needn't explain them all.
import allowlist from "./allowlist.json";

/** Words that a question uses, but Tencent's own descriptions don't. */
const PRODUCTS: Record<string, string> = {
  apm: "application performance traces slow requests response time",
  cls: "logs",
  monitor: "metrics monitoring memory cpu",
  tke: "kubernetes k8s",
};
const MAX_SHOWN = 3;

type Schema = {
  type: string;
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
};

/** Without a plural s, so that "nodes" finds "node". */
const wordsOf = (text: string) =>
  (text.toLowerCase().match(/[a-z\d]{2,}/g) ?? []).map((word) =>
    word.length > 3 ? word.replace(/s$/, "") : word,
  );

/** One line for each parameter. A * marks a required one. */
function paramLines({ properties = {}, required }: Schema, indent = "  ") {
  return Object.entries(properties).flatMap(([name, param]): string[] => {
    const value = param.items ?? param;
    const type = param.items ? `list of ${value.type}` : value.type;
    const star = required?.includes(name) ? "*" : "";
    const about = param.description ? `: ${param.description}` : "";
    return [
      `${indent}${name}${star} (${type})${about}`,
      ...paramLines(value, `${indent}  `),
    ];
  });
}

const CATALOG = Object.entries(allowlist).map(
  ([action, { description, params }]) => {
    const product = PRODUCTS[action.split(".")[0] ?? ""] ?? "";
    return {
      action,
      name: `${action} ${product}`.toLowerCase(),
      // Only the first sentence, because the rest is usage notes.
      text: (description.split(". ")[0] ?? "").toLowerCase(),
      shown: [`${action}: ${description}`, ...paramLines(params)].join("\n"),
    };
  },
);

/** The best matches with their parameters, and the names of all the others. */
export function searchActions(query: string) {
  const scores = new Map<string, number>();
  for (const word of new Set(wordsOf(query))) {
    const matches = CATALOG.filter(
      ({ name, text }) => name.includes(word) || text.includes(word),
    );
    // A word that fits few actions says more than one that fits most, and a
    // word in the name says more than one in the description.
    for (const { action, name } of matches) {
      const weight = (name.includes(word) ? 2 : 1) / matches.length;
      scores.set(action, (scores.get(action) ?? 0) + weight);
    }
  }
  const best = Math.max(...scores.values());
  const found = CATALOG.map((entry) => ({
    ...entry,
    score: scores.get(entry.action) ?? 0,
  }))
    .filter(({ score }) => score > 0 && score >= best / 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SHOWN);
  const others = CATALOG.filter(
    ({ action }) => !found.some((entry) => entry.action === action),
  ).map(({ action }) => action);
  return [
    ...(found.length
      ? found.map(({ shown }) => shown)
      : [`No allowed action matches "${query}".`]),
    ...(others.length ? [`Other allowed actions: ${others.join(", ")}`] : []),
  ].join("\n\n");
}
