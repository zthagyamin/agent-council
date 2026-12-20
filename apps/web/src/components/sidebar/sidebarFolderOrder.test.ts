import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  applySidebarFolderOrder,
  insertSidebarFolderThread,
  moveSidebarFolderThread,
  sidebarFolderPlacementSchema,
} from "./sidebarFolderOrder";

describe("sidebar folder order", () => {
  const keyOf = (key: string) => key;

  it("keeps new and temporarily promoted rows in their automatic slots", () => {
    expect(
      applySidebarFolderOrder(["new", "a", "working", "b", "c"], ["c", "b", "a"], keyOf),
    ).toEqual(["new", "c", "working", "b", "a"]);
  });

  it("ignores removed and duplicate saved rows", () => {
    expect(applySidebarFolderOrder(["a", "b"], ["removed", "b", "b", "a"], keyOf)).toEqual([
      "b",
      "a",
    ]);
  });

  it("moves a row only if both IDs belong to the same folder", () => {
    const keys = ["a", "b", "c"];
    expect(moveSidebarFolderThread(keys, "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveSidebarFolderThread(keys, "a", "c")).toEqual(["b", "c", "a"]);
    expect(moveSidebarFolderThread(keys, "a", "outside")).toBeNull();
    expect(moveSidebarFolderThread(keys, "a", "a")).toBeNull();
  });

  it("inserts before a valid target or appends to an empty or existing folder", () => {
    expect(insertSidebarFolderThread(["a", "b"], "c", "b")).toEqual(["a", "c", "b"]);
    expect(insertSidebarFolderThread(["a", "b"], "c", null)).toEqual(["a", "b", "c"]);
    expect(insertSidebarFolderThread([], "c", null)).toEqual(["c"]);
  });

  it("keeps the source unique and small repeated drops idempotent", () => {
    const inserted = insertSidebarFolderThread(["a", "c", "b", "c"], "c", "a");
    expect(inserted).toEqual(["c", "a", "b"]);
    expect(insertSidebarFolderThread(inserted, "c", "a")).toEqual(inserted);
    expect(insertSidebarFolderThread(["a", "b"], "a", "a")).toEqual(["a", "b"]);
    expect(insertSidebarFolderThread(["a", "b"], "c", "removed")).toEqual(["a", "b"]);
  });
});

describe("sidebar folder placements", () => {
  const decode = Schema.decodeUnknownSync(sidebarFolderPlacementSchema);

  it("preserves valid scoped placements when individual saved entries are corrupt", () => {
    const valid = { "local:thread": { projectKey: "project", section: "history" } };
    expect(
      decode({
        ...valid,
        "local:no-project": { projectKey: "", section: "preview" },
        "local:wrong-section": { projectKey: "project", section: "children" },
        "local:old-value": "project",
        unscoped: { projectKey: "project", section: "preview" },
      }),
    ).toEqual(valid);
    expect(decode(null)).toEqual({});
    expect(decode([])).toEqual({});
    expect(Schema.encodeSync(sidebarFolderPlacementSchema)(decode(valid))).toEqual(valid);
  });
});
