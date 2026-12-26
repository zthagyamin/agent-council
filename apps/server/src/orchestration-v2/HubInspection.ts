/** Shared coordinator hub local file and search inspection budget across Claude and ACP/Gemini. */

/** A hub opens the evidence a decision rests on, in passages. Whole long files are for executors. */
export const HUB_READ_MAX_BYTES = 80_000;
export const HUB_READ_MAX_LINES = 400;
/** Per-turn spot-check budget for non-ledger/non-memory Read/Grep/Glob calls to keep hub context light. */
export const HUB_TURN_MAX_INSPECT_CALLS = 6;
export const HUB_TURN_MAX_READ_BYTES = 48_000;
export const HUB_ESTIMATED_BYTES_PER_LINE = 120;
export const HUB_SEARCH_ESTIMATED_BYTES = 4_000;
export const HUB_UNKNOWN_READ_ESTIMATED_BYTES = 8_000;

/** Its size on disk says nothing about the context it takes; the tool itself limits PDF pages. */
export const NOT_READ_AS_TEXT = /\.(png|jpe?g|gif|webp|pdf)$/i;

export type HubInspectTool = "Read" | "Grep" | "Glob";

export const HUB_INSPECT_TOOLS: ReadonlySet<string> = new Set<HubInspectTool>([
  "Read",
  "Grep",
  "Glob",
]);

export interface HubTurnInspectionCharge {
  preChargedBytes: number;
  actualBytes?: number;
  readonly exempt: boolean;
  readonly tool: HubInspectTool;
  readonly normalizedPath?: string;
}

export interface HubTurnInspectionBudget {
  calls: number;
  readBytes: number;
  readonly seenCallIds: Set<string>;
  readonly chargesByCallId: Map<string, HubTurnInspectionCharge>;
}

export function makeHubTurnInspectionBudget(): HubTurnInspectionBudget {
  return {
    calls: 0,
    readBytes: 0,
    seenCallIds: new Set(),
    chargesByCallId: new Map(),
  };
}

export interface HubTurnInspectionTracker {
  forTurn: (turnKey?: string | null) => HubTurnInspectionBudget;
  reset: () => void;
}

/** Tracks per-turn inspection budget and resets whenever the active turn key changes. */
export function makeHubTurnInspectionTracker(): HubTurnInspectionTracker {
  let activeTurnKey: string | null | undefined;
  let budget = makeHubTurnInspectionBudget();
  return {
    forTurn(turnKey?: string | null) {
      const resolvedKey = turnKey ?? "__idle__";
      if (activeTurnKey !== resolvedKey) {
        activeTurnKey = resolvedKey;
        budget = makeHubTurnInspectionBudget();
      }
      return budget;
    },
    reset() {
      activeTurnKey = undefined;
      budget = makeHubTurnInspectionBudget();
    },
  };
}

function stripWindowsExtendedPrefix(raw: string): string {
  const forward = raw.replaceAll("\\", "/");
  if (/^\/\/\?\/UNC\//i.test(forward)) {
    return `//${forward.slice(8)}`;
  }
  if (/^\/\/\?\//i.test(forward)) {
    return forward.slice(4);
  }
  return forward;
}

/**
 * Lexical Windows/POSIX path resolution supporting drive letters, UNC shares, `\\?\`,
 * repeated separators, `.` / `..`, and resolving relative paths against `cwd`.
 */
export function resolveHubInspectPath(inputPath: string, cwd?: string | null): string {
  let forward = stripWindowsExtendedPrefix(inputPath.trim());
  const isDrive = /^[A-Za-z]:\//.test(forward) || /^[A-Za-z]:$/.test(forward);
  const isUnc = forward.startsWith("//");
  const isRoot = forward.startsWith("/");
  if (!isDrive && !isUnc && !isRoot && cwd !== undefined && cwd !== null && cwd.trim().length > 0) {
    const base = stripWindowsExtendedPrefix(cwd.trim()).replace(/\/+$/, "");
    forward = base.length > 0 ? `${base}/${forward}` : forward;
  }

  let rootPrefix = "";
  let rest = forward;
  if (/^[A-Za-z]:(?:\/|$)/.test(rest)) {
    rootPrefix = `${rest.slice(0, 2)}/`;
    rest = rest.slice(2).replace(/^\/+/, "");
  } else if (rest.startsWith("//")) {
    const parts = rest
      .slice(2)
      .split("/")
      .filter((part) => part.length > 0);
    if (parts.length >= 2) {
      rootPrefix = `//${parts[0]}/${parts[1]}/`;
      rest = parts.slice(2).join("/");
    } else {
      rootPrefix = "//";
      rest = parts.join("/");
    }
  } else if (rest.startsWith("/")) {
    rootPrefix = "/";
    rest = rest.replace(/^\/+/, "");
  }

  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && (rootPrefix !== "" || stack.at(-1) !== "..")) {
        stack.pop();
      } else if (rootPrefix === "") {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }

  const joined = `${rootPrefix}${stack.join("/")}`;
  if (joined.length > rootPrefix.length && joined.endsWith("/")) {
    return joined.slice(0, -1);
  }
  return joined;
}

