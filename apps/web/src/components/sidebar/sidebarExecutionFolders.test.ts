import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  getSidebarExecutionNativeCounts,
  resolveSidebarExecutionFolders,
  sidebarExecutionFoldersSchema,
} from "./sidebarExecutionFolders";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const thread = (id: string, environmentId = local) => ({ id: ThreadId.make(id), environmentId });
const hash = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const seed = (controller: string, ...children: string[]) => ({
  controllerHash: hash(controller),
  childHashes: children.map(hash),
});

describe("sidebar execution folders", () => {
  it("matches seed hashes and preserves the configured order of execution threads", () => {
    const raw = JSON.stringify([seed("control", "s1", "s2", "s3")]);
    const threads = [thread("s3"), thread("control"), thread("s2"), thread("s1"), thread("other")];
    expect(resolveSidebarExecutionFolders(threads, {}, raw)).toEqual(
      new Map([["local:control", ["local:s1", "local:s2", "local:s3"]]]),
    );
  });

  it("counts unique valid native seed children before their shells are loaded", () => {
    const raw = JSON.stringify([
      {
        controllerHash: hash("control"),
        childHashes: [hash("s1").toUpperCase(), hash("s1"), hash("s2"), hash("control"), "invalid"],
        loadNativeFamily: true,
      },
      seed("ordinary", "s3"),
    ]);
    const threads = [
      thread("control"),
      thread("control", remote),
      thread("ordinary"),
      thread("s1", remote),
    ];
    expect(getSidebarExecutionNativeCounts(threads, {}, raw)).toEqual(
      new Map([
        ["local:control", 2],
        ["remote:control", 2],
      ]),
    );
    expect(resolveSidebarExecutionFolders(threads, {}, raw)).toEqual(
      new Map([
        ["local:control", []],
        ["local:ordinary", []],
        ["remote:control", ["remote:s1"]],
      ]),
    );
  });

  it("retains the native controller when a saved override removes all seeded members", () => {
    const raw = JSON.stringify([{ ...seed("control", "s1", "s2", "s3"), loadNativeFamily: true }]);
    const threads = [thread("control"), thread("control", remote)];
    const saved = { "local:control": [], "remote:control": ["remote:saved"] };
    expect(getSidebarExecutionNativeCounts(threads, saved, raw)).toEqual(
      new Map([
        ["local:control", 0],
        ["remote:control", 1],
      ]),
    );
  });

  it("pairs seed IDs within their own environment", () => {
    const raw = JSON.stringify([seed("control", "s1", "s2")]);
    const threads = [
      thread("control"),
      thread("s1", remote),
      thread("s2"),
      thread("control", remote),
    ];
    expect(resolveSidebarExecutionFolders(threads, {}, raw)).toEqual(
      new Map([
        ["local:control", ["local:s2"]],
        ["remote:control", ["remote:s1"]],
      ]),
    );
  });

  it("honors empty overrides and prefers saved placement over competing seeds", () => {
    const raw = JSON.stringify([seed("control", "s1"), seed("second", "s1", "s2")]);
    const threads = [thread("control"), thread("second"), thread("s1"), thread("s2")];
    const saved = { "local:control": [], "local:third": ["local:s1"] };
    expect(resolveSidebarExecutionFolders(threads, saved, raw)).toEqual(
      new Map([
        ["local:control", []],
        ["local:second", ["local:s2"]],
        ["local:third", ["local:s1"]],
      ]),
    );
  });

  it("keeps unloaded saved thread keys and rejects self, duplicate and nested assignments", () => {
    const saved = {
      "local:control": [
        "local:control",
        "local:other-control",
        "remote:unloaded",
        "remote:unloaded",
      ],
      "local:other-control": ["remote:unloaded", "local:unloaded-with-colons:x"],
    };
    expect(resolveSidebarExecutionFolders([], saved, "")).toEqual(
      new Map([
        ["local:control", ["remote:unloaded"]],
        ["local:other-control", ["local:unloaded-with-colons:x"]],
      ]),
    );
  });

  it("recovers valid settings from corrupt storage and tolerates corrupt seed JSON", () => {
    const saved = Schema.decodeSync(sidebarExecutionFoldersSchema)({
      "local:control": ["local:worker", "local:control", "bad", 4, null],
      "local:empty": [],
      "local:broken": false,
      unscoped: ["local:worker"],
    });
    expect(saved).toEqual({ "local:control": ["local:worker"], "local:empty": [] });
    expect(Schema.encodeSync(sidebarExecutionFoldersSchema)(saved)).toEqual(saved);
    expect(resolveSidebarExecutionFolders([], saved, "{invalid")).toEqual(
      new Map([
        ["local:control", ["local:worker"]],
        ["local:empty", []],
      ]),
    );
  });
});
