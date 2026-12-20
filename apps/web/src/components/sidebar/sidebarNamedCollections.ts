import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

export interface SidebarNamedCollection {
  readonly name: string;
  readonly sourceProject: string;
  readonly threadHashes: ReadonlySet<string>;
}

const EMPTY_COLLECTIONS: readonly SidebarNamedCollection[] = [];
const threadHashByShell = new WeakMap<{ readonly id: string }, string>();

export function readSidebarNamedCollections(
  raw: string | undefined,
): readonly SidebarNamedCollection[] {
  if (!raw) return EMPTY_COLLECTIONS;
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return EMPTY_COLLECTIONS;
  }
  if (!Array.isArray(input)) return EMPTY_COLLECTIONS;

  const collections: SidebarNamedCollection[] = [];
  const names = new Set<string>();
  for (const entry of input as unknown[]) {
    if (entry === null || typeof entry !== "object") continue;
    const { name, sourceProject, threadHashes } = entry as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      typeof sourceProject !== "string" ||
      !Array.isArray(threadHashes)
    ) {
      continue;
    }
    const label = name.trim();
    const source = sourceProject.trim();
    if (!label || !source || names.has(label)) continue;

    const hashes = new Set<string>();
    for (const hash of threadHashes as unknown[]) {
      if (typeof hash === "string" && /^[a-f\d]{64}$/i.test(hash)) {
        hashes.add(hash.toLowerCase());
      }
    }
    if (hashes.size === 0) continue;
    names.add(label);
    collections.push({ name: label, sourceProject: source, threadHashes: hashes });
  }
  return collections;
}

export function sidebarCollectionContains(
  collection: SidebarNamedCollection,
  thread: { readonly id: string },
): boolean {
  let hash = threadHashByShell.get(thread);
  if (hash === undefined) {
    hash = bytesToHex(sha256(utf8ToBytes(thread.id)));
    threadHashByShell.set(thread, hash);
  }
  return collection.threadHashes.has(hash);
}

export const sidebarNamedCollections = readSidebarNamedCollections(
  import.meta.env?.VITE_T3_SIDEBAR_COLLECTIONS,
);
