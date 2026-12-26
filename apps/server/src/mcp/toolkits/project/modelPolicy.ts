import type { ModelSelection, ServerProviderModel } from "@t3tools/contracts";

// Names and version numbers identify a series, never its successor. Reviewed successor
// order lives here, separate from provider discovery and how much quota is left.
const neon = {
  driver: "antigravity",
  tier: "neon",
  preferredModel: "gemini-4-neon",
  family: "gemini",
} as const;
const astra = {
  driver: "codex",
  tier: "astra",
  preferredModel: "gpt-6.3-astra",
  family: "codex",
} as const;
const opus = {
  driver: "claudeAgent",
  tier: "opus",
  preferredModel: "claude-opus-5-6",
  family: "claude",
} as const;
const helium = { ...neon, tier: "helium", preferredModel: "gemini-helium" } as const;
const hydrogen = { ...neon, tier: "hydrogen", preferredModel: "gemini-4-hydrogen" } as const;
const carbon = { ...neon, tier: "carbon", preferredModel: "gemini-4-carbon" } as const;
export const routes = {
  planning: neon,
  backend: astra,
  engineering: { ...astra, tier: "sol", preferredModel: "gpt-6.2-sol" },
  implementation: helium,
  architecture: carbon,
  product: opus,
  research: neon,
  methods: carbon,
  analysis: carbon,
  statistics: astra,
  experiment: astra,
  paper: opus,
} as const;
export const executors = [helium, hydrogen] as const;
export const reviewers = [opus, neon, astra] as const;
export const specialties = {
  verification: { ...opus, tier: "sonnet", preferredModel: "claude-sonnet" },
  editorial: { ...opus, tier: "fable", preferredModel: "claude-fable" },
} as const;
export type Route =
  | (typeof routes)[keyof typeof routes]
  | typeof hydrogen
  | (typeof specialties)[keyof typeof specialties];
export type PeerRole = keyof typeof routes | "reviewer";
type CatalogEntry = Pick<ServerProviderModel, "slug"> &
  Partial<
    Pick<ServerProviderModel, "isCustom" | "isLegacy" | "capabilities" | "badge" | "isDefault">
  >;

function matchesTier(slug: string, route: Route) {
  switch (route.driver) {
    case "antigravity": {
      const gemini = /^gemini-(?:(\d+)(?:\.\d+)*-)?([a-z]+)$/i.exec(slug);
      return (
        gemini?.[2]?.toLowerCase() === route.tier &&
        (gemini[1] === undefined ? route.tier === "helium" : Number(gemini[1]) >= 4)
      );
    }
    case "codex":
      return /^gpt-\d+(?:\.\d+)*-([a-z]+)$/i.exec(slug)?.[1]?.toLowerCase() === route.tier;
    case "claudeAgent":
      return /^claude-([a-z]+)-\d+(?:-\d+)*$/i.exec(slug)?.[1]?.toLowerCase() === route.tier;
  }
}
export function explicitRoute(slug: string, route: Route, role: PeerRole) {
  return role === "reviewer" && route.driver !== "claudeAgent"
    ? [...Object.values(routes), hydrogen].some(
        (other) => other.driver === route.driver && matchesTier(slug, other),
      )
    : matchesTier(slug, route);
}
const version = (name: string) => name.match(/\d+/g)?.map(Number) ?? [];
function newer(a: string, b: string, preferred: string) {
  const x = version(a),
    y = version(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (y[i] ?? 0) - (x[i] ?? 0);
    if (diff) return diff;
  }
  return Number(b === preferred) - Number(a === preferred) || a.localeCompare(b);
}
export const isProvisional = (entry: CatalogEntry) => entry.badge === "new" && !entry.isDefault;

/** The provider's release badge is a probation signal, never proof of higher quality.
 * Critical work stays on the unflagged series until promotion or matching local evidence. */
export function catalogForTier(
  models: ReadonlyArray<CatalogEntry>,
  route: Route,
  critical = false,
) {
  const staged = (m: CatalogEntry) => Number(critical && isProvisional(m));
  return models
    .filter((m) => !m.isCustom && !m.isLegacy && matchesTier(m.slug, route))
    .sort((a, b) => staged(a) - staged(b) || newer(a.slug, b.slug, route.preferredModel));
}

export function resolveCatalogModelForTier(models: ReadonlyArray<CatalogEntry>, route: Route) {
  return catalogForTier(models, route)[0]?.slug;
}

export function executorOptions(entry: CatalogEntry): ModelSelection["options"] | null {
  const control = entry.capabilities?.optionDescriptors?.find(
    (d) => d.id === "thought_level" || (d.type === "select" && d.role === "reasoning"),
  );
  if (control?.type === "select") {
    const current = control.currentValue ?? control.options.find((o) => o.isDefault)?.id;
    const level =
      current === "low" || current === "medium" || current === "minimal" ? current : "high";
    if (!control.options.some((o) => o.id === level)) return null;
    return [{ id: control.id, value: level }];
  }
  // A bare Helium model can inherit xhigh. Only auto-select it once the client
  // has advertised the level we can safely request. Keep older clients usable.
  return matchesTier(entry.slug, helium) ? null : undefined;
}

export type Workload = "focused" | "migration" | "multi_module";
export function executionWorkload(assignment: {
  readonly writePaths?: readonly string[] | undefined;
}): Workload {
  const paths = (assignment.writePaths ?? []).map((p) => p.replaceAll("\\", "/").toLowerCase());
  if (
    paths.some((p) =>
      /(?:^|\/)(?:migrations?|alembic\/versions|db\/schema)(?:\/|$)|(?:^|\/)schema\.(?:sql|prisma)$/.test(
        p,
      ),
    )
  )
    return "migration";
  const modules = new Set(
    paths.flatMap((p) => p.match(/^(?:apps|packages|services|crates)\/[^/]+(?=\/|$)/)?.[0] ?? []),
  );
  return modules.size >= 3 ? "multi_module" : "focused";
}
export { astra, opus };
