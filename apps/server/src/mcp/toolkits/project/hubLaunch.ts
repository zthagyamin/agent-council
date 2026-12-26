import { type CollaborationHub, OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { hubBranches, hubOf, MAX_HUB_BRANCHES } from "../../../orchestration-v2/hub.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { unavailable } from "../../threadAccess.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const readSettings = ServerSettings.ServerSettingsService.pipe(
  Effect.flatMap((service) => service.getSettings),
  Effect.mapError(unavailable),
);

export const callerIsHub = Effect.fn("mcp.callerIsHub")(function* (callerId: ThreadId | undefined) {
  return callerId !== undefined && hubOf(yield* readSettings, callerId) !== undefined;
});

/** Checks a coordinator's launch, and returns the branch it asks for. */
export const branchRequest = Effect.fn("mcp.branchRequest")(function* (
  input: {
    readonly branch?: { readonly ledger: string } | undefined;
    readonly collaboration?: unknown;
    readonly message?: string | undefined;
    readonly clientRequestId?: string | undefined;
  },
  callerId: ThreadId | undefined,
): Effect.fn.Return<
  CollaborationHub | undefined,
  OrchestratorMcpFailure,
  ServerSettings.ServerSettingsService | Path.Path
> {
  const settings = yield* readSettings;
  const caller = callerId === undefined ? undefined : hubOf(settings, callerId);
  if (input.branch === undefined) {
    if (caller !== undefined && input.collaboration === undefined)
      return yield* invalid(
        "A coordinator starts executors: pass collaboration, or branch for a line of work the user agreed to split off.",
      );
    return undefined;
  }
  if (callerId === undefined || caller === undefined)
    return yield* invalid("Only a coordinator chat can start a branch coordinator.");
  if (caller.parent !== undefined)
    return yield* invalid("A branch coordinator starts executors, not further branches.");
  if (
    input.collaboration !== undefined ||
    !input.message?.trim() ||
    input.clientRequestId === undefined
  )
    return yield* invalid(
      "A branch needs message and clientRequestId, and cannot use collaboration.",
    );
  const path = yield* Path.Path;
  const ledger = path.normalize(input.branch.ledger);
  if (!path.isAbsolute(ledger) || !/\.md$/i.test(ledger))
    return yield* invalid("ledger must be the absolute path of an .md file.");
  const branch = {
    ledger,
    parent: callerId,
    ...(caller.scripts === undefined ? {} : { scripts: caller.scripts }),
  };
  const folder = (file: string) => path.dirname(path.normalize(file)).toLowerCase();
  if (
    Object.values(settings.collaboration.hubs).some((hub) => folder(hub.ledger) === folder(ledger))
  )
    // Most likely a retry, which replays its launch; `addBranch` refuses any other.
    return branch;
  if (hubBranches(settings, callerId).length >= MAX_HUB_BRANCHES)
    return yield* invalid(
      `A coordinator has at most ${MAX_HUB_BRANCHES} branches. Reuse one, or ask the user which to end.`,
    );
  return branch;
});

export const addBranch = Effect.fn("mcp.addBranch")(function* (
  threadId: ThreadId,
  branch: CollaborationHub,
) {
  const { hubs } = (yield* readSettings).collaboration;
  if (hubs[threadId] !== undefined) return false;
  const path = yield* Path.Path;
  const folder = (file: string) => path.dirname(path.normalize(file)).toLowerCase();
  if (Object.values(hubs).some((hub) => folder(hub.ledger) === folder(branch.ledger)))
    return yield* invalid("Another coordinator keeps its ledger in that folder. Pick a new one.");
  const since = DateTime.formatIso(yield* DateTime.now);
  yield* (yield* ServerSettings.ServerSettingsService)
    .updateSettings({ collaboration: { hubs: { [threadId]: { ...branch, since } } } })
    .pipe(Effect.mapError(unavailable));
  return true;
});

/** Frees the place and the folder of a branch that never started. */
export const removeBranch = Effect.fn("mcp.removeBranch")(function* (threadId: ThreadId) {
  yield* (yield* ServerSettings.ServerSettingsService)
    .updateSettings({ collaboration: { hubs: { [threadId]: null } } })
    .pipe(Effect.ignore);
});
