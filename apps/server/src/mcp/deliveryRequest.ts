import * as Hash from "effect/Hash";
import {
  OrchestratorMcpFailure,
  type CommandId,
  type ThreadId,
  deliveryWorkstream,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { DeliveryRequest } from "../orchestration-v2/Delivery.ts";

// An unkeyed overflow still needs a persistent isolation flag. Give each
// reservation a stable, distinct key so unrelated parallel work cannot collide.
export function parallelDeliveryKey(commandId: CommandId) {
  return "parallel-" + (Hash.string(commandId) >>> 0).toString(36);
}
interface Assignment {
  readonly workstream?: string | undefined;
  readonly deliverable?: string | undefined;
  readonly role?: string | undefined;
  readonly experimentLane?: DeliveryRequest["experimentLane"];
  readonly reviewOf?: DeliveryRequest["reviewOf"];
  readonly reviewKind?: DeliveryRequest["reviewKind"];
  readonly fresh?: boolean | undefined;
  readonly blind?: boolean | undefined;
  readonly handoff?: string | undefined;
  readonly writePaths?: readonly string[] | undefined;
  readonly resources?: readonly string[] | undefined;
}

function validPath(path: string) {
  return (
    path === "." ||
    (!/[\x00-\x1f*?<>:"|\\]/.test(path) &&
      path
        .split("/")
        .every((part) => part.length > 0 && part.trim() === part && !part.endsWith(".")))
  );
}

export const deliveryRequest = Effect.fn("mcp.deliveryRequest")(function* (
  assignment: Assignment,
  owner: ThreadId | undefined,
  commandId: CommandId,
  title: string | undefined,
  advisory: boolean,
) {
  const {
    deliverable = assignment.blind ? "blind-review" : undefined,
    role,
    writePaths = [],
    resources = [],
  } = assignment;
  const fail = (message: string) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message });
  if (assignment.blind && (!advisory || !assignment.fresh || assignment.handoff))
    return yield* fail("Blind review requires an advisory role, fresh:true and no handoff.");
  if (assignment.experimentLane && role !== "experiment")
    return yield* fail("Only the experiment role accepts experimentLane.");
  if (!deliverable) {
    if (assignment.workstream)
      return yield* fail("Provide the current deliverable together with its workstream.");
    if (writePaths.length || resources.length || role === "experiment" || role === "analysis")
      return yield* fail(
        "Declare a stable deliverable key for experiment/analysis ownership or write reservations.",
      );
    return;
  }
  if (!role || role === "general" || !owner)
    return yield* fail("A deliverable requires a named role and a local controller.");
  if (advisory && (writePaths.length || resources.length))
    return yield* fail("Advisory roles cannot claim writes or shared resources.");
  if (role === "experiment" && !writePaths.length && !resources.length)
    return yield* fail("Experiment owners must declare their writePaths or shared resources.");
  if (role === "analysis" && !writePaths.length)
    return yield* fail("Analysis peers must declare writePaths for their own output folder.");
  if (!writePaths.every(validPath))
    return yield* fail(
      "Use project-relative writePaths with forward slashes, no traversal or globs.",
    );
  return {
    commandId,
    owner,
    deliverable,
    workstream: deliveryWorkstream(assignment) ?? deliverable,
    role,
    writePaths,
    resources,
    advisory,
    ...(assignment.experimentLane ? { experimentLane: assignment.experimentLane } : {}),
    ...(assignment.reviewOf ? { reviewOf: assignment.reviewOf } : {}),
    ...(assignment.reviewKind ? { reviewKind: assignment.reviewKind } : {}),
    label: Array.from(title?.trim() || deliverable)
      .slice(0, 96)
      .join("")
      .trim(),
    ...(assignment.blind ? { isolated: true as const, blind: true as const } : {}),
  } satisfies DeliveryRequest;
});
