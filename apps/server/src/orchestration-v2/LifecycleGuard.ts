import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

// Never accepted on the wire. The scheduler and restore action set this for one dispatch only.
export const LifecycleGuard = Context.Reference<
  | {
      readonly commandId: string;
      readonly check: Effect.Effect<boolean>;
    }
  | undefined
>("t3/orchestration-v2/LifecycleGuard", { defaultValue: () => undefined });
