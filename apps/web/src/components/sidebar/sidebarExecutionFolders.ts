import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { useLocalStorage } from "../../hooks/useLocalStorage";

export const SIDEBAR_EXECUTION_FOLDERS_KEY = "t3code:sidebar:execution-folders:v1";

const executionFolderRecord = Schema.Record(Schema.String, Schema.Array(Schema.String));
export type SidebarExecutionFolderSettings = typeof executionFolderRecord.Type;
const emptyExecutionFolders: SidebarExecutionFolderSettings = {};

function sanitizeExecutionFolders(value: unknown): SidebarExecutionFolderSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return emptyExecutionFolders;
  }

  const folders = Object.entries(value).flatMap(([controller, children]) => {
    if (parseScopedThreadKey(controller) === null || !Array.isArray(children)) return [];
    const keys = new Set(
      children.filter(
        (key): key is string =>
          typeof key === "string" && key !== controller && parseScopedThreadKey(key) !== null,
      ),
    );
    return [[controller, [...keys]] as const];
  });
  return Object.fromEntries(folders);
}

export const sidebarExecutionFoldersSchema = Schema.Unknown.pipe(
  Schema.decodeTo(
    executionFolderRecord,
    SchemaTransformation.transform({
      decode: sanitizeExecutionFolders,
      encode: (value): unknown => value,
    }),
  ),
);

export function useSidebarExecutionFolders() {
  return useLocalStorage(
    SIDEBAR_EXECUTION_FOLDERS_KEY,
    emptyExecutionFolders,
    sidebarExecutionFoldersSchema,
  );
}

interface ExecutionFolderSeed {
  readonly controllerHash: string;
  readonly childHashes: readonly string[];
  readonly loadNativeFamily: boolean;
}

function isThreadHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{64}$/i.test(value);
}

function readExecutionFolderSeeds(raw: string | undefined): readonly ExecutionFolderSeed[] {
  if (!raw) return [];
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];

  return entries.flatMap((entry: unknown) => {
    if (entry === null || typeof entry !== "object") return [];
    const { controllerHash, childHashes, loadNativeFamily } = entry as Record<string, unknown>;
    if (!isThreadHash(controllerHash) || !Array.isArray(childHashes)) return [];
    const normalizedControllerHash = controllerHash.toLowerCase();
    return [
      {
        controllerHash: normalizedControllerHash,
        childHashes: [
          ...new Set(
            childHashes
              .filter(isThreadHash)
              .map((hash) => hash.toLowerCase())
              .filter((hash) => hash !== normalizedControllerHash),
          ),
        ],
        loadNativeFamily: loadNativeFamily === true,
      },
    ];
  });
}

type ExecutionThread = { readonly id: ThreadId; readonly environmentId: EnvironmentId };

const configuredExecutionSeeds = readExecutionFolderSeeds(
  import.meta.env?.VITE_T3_SIDEBAR_EXECUTION_GROUPS,
);
const emptyResolvedExecutionFolders: ReadonlyMap<string, readonly string[]> = new Map();
const emptyNativeCounts: ReadonlyMap<string, number> = new Map();
const executionHashByThread = new WeakMap<ExecutionThread, string>();

function matchExecutionFolderSeeds(
  threads: readonly ExecutionThread[],
  seeds: readonly ExecutionFolderSeed[],
) {
  const folders = new Map<
    string,
    { readonly seed: ExecutionFolderSeed; readonly byHash: ReadonlyMap<string, string> }
  >();
  if (seeds.length === 0) return folders;

  const threadsByEnvironment = new Map<EnvironmentId, Map<string, string>>();
  for (const thread of threads) {
    let hash = executionHashByThread.get(thread);
    if (hash === undefined) {
      hash = bytesToHex(sha256(utf8ToBytes(thread.id)));
      executionHashByThread.set(thread, hash);
    }
    let byHash = threadsByEnvironment.get(thread.environmentId);
    if (byHash === undefined) {
      byHash = new Map();
      threadsByEnvironment.set(thread.environmentId, byHash);
    }
    byHash.set(hash, scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
  }

  for (const byHash of threadsByEnvironment.values()) {
    for (const seed of seeds) {
      const controller = byHash.get(seed.controllerHash);
      if (controller === undefined || folders.has(controller)) continue;
      folders.set(controller, { seed, byHash });
    }
  }
  return folders;
}

export function getSidebarExecutionNativeCounts(
  threads: readonly ExecutionThread[],
  saved: SidebarExecutionFolderSettings,
  raw?: string,
): ReadonlyMap<string, number> {
  const seeds = raw === undefined ? configuredExecutionSeeds : readExecutionFolderSeeds(raw);
  if (!seeds.some((seed) => seed.loadNativeFamily)) return emptyNativeCounts;

  const preferred = sanitizeExecutionFolders(saved);
  const counts = new Map<string, number>();
  for (const [controller, { seed }] of matchExecutionFolderSeeds(threads, seeds)) {
    if (seed.loadNativeFamily) {
      counts.set(controller, preferred[controller]?.length ?? seed.childHashes.length);
    }
  }
  return counts;
}

export function resolveSidebarExecutionFolders(
  threads: readonly ExecutionThread[],
  saved: SidebarExecutionFolderSettings,
  raw?: string,
): ReadonlyMap<string, readonly string[]> {
  const seeds = raw === undefined ? configuredExecutionSeeds : readExecutionFolderSeeds(raw);
  const preferred = Object.entries(sanitizeExecutionFolders(saved));
  if (seeds.length === 0 && preferred.length === 0) return emptyResolvedExecutionFolders;

  const defaults = matchExecutionFolderSeeds(threads, seeds);
  const controllers = new Set([...defaults.keys(), ...preferred.map(([controller]) => controller)]);
  const defaultsWithChildren = [...defaults].map(([controller, { seed, byHash }]) => {
    const children = seed.childHashes.flatMap((hash) => {
      const child = byHash.get(hash);
      return child === undefined ? [] : [child];
    });
    return [controller, children] as const;
  });
  const assigned = new Set<string>();
  const folders = new Map<string, readonly string[]>();

  // A saved assignment claims its child before any configured default.
  for (const [controller, children] of [...preferred, ...defaultsWithChildren]) {
    if (folders.has(controller)) continue;
    folders.set(
      controller,
      children.filter((child) => {
        if (controllers.has(child) || assigned.has(child)) return false;
        assigned.add(child);
        return true;
      }),
    );
  }
  return folders;
}
