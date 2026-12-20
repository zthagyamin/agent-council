import { arrayMove } from "@dnd-kit/sortable";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { useLocalStorage } from "../../hooks/useLocalStorage";

export const SIDEBAR_FOLDER_THREAD_ORDER_KEY = "t3code:sidebar:folder-thread-order:v1";
export const SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY = "t3code:sidebar:folder-thread-placement:v1";

const folderOrderSchema = Schema.Record(Schema.String, Schema.Array(Schema.String));
const emptyFolderOrder: typeof folderOrderSchema.Type = {};

const folderPlacement = Schema.Struct({
  projectKey: Schema.NonEmptyString,
  section: Schema.Literals(["preview", "history"]),
});
export type SidebarFolderPlacement = typeof folderPlacement.Type;

const folderPlacementRecord = Schema.Record(Schema.String, folderPlacement);
const isFolderPlacement = Schema.is(folderPlacement);
const emptyFolderPlacement: typeof folderPlacementRecord.Type = {};

export const sidebarFolderPlacementSchema = Schema.Unknown.pipe(
  Schema.decodeTo(
    folderPlacementRecord,
    SchemaTransformation.transform({
      decode: (value) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).filter(
            (entry): entry is [string, SidebarFolderPlacement] =>
              parseScopedThreadKey(entry[0]) !== null && isFolderPlacement(entry[1]),
          ),
        );
      },
      encode: (value) => value,
    }),
  ),
);

export function useSidebarFolderThreadOrder() {
  return useLocalStorage(SIDEBAR_FOLDER_THREAD_ORDER_KEY, emptyFolderOrder, folderOrderSchema);
}

export function useSidebarFolderThreadPlacement() {
  return useLocalStorage(
    SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY,
    emptyFolderPlacement,
    sidebarFolderPlacementSchema,
  );
}

export function sidebarFolderOrderKey(
  projectKey: string,
  section: "preview" | "history" | "children",
) {
  return JSON.stringify([projectKey, section]);
}

export function applySidebarFolderOrder<T>(
  items: readonly T[],
  savedKeys: readonly string[] | undefined,
  keyOf: (item: T) => string,
): readonly T[] {
  if (!savedKeys || savedKeys.length < 2 || items.length < 2) return items;

  const itemsByKey = new Map(items.map((item) => [keyOf(item), item]));
  const saved = new Map<string, T>();
  for (const key of savedKeys) {
    const item = itemsByKey.get(key);
    if (item !== undefined) saved.set(key, item);
  }
  if (saved.size < 2) return items;
  const ordered = [...saved.values()];
  let index = 0;
  return items.map((item) => (saved.has(keyOf(item)) ? ordered[index++]! : item));
}

export function moveSidebarFolderThread(
  keys: readonly string[],
  source: string,
  target: string,
): string[] | null {
  const sourceIndex = keys.indexOf(source);
  const targetIndex = keys.indexOf(target);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return null;
  return arrayMove([...keys], sourceIndex, targetIndex);
}

export function insertSidebarFolderThread(
  keys: readonly string[],
  source: string,
  target: string | null,
): string[] {
  const unique = [...new Set(keys)];
  if (target === source || (target !== null && !unique.includes(target))) return unique;
  const ordered = unique.filter((key) => key !== source);
  const index = target === null ? ordered.length : ordered.indexOf(target);
  ordered.splice(index, 0, source);
  return ordered;
}
