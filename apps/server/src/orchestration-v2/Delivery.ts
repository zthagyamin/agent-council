import { deliveryWorkstream } from "@t3tools/contracts";
import type {
  CommandId,
  DeliverySummary,
  MessageId,
  ThreadDelivery,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

export type DeliveryRequest = Omit<ThreadDelivery, "revision"> & { readonly commandId: CommandId };

// Bound to a single server-side dispatch. Client thread.create cannot assign ownership.
export const DeliveryIntent = Context.Reference<DeliveryRequest | undefined>(
  "t3/orchestration-v2/DeliveryIntent",
  { defaultValue: () => undefined },
);
export const PeerExecutionIntent = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly owner: ThreadId;
      readonly role: string;
      readonly advisory: boolean;
    }
  | undefined
>("t3/PeerExecutionIntent", { defaultValue: () => undefined });
export const ExpectedRevision = Context.Reference<
  { readonly messageId: MessageId; readonly revision: MessageId } | undefined
>("t3/orchestration-v2/ExpectedRevision", { defaultValue: () => undefined });

export function deliverySummary(delivery: ThreadDelivery): DeliverySummary {
  const { deliverable, role, revision, label, isolated } = delivery;
  return {
    deliverable,
    workstream: deliveryWorkstream(delivery) ?? deliverable,
    role,
    revision,
    label,
    ...(delivery.blind ? { blind: true as const } : {}),
    ...(delivery.experimentLane ? { experimentLane: delivery.experimentLane } : {}),
    ...(delivery.reviewOf ? { reviewOf: delivery.reviewOf } : {}),
    ...(delivery.reviewKind ? { reviewKind: delivery.reviewKind } : {}),
    ...(delivery.parallelSeat ? { parallelSeat: true as const } : {}),
    ...(isolated ? { isolated } : {}),
  };
}

export function deliveryMatches(
  summary: DeliverySummary | undefined,
  request: { readonly deliverable?: string | undefined; readonly workstream?: string | undefined },
) {
  if (!summary) return request.deliverable === undefined && request.workstream === undefined;
  return !summary.isolated && deliveryWorkstream(summary) === deliveryWorkstream(request);
}

export const DELIVERY_CONFLICT =
  "Another active assignment owns this deliverable, write path or shared resource. Wait for its owner, then submit a new request. No work was started.";

interface Writer {
  readonly id: ThreadId;
  readonly worktreePath: string | null;
  readonly delivery: ThreadDelivery;
}

const canonical = (value: string) =>
  value.normalize("NFC").replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
export function conflictingWriters(a: Writer, b: Writer) {
  if (a.id === b.id || a.delivery.advisory || b.delivery.advisory) return false;
  const x = a.delivery,
    y = b.delivery;
  if (x.owner === y.owner && x.deliverable === y.deliverable) return true;
  if (x.resources.some((key) => y.resources.includes(key))) return true;
  if (canonical(a.worktreePath ?? "") !== canonical(b.worktreePath ?? "")) return false;
  return x.writePaths.some((path) =>
    y.writePaths.some((other) => {
      const left = canonical(path),
        right = canonical(other);
      return (
        left === "." ||
        right === "." ||
        left === right ||
        left.startsWith(right + "/") ||
        right.startsWith(left + "/")
      );
    }),
  );
}