/** Canonical lowercase path for Windows-compatible prefix and equality checks. */
export function normalizeHubComparePath(inputPath: string, cwd?: string | null): string {
  return resolveHubInspectPath(inputPath, cwd).toLowerCase();
}

function normalizedParentDir(normalPath: string): string {
  const slash = normalPath.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0) return "/";
  if (slash === 2 && /^[a-z]:/i.test(normalPath)) return normalPath.slice(0, 3);
  return normalPath.slice(0, slash);
}

/** Whether `path` is inside (or equal to) the hub's ledger folder. */
export function hubPathInLedgerFolder(ledger: string, path: string, cwd?: string | null): boolean {
  const ledgerDir = normalizedParentDir(normalizeHubComparePath(ledger, cwd));
  if (ledgerDir.length === 0) return false;
  const ledgerPrefix = ledgerDir.endsWith("/") ? ledgerDir : `${ledgerDir}/`;
  const normal = normalizeHubComparePath(path, cwd);
  return normal === ledgerDir || normal.startsWith(ledgerPrefix);
}

/** Directory containing `ledger` (preserves original path separators/casing without `node:path`). */
export function hubLedgerDir(ledger: string): string {
  const slash = Math.max(ledger.lastIndexOf("/"), ledger.lastIndexOf("\\"));
  if (slash <= 0) return ledger;
  if (slash === 2 && /^[A-Za-z]:/.test(ledger)) return ledger.slice(0, 3);
  return ledger.slice(0, slash);
}

/** Whether `path` is a `.md` file inside the hub's ledger folder. */
export function hubAllowsLedgerMarkdown(
  ledger: string,
  path: string,
  cwd?: string | null,
): boolean {
  const normal = normalizeHubComparePath(path, cwd);
  const ledgerDir = normalizedParentDir(normalizeHubComparePath(ledger, cwd));
  return (
    ledgerDir.length > 0 &&
    normal !== ledgerDir &&
    hubPathInLedgerFolder(ledger, path, cwd) &&
    /\.md$/i.test(normal)
  );
}

/** Whether a resolved path is inside `<memoryRoot>/<projectSlug>/memory/`. */
export function isHubMemoryPath(
  path: string,
  memoryRoots?: ReadonlyArray<string>,
  cwd?: string | null,
): boolean {
  if (!memoryRoots?.length) return false;
  const normal = normalizeHubComparePath(path, cwd);
  return memoryRoots.some((root) => {
    const resolvedRoot = normalizeHubComparePath(root, cwd);
    const prefix = resolvedRoot.endsWith("/") ? resolvedRoot : `${resolvedRoot}/`;
    if (!normal.startsWith(prefix)) return false;
    const relative = normal.slice(prefix.length);
    const slash = relative.indexOf("/");
    if (slash <= 0) return false;
    const afterSlug = relative.slice(slash + 1);
    return afterSlug === "memory" || afterSlug.startsWith("memory/");
  });
}

/** Whether a resolved path is a `.md` file inside `<memoryRoot>/<projectSlug>/memory/`. */
export function isHubMemoryMarkdown(
  path: string,
  memoryRoots?: ReadonlyArray<string>,
  cwd?: string | null,
): boolean {
  return /\.md$/i.test(path.trim()) && isHubMemoryPath(path, memoryRoots, cwd);
}

export function effectiveHubReadBytes(bytes: number | undefined, limit: unknown): number {
  const hasBoundedLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit > 0 && limit <= HUB_READ_MAX_LINES;
  if (bytes !== undefined) {
    if (bytes <= 0) return 0;
    return hasBoundedLimit
      ? Math.min(bytes, Math.max(1, Math.floor(limit)) * HUB_ESTIMATED_BYTES_PER_LINE)
      : bytes;
  }
  return hasBoundedLimit
    ? Math.max(1, Math.floor(limit)) * HUB_ESTIMATED_BYTES_PER_LINE
    : HUB_UNKNOWN_READ_ESTIMATED_BYTES;
}

export function effectiveHubSearchBytes(bytes: number | undefined): number {
  if (bytes !== undefined && Number.isFinite(bytes) && bytes >= 0) {
    return Math.floor(bytes);
  }
  return HUB_SEARCH_ESTIMATED_BYTES;
}

