import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  buildCodexTurnStartParams,
  advisoryMcpAllowed,
  codexAdvisoryCommandApprovalDecision,
  codexThreadRuntimeParams,
} from "./CodexAdapterV2.ts";

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex-local"),
  model: "gpt-6.3-astra",
};

describe("CodexAdapterV2 advisoryReadOnly policy", () => {
  it("starts a read-only reviewer without the memory of earlier conclusions", () => {
    const config = (reviewer: { advisoryReadOnly?: true }) =>
      codexThreadRuntimeParams({
        threadId: null,
        mcpSession: undefined,
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "plan",
          cwd: "/workspace",
          ...reviewer,
        }),
      }).config;
    expect(config({ advisoryReadOnly: true })["memories.use_memories"]).toBe(false);
    expect(Object.keys(config({}))).not.toContain("memories.use_memories");
  });
  it("allows only field-free T3 read approvals", () => {
    const base = {
      mode: "form",
      serverName: "t3-code",
      requestedSchema: { properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "t3_thread_peek" },
    };
    for (const tool_name of [
      "t3_thread_peek",
      "t3_thread_read",
      "t3_thread_list",
      "t3_thread_search",
      "t3_project_read",
      "t3_project_list",
      "t3_thread_wait",
      "orchestrator_capabilities",
    ])
      expect(advisoryMcpAllowed({ ...base, _meta: { ...base._meta, tool_name } })).toBe(true);
    for (const patch of [
      { mode: "url" },
      { serverName: "foreign" },
      { _meta: {} },
      { _meta: { ...base._meta, tool_name: "t3_thread_send" } },
      { requestedSchema: { properties: { persist: { type: "boolean" } } } },
      { requestedSchema: { required: ["code"] } },
    ])
      expect(advisoryMcpAllowed({ ...base, ...patch })).toBe(false);
  });
  it.effect(
    "uses externalSandbox + untrusted on Windows so G: drives are readable while T3 gates commands",
    () =>
      Effect.gen(function* () {
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "plan",
          cwd: "D:\\Workspace\\项目文档",
          advisoryReadOnly: true,
        });

        const winParams = yield* buildCodexTurnStartParams({
          nativeThreadId: "codex-thread-1",
          codexInput: [{ type: "text", text: "Review phase-2" }],
          runtimePolicy,
          modelSelection,
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));

        expect(winParams.approvalPolicy).toBe("untrusted");
        expect(winParams.sandboxPolicy).toEqual({
          type: "externalSandbox",
          networkAccess: "restricted",
        });

        const macParams = yield* buildCodexTurnStartParams({
          nativeThreadId: "codex-thread-1",
          codexInput: [{ type: "text", text: "Review phase-2" }],
          runtimePolicy,
          modelSelection,
        }).pipe(Effect.provideService(HostProcess.Platform, "darwin"));

        expect(macParams.approvalPolicy).toBe("untrusted");
        expect(macParams.sandboxPolicy).toEqual({ type: "readOnly" });

        // Regular user-created approval-required thread keeps readOnly on Windows too.
        const normalSupervised = yield* buildCodexTurnStartParams({
          nativeThreadId: "codex-thread-2",
          codexInput: [{ type: "text", text: "Normal supervised" }],
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "C:\\workspace",
          }),
          modelSelection,
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));

        expect(normalSupervised.approvalPolicy).toBe("untrusted");
        expect(normalSupervised.sandboxPolicy).toEqual({ type: "readOnly" });
      }),
  );

  it("auto-accepts read-only PowerShell commands and auto-declines mutating or network commands", () => {
    const advisoryPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "plan",
      cwd: "D:\\Workspace\\项目文档",
      advisoryReadOnly: true,
    });
    const normalPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "plan",
      cwd: "D:\\Workspace\\项目文档",
    });

    const safeRead =
      "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command '$PSVersionTable.PSVersion.ToString()\n$work = '\"'D:\\\\Workspace\\\\项目文档'\nTest-Path -LiteralPath \"'$work\nif (Test-Path -LiteralPath $work) { rg --files -- $work }'";
    const unsafeWrite =
      '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command \'Set-Content foo.txt "bad"\'';

    expect(
      codexAdvisoryCommandApprovalDecision(advisoryPolicy, {
        command: safeRead,
        networkApprovalContext: null,
        proposedNetworkPolicyAmendments: null,
      }),
    ).toBe("accept");

    expect(
      codexAdvisoryCommandApprovalDecision(advisoryPolicy, {
        command: unsafeWrite,
        networkApprovalContext: null,
        proposedNetworkPolicyAmendments: null,
      }),
    ).toBe("decline");

    // Network approval requests are always declined in advisoryReadOnly mode.
    expect(
      codexAdvisoryCommandApprovalDecision(advisoryPolicy, {
        command: safeRead,
        networkApprovalContext: { host: "example.com", protocol: "https" },
        proposedNetworkPolicyAmendments: null,
      }),
    ).toBe("decline");

    // Normal Supervised threads return undefined (fall through to user prompt).
    expect(
      codexAdvisoryCommandApprovalDecision(normalPolicy, {
        command: safeRead,
        networkApprovalContext: null,
        proposedNetworkPolicyAmendments: null,
      }),
    ).toBeUndefined();
  });
});
