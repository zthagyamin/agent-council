import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";

import { acpPermissionDisposition } from "./clientPolicy.ts";
import type { AcpAdapterV2Flavor } from "./adapter.ts";

describe("AcpAdapterV2Flavor inspection hooks", () => {
  it("supports optional preview, turnKey, readTextFile policy context, and onSessionNotification without breaking existing callers", () => {
    const seenDispositions: Array<{ readonly preview?: boolean; readonly turnKey?: string }> = [];
    const seenNotifications: Array<{ readonly turnKey: string; readonly sessionUpdate: string }> =
      [];

    const flavor: AcpAdapterV2Flavor = {
      driver: ProviderDriverKind.make("antigravity"),
      runtimeHarness: "Test",
      capabilities: {} as AcpAdapterV2Flavor["capabilities"],
      makeRuntime: () => Effect.die("unused"),
      permissionDisposition: (policy, request, context) => {
        seenDispositions.push({
          ...(context?.preview === undefined ? {} : { preview: context.preview }),
          ...(context?.turnKey === undefined ? {} : { turnKey: context.turnKey }),
        });
        return acpPermissionDisposition(policy, request);
      },
      clientFileSystem: {
        readTextFile: (_request, _cwd, context) =>
          Effect.succeed({ content: `${context?.turnKey ?? "none"}:ok` }),
      },
      onSessionNotification: (notification, context) => {
        seenNotifications.push({
          turnKey: context.turnKey,
          sessionUpdate: notification.update.sessionUpdate,
        });
      },
    };

    const policy = {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      cwd: "C:\\workspace",
    };
    const req: EffectAcpSchema.RequestPermissionRequest = {
      sessionId: "s-1",
      options: [],
      toolCall: { toolCallId: "tc-1", kind: "read", title: "Read" },
    };

    expect(flavor.permissionDisposition?.(policy, req, { turnKey: "t-1", preview: true })).toBe(
      "allow",
    );
    expect(flavor.permissionDisposition?.(policy, req, { turnKey: "t-1", preview: false })).toBe(
      "allow",
    );
    flavor.onSessionNotification?.(
      {
        sessionId: "s-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
        },
      },
      { policy, turnKey: "t-1" },
    );
    expect(seenDispositions).toEqual([
      { preview: true, turnKey: "t-1" },
      { preview: false, turnKey: "t-1" },
    ]);
    expect(seenNotifications).toEqual([{ turnKey: "t-1", sessionUpdate: "tool_call_update" }]);
  });

  it.effect("forwards turnKey through clientFileSystem.readTextFile", () =>
    Effect.gen(function* () {
      const readTextFile: NonNullable<AcpAdapterV2Flavor["clientFileSystem"]>["readTextFile"] = (
        request,
        cwd,
        context,
      ) => Effect.succeed({ content: `${cwd ?? ""}|${context?.turnKey ?? ""}|${request.path}` });
      const res = yield* readTextFile({ sessionId: "s-1", path: "a.ts" }, "C:\\ws", {
        turnKey: "turn-2",
      });
      expect(res.content).toBe("C:\\ws|turn-2|a.ts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