export interface HubInspectCall {
  readonly tool: string;
  readonly path?: string | undefined;
  readonly cwd?: string | null | undefined;
  readonly bytes?: number | undefined;
  readonly limit?: unknown;
  readonly memoryRoots?: ReadonlyArray<string> | undefined;
  readonly callId?: string | undefined;
  readonly turnBudget?: HubTurnInspectionBudget | undefined;
  readonly preview?: boolean | undefined;
}

/**
 * Shared coordinator hub inspection check (Read/Grep/Glob):
 * enforces single-read 80 KB / 400 line ceiling plus per-turn 6-call and 48 KB cumulative text
 * budget with ledger/memory/image/PDF exemptions and callId idempotency.
 */
export function hubInspectionDenial(
  hub: { readonly ledger: string },
  call: HubInspectCall,
): string | undefined {
  if (!HUB_INSPECT_TOOLS.has(call.tool)) return undefined;
  const resolvedPath =
    call.path !== undefined ? resolveHubInspectPath(call.path, call.cwd) : undefined;
  const isMediaRead =
    call.tool === "Read" && NOT_READ_AS_TEXT.test(resolvedPath ?? call.path ?? "");
  const hasBoundedLimit =
    typeof call.limit === "number" &&
    Number.isFinite(call.limit) &&
    call.limit > 0 &&
    call.limit <= HUB_READ_MAX_LINES;

  if (
    call.tool === "Read" &&
    !isMediaRead &&
    (call.bytes ?? 0) > HUB_READ_MAX_BYTES &&
    !hasBoundedLimit
  ) {
    return `This file is over 80 KB. Coordinators can still read it in passages: call Read again with offset and limit (at most ${HUB_READ_MAX_LINES} lines), search it with Grep, or ask an executor to summarize/recompute from it.`;
  }

  const budget = call.turnBudget;
  if (budget === undefined) return undefined;

  const isExempt =
    isMediaRead ||
    (resolvedPath !== undefined &&
      (hubPathInLedgerFolder(hub.ledger, resolvedPath, call.cwd) ||
        isHubMemoryPath(resolvedPath, call.memoryRoots, call.cwd)));

  if (call.callId !== undefined && budget.seenCallIds.has(call.callId)) {
    return undefined;
  }

  const normalizedPath =
    resolvedPath !== undefined ? normalizeHubComparePath(resolvedPath, call.cwd) : undefined;

  if (isExempt) {
    if (!call.preview && call.callId !== undefined) {
      budget.seenCallIds.add(call.callId);
      budget.chargesByCallId.set(call.callId, {
        preChargedBytes: 0,
        actualBytes: 0,
        exempt: true,
        tool: call.tool as HubInspectTool,
        ...(normalizedPath === undefined ? {} : { normalizedPath }),
      });
    }
    return undefined;
  }

  if (budget.calls >= HUB_TURN_MAX_INSPECT_CALLS) {
    return `Coordinator per-turn inspection budget reached (${HUB_TURN_MAX_INSPECT_CALLS} non-ledger Read/Grep/Glob calls). Do not scan directories or read raw files yourself. Delegate search/verification to an eligible \`research\` or \`analysis\` executor via t3_thread_launch (collaboration) and ask for a ~1500-char standalone summary. Ledger files remain exempt.`;
  }

  const chargedBytes =
    call.tool === "Read"
      ? effectiveHubReadBytes(call.bytes, call.limit)
      : effectiveHubSearchBytes(call.bytes);

  if (chargedBytes > 0 && budget.readBytes + chargedBytes > HUB_TURN_MAX_READ_BYTES) {
    return budget.readBytes === 0
      ? `This file would exceed the coordinator per-turn read budget (${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB). Read only a short passage with Read(offset, limit <= 250), or delegate bulk reading/recomputation to an eligible \`research\` or \`analysis\` executor via t3_thread_launch (collaboration).`
      : `Coordinator per-turn read budget reached (${Math.round(budget.readBytes / 1024)}/${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB of non-ledger text). Stop reading raw files yourself. Delegate scanning or recomputation to an eligible \`research\` or \`analysis\` executor via t3_thread_launch (collaboration) and ask for a ~1500-char summary.`;
  }

  if (!call.preview) {
    budget.calls += 1;
    budget.readBytes += chargedBytes;
    if (call.callId !== undefined) {
      budget.seenCallIds.add(call.callId);
      budget.chargesByCallId.set(call.callId, {
        preChargedBytes: chargedBytes,
        exempt: false,
        tool: call.tool as HubInspectTool,
        ...(normalizedPath === undefined ? {} : { normalizedPath }),
      });
    }
  }
  return undefined;
}

