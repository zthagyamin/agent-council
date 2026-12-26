import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../../../serverSettings.ts";
import { addBranch, branchRequest } from "./hubLaunch.ts";

const ROOT = ThreadId.make("mcp:launch:root");
const run = <A, E>(
  test: (folder: string) => Effect.Effect<A, E, ServerSettings.ServerSettingsService | Path.Path>,
) =>
  Effect.gen(function* () {
    const folder = (yield* Path.Path).resolve("hub-test");
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      collaboration: {
        hubs: { [ROOT]: { ledger: `${folder}/root/ledger.md`, scripts: ["C:/kb/event.ps1"] } },
      },
    });
    return yield* test(folder);
  }).pipe(Effect.provide(Layer.merge(ServerSettings.layerTest(), NodeServices.layer)));

const ask = (ledger: string) => ({
  branch: { ledger },
  message: "Own the data line",
  clientRequestId: "branch-1",
});

it.effect("makes a branch of the root, listed before its first turn", () =>
  run((folder) =>
    Effect.gen(function* () {
      const branch = yield* branchRequest(ask(`${folder}/data/ledger.md`), ROOT);
      const id = ThreadId.make("mcp:launch:data");
      yield* addBranch(id, branch!);
      const { hubs } = (yield* (yield* ServerSettings.ServerSettingsService).getSettings)
        .collaboration;
      assert.equal(hubs[id]?.parent, ROOT);
      assert.isString(hubs[id]?.since);
      assert.deepEqual(hubs[id]?.scripts, ["C:/kb/event.ps1"]);
      assert.isDefined(hubs[ROOT]);
      // A retried launch changes nothing, and a second branch needs a ledger folder of its own.
      yield* addBranch(id, branch!);
      const error = yield* addBranch(ThreadId.make("mcp:launch:other"), branch!).pipe(Effect.flip);
      assert.include(error.message, "ledger in that folder");
      const nested = yield* branchRequest(ask(`${folder}/deeper/ledger.md`), id).pipe(Effect.flip);
      assert.include(nested.message, "not further branches");
    }),
  ),
);

it.effect("stops at three branches", () =>
  run((folder) =>
    Effect.gen(function* () {
      for (const name of ["a", "b", "c"]) {
        const branch = yield* branchRequest(ask(`${folder}/${name}/ledger.md`), ROOT);
        yield* addBranch(ThreadId.make(`mcp:launch:${name}`), branch!);
      }
      const error = yield* branchRequest(ask(`${folder}/d/ledger.md`), ROOT).pipe(Effect.flip);
      assert.include(error.message, "at most 3 branches");
    }),
  ),
);

it.effect("refuses a plain chat from a coordinator, and a branch from anyone else", () =>
  run((folder) =>
    Effect.gen(function* () {
      const plain = { message: "Do it", clientRequestId: "one" };
      assert.include(
        (yield* branchRequest(plain, ROOT).pipe(Effect.flip)).message,
        "pass collaboration",
      );
      assert.isUndefined(yield* branchRequest({ ...plain, collaboration: {} }, ROOT));
      const other = ThreadId.make("mcp:launch:other");
      assert.isUndefined(yield* branchRequest(plain, other));
      assert.isUndefined(yield* branchRequest(plain, undefined));
      const good = ask(`${folder}/x/ledger.md`);
      for (const [input, caller] of [
        [good, other],
        [{ ...good, collaboration: {} }, ROOT],
        [{ ...good, message: " " }, ROOT],
        [ask("notes/ledger.md"), ROOT],
        [ask(`${folder}/x/ledger.txt`), ROOT],
      ] as const)
        assert.equal(
          (yield* branchRequest(input, caller).pipe(Effect.flip)).code,
          "invalid_request",
        );
    }),
  ),
);