/** Reconciles actual UTF-8 output bytes back into the turn budget (idempotent per callId). */
export function reconcileHubTurnInspection(
  budget: HubTurnInspectionBudget,
  input: {
    readonly callId: string;
    readonly tool: HubInspectTool;
    readonly actualBytes: number;
    readonly exempt?: boolean | undefined;
    readonly countCallIfUnseen?: boolean | undefined;
    readonly path?: string | undefined;
    readonly cwd?: string | null | undefined;
  },
): void {
  const normalizedBytes =
    Number.isFinite(input.actualBytes) && input.actualBytes > 0 ? Math.floor(input.actualBytes) : 0;
  const existing = budget.chargesByCallId.get(input.callId);
  if (input.exempt) {
    if (existing === undefined) {
      budget.seenCallIds.add(input.callId);
      budget.chargesByCallId.set(input.callId, {
        preChargedBytes: 0,
        actualBytes: 0,
        exempt: true,
        tool: input.tool,
      });
    }
    return;
  }
  if (existing !== undefined) {
    if (existing.exempt) return;
    if (existing.actualBytes === undefined) {
      budget.readBytes = Math.max(0, budget.readBytes - existing.preChargedBytes + normalizedBytes);
      existing.actualBytes = normalizedBytes;
    } else if (normalizedBytes > existing.actualBytes) {
      budget.readBytes += normalizedBytes - existing.actualBytes;
      existing.actualBytes = normalizedBytes;
    }
    return;
  }
  if (input.countCallIfUnseen) {
    const normalizedPath =
      input.path !== undefined ? normalizeHubComparePath(input.path, input.cwd) : undefined;
    budget.calls += 1;
    budget.readBytes += normalizedBytes;
    budget.seenCallIds.add(input.callId);
    budget.chargesByCallId.set(input.callId, {
      preChargedBytes: 0,
      actualBytes: normalizedBytes,
      exempt: false,
      tool: input.tool,
      ...(normalizedPath === undefined ? {} : { normalizedPath }),
    });
  }
}

/**
 * Enforces coordinator per-turn budget on client-served `fs/read_text_file` before returning text.
 * Pairs with any prior unreconciled permission charge for the same path so a single operation is
 * not double-counted across `request_permission` and `fs/read_text_file`, while rejecting
 * long-line or over-budget payloads before delivery.
 */
export function enforceHubClientTextRead(
  hub: { readonly ledger: string },
  budget: HubTurnInspectionBudget,
  input: {
    readonly path: string;
    readonly cwd?: string | null | undefined;
    readonly memoryRoots?: ReadonlyArray<string> | undefined;
    readonly actualBytes: number;
  },
): string | undefined {
  const normalizedPath = normalizeHubComparePath(input.path, input.cwd);
  const isExempt =
    NOT_READ_AS_TEXT.test(normalizedPath) ||
    hubPathInLedgerFolder(hub.ledger, normalizedPath, input.cwd) ||
    isHubMemoryPath(normalizedPath, input.memoryRoots, input.cwd);
  if (isExempt) return undefined;

  let matched: HubTurnInspectionCharge | undefined;
  for (const charge of budget.chargesByCallId.values()) {
    if (
      !charge.exempt &&
      charge.tool === "Read" &&
      charge.actualBytes === undefined &&
      charge.normalizedPath === normalizedPath
    ) {
      matched = charge;
      break;
    }
  }

  const actualBytes =
    Number.isFinite(input.actualBytes) && input.actualBytes > 0 ? Math.floor(input.actualBytes) : 0;
  const baseBytes = Math.max(0, budget.readBytes - (matched?.preChargedBytes ?? 0));

  if (matched === undefined && budget.calls >= HUB_TURN_MAX_INSPECT_CALLS) {
    return `Coordinator per-turn inspection budget reached (${HUB_TURN_MAX_INSPECT_CALLS} non-ledger Read/Grep/Glob calls). Delegate directory scans or heavy file inspection via t3_thread_launch (collaboration).`;
  }

  if (baseBytes + actualBytes > HUB_TURN_MAX_READ_BYTES) {
    // Undo pre-charge for a refused client read so remaining small spot-checks stay accurate.
    if (matched !== undefined) {
      budget.readBytes = baseBytes;
      matched.actualBytes = 0;
    }
    return `This read returns ${actualBytes.toLocaleString("en-US")} bytes and would exceed the coordinator per-turn read budget (${HUB_TURN_MAX_READ_BYTES.toLocaleString("en-US")} bytes). Use a tighter passage or delegate to an executor via t3_thread_launch.`;
  }

  if (matched !== undefined) {
    budget.readBytes = baseBytes + actualBytes;
    matched.actualBytes = actualBytes;
  } else {
    const synthId = `acp-client-read:${budget.chargesByCallId.size + 1}`;
    budget.calls += 1;
    budget.readBytes += actualBytes;
    budget.seenCallIds.add(synthId);
    budget.chargesByCallId.set(synthId, {
      preChargedBytes: 0,
      actualBytes,
      exempt: false,
      tool: "Read",
      normalizedPath,
    });
  }
  return undefined;
}
