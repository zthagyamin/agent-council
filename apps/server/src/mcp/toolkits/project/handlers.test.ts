// @effect-diagnostics nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { afterEach, beforeEach, expect, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  GitCommandError,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ConversationMessage,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

// These cases cover a server whose owner allowed credits.
beforeEach(() => vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1"));
afterEach(() => vi.unstubAllEnvs());

const clientLaunchHarness = (input: {
  readonly controller?: OrchestrationV2ThreadShell;
  readonly peers?: Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly runtimeModeCeiling: RuntimeMode;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly refreshUsage?: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<readonly ServerProvider[]>;
  readonly settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.sync(() => input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.sync(() => input.providers ?? []),
      ...(input.refreshUsage ? { refreshUsage: input.refreshUsage } : {}),
    } as unknown as Partial<ProviderRegistry.ProviderRegistry["Service"]>),
    ServerSettings.layerTest({
      ...input.settingsOverrides,
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread: input.controller
        ? {
            threadId: input.controller.id,
            providerSessionId: "session-1",
            providerInstanceId: input.controller.providerInstanceId,
          }
        : undefined,
      client: input.controller
        ? undefined
        : {
            sessionId: "session-1",
            label: "Claude Code",
            access: input.runtimeModeCeiling,
            hostedAppUrl: input.hostedAppUrl,
          },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getMessagesById: (threadId) => {
        const message = input.launched.find((row) => row.threadId === threadId)?.initialMessage;
        return Effect.succeed(
          new Map(
            message?.messageId
              ? [[message.messageId, { text: message.text } as OrchestrationV2ConversationMessage]]
              : [],
          ),
        );
      },
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (input.controller?.id === threadId) return Effect.succeed(input.controller);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
      ...input.peers,
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "only a live controller can score its own verified review once and reuse it for the next route",
  () =>
    Effect.gen(function* () {
      const stamp = "2026-12-22T03:00:00Z";
      yield* TestClock.setTime(Date.parse(stamp));
      const projectId = ProjectId.make("project:client-target");
      const owner = ThreadId.make("control");
      const reviewer = ThreadId.make("mcp:launch:review");
      const controller = {
        id: owner,
        projectId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        interactionMode: "default",
        activeRunId: RunId.make("active"),
        archivedAt: null,
        deletedAt: null,
        branch: null,
        worktreePath: null,
      } as OrchestrationV2ThreadShell;
      const runId = RunId.make("checked"),
        revision = MessageId.make("mcp:launch:review");
      const instanceId = ProviderInstanceId.make("claudeAgent"),
        model = "claude-sonnet-5-6";
      const modelSelection = { instanceId, model };
      const delivery = {
        revision,
        workstream: "demo",
        deliverable: "check-one",
        reviewOf: "codex" as const,
        reviewKind: "verification" as const,
        role: "reviewer",
        label: "Test",
      };
      const seat = {
        ...controller,
        id: reviewer,
        providerInstanceId: instanceId,
        modelSelection,
        interactionMode: "plan",
        runtimeMode: "approval-required",
        advisory: true,
        executionRole: "reviewer",
        delivery,
        launchedByThreadId: owner,
        activeRunId: null,
        latestRunId: runId,
        createdBy: "agent",
        creationSource: "mcp",
        lineage: { parentThreadId: null, rootThreadId: reviewer, relationshipToParent: null },
        status: "completed",
      } as OrchestrationV2ThreadShell;
      let active = seat;
      let report: string | null = model;
      let attempt: string | null = "a";
      let turnStatus = "completed";
      let status = "completed";
      const lock = yield* KeyedLock.make<ThreadId>();
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const { dependencies } = clientLaunchHarness({
        controller,
        launched,
        runtimeModeCeiling: "full-access",
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated", type: "Claude Pro" },
            checkedAt: stamp,
            models: [model, "claude-opus-5-6"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: stamp,
              windows: [
                { kind: "weekly", id: "seven_day", label: "Week", usedPercent: 10 },
                { kind: "session", id: "five_hour", label: "5h", usedPercent: 2 },
              ],
            },
          },
        ],
        peers: {
          withPeerLaunchLock: lock.withLock,
          receiptThreadId: () => Effect.undefined,
          listActiveShellIndex: () => Effect.succeed([]),
          getThreadShell: (id) =>
            Effect.succeed(id === owner ? controller : id === reviewer ? active : null),
          getThreadRecords: (() =>
            Effect.succeed({
              runs: [
                {
                  id: runId,
                  status,
                  activeAttemptId: attempt,
                  modelSelection,
                  deliverySnapshot: active.delivery,
                },
              ],
              providerTurns: [{ runAttemptId: "a", ordinal: 1, model: report, status: turnStatus }],
            })) as unknown as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
        },
      });
      yield* Effect.gen(function* () {
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
        );
        const assess = (
          outcome: "confirmed" | "missed_issue" | "accepted" | "rework" | "defect" = "confirmed",
          version = revision,
          replaces?: "confirmed" | "missed_issue" | "accepted" | "rework",
        ) =>
          toolkit
            .handle("t3_review_outcome", {
              threadId: reviewer,
              runId,
              revision: version,
              outcome,
              ...(replaces ? { replaces } : {}),
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((rows) => rows.at(-1)?.result),
            );
        active = { ...seat, launchedByThreadId: ThreadId.make("foreign") };
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        active = seat;
        expect(yield* assess("confirmed", MessageId.make("wrong"))).toMatchObject({
          code: "invalid_request",
        });
        status = "failed";
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        status = "completed";
        attempt = null;
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        attempt = "a";
        turnStatus = "interrupted";
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        turnStatus = "completed";
        active = { ...seat, delivery: { ...delivery, blind: true } };
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        active = seat;
        report = "claude-opus-5-6";
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        report = model;
        expect(yield* assess()).toMatchObject({ status: "recorded" });
        expect(yield* assess()).toMatchObject({ status: "duplicate" });
        expect(yield* assess("missed_issue")).toMatchObject({ code: "invalid_request" });
        expect(yield* assess("missed_issue", revision, "confirmed")).toMatchObject({
          status: "corrected",
        });
        expect(yield* assess("missed_issue", revision, "confirmed")).toMatchObject({
          status: "duplicate",
        });
        expect(yield* assess("accepted")).toMatchObject({ code: "invalid_request" });
        const { advisory: _, ...workerSeat } = seat;
        const work = {
          ...workerSeat,
          executionRole: "implementation",
          delivery: {
            revision,
            workstream: "demo",
            deliverable: "widget",
            role: "implementation",
            label: "Widget",
          },
        };
        active = work;
        expect(yield* assess()).toMatchObject({ code: "invalid_request" });
        expect(yield* assess("accepted", revision, "confirmed")).toMatchObject({
          code: "invalid_request",
        });
        expect(yield* assess("accepted")).toMatchObject({
          status: "recorded",
          attribution: "reported",
        });
        expect(yield* assess("accepted")).toMatchObject({ status: "duplicate" });
        expect(yield* assess("rework", revision, "accepted")).toMatchObject({
          status: "corrected",
        });
        expect(yield* assess("defect", revision, "accepted")).toMatchObject({
          code: "invalid_request",
        });
        expect(yield* assess("confirmed", revision, "rework")).toMatchObject({
          code: "invalid_request",
        });
        active = seat;
        const next = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            clientRequestId: "review-next",
            title: "Next",
            message: "Verify.",
            collaboration: {
              role: "reviewer",
              reviewOf: "codex",
              reviewKind: "verification",
              workstream: "demo",
              deliverable: "check-two",
              scope: "check",
              acceptance: "verify",
            },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(next.at(-1)?.result).toMatchObject({
          modelSelection,
          collaboration: { routing: { reason: "specialty", samples: 1, confirmed: 0 } },
        });
        expect(launched).toHaveLength(1);
      }).pipe(Effect.provide(dependencies));
    }),
);

it.effect.each([
  { name: "is already listed when its first turn starts", refused: false },
  { name: "leaves no entry when T3 refuses the launch", refused: true },
])("a branch a coordinator starts $name", ({ refused }) =>
  Effect.gen(function* () {
    const root = ThreadId.make("mcp:launch:root");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const folder = (yield* Path.Path).resolve("hub-test");
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const lock = yield* KeyedLock.make<ThreadId>();
    const controller = {
      id: root,
      projectId: ProjectId.make("project:client-target"),
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-opus-5-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      status: "running",
      lineage: { parentThreadId: null, rootThreadId: root, relationshipToParent: null },
      archivedAt: null,
      deletedAt: null,
    } as unknown as OrchestrationV2ThreadShell;
    const { dependencies, projectId } = clientLaunchHarness({
      controller,
      launched,
      ...(refused ? { refusedByCeiling: true as const } : {}),
      runtimeModeCeiling: "full-access",
      settingsOverrides: {
        collaboration: { hubs: { [root]: { ledger: `${folder}/root/ledger.md` } } },
      },
      providers: [
        {
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated", type: "Claude Pro" },
          checkedAt: "2026-12-24T12:00:00Z",
          models: [{ slug: "claude-opus-5-6", name: "Opus", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
      ],
      peers: { withPeerLaunchLock: lock.withLock },
    });
    yield* Effect.gen(function* () {
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
      );
      const launch = (input: object) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Data line",
            message: "Own the data line.",
            clientRequestId: "branch",
            ...input,
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
          );
      expect(yield* launch({})).toMatchObject({ code: "invalid_request" });
      expect(launched).toHaveLength(0);
      const started = yield* launch({ branch: { ledger: `${folder}/data/ledger.md` } });
      expect(launched).toHaveLength(1);
      const { hubs } = (yield* (yield* ServerSettings.ServerSettingsService).getSettings)
        .collaboration;
      if (refused) {
        expect(started).toMatchObject({ code: "invalid_request" });
        expect(Object.keys(hubs)).toEqual([root]);
        return;
      }
      expect(started).toMatchObject({ threadId: launched[0]!.threadId });
      expect(hubs[launched[0]!.threadId!]).toMatchObject({ parent: root });
    }).pipe(Effect.provide(dependencies));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("routes peer roles to advertised models without falling back to a project default", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const stamp = "2026-01-01T00:00:00Z";
    yield* TestClock.setTime(Date.parse(stamp));
    const limits = (weekly: number, session: number, checkedAt = stamp) => ({
      checkedAt,
      windows: [
        { id: "gemini-weekly", kind: "weekly" as const, label: "Weekly", usedPercent: weekly },
        { id: "gemini-5h", kind: "session" as const, label: "Session", usedPercent: session },
        { id: "3p-5h", kind: "session" as const, label: "Claude", usedPercent: 100 },
      ],
    });
    const routes = [
      ["planning", "antigravity", "gemini-4-neon"],
      ["backend", "codex", "gpt-6.3-astra"],
      ["engineering", "codex", "gpt-6.2-sol"],
      ["implementation", "antigravity", "gemini-4-hydrogen"],
      ["architecture", "antigravity", "gemini-4-carbon"],
      ["research", "antigravity", "gemini-4-neon"],
      ["product", "claudeAgent", "claude-opus-5-5"],
      ["methods", "antigravity", "gemini-4-carbon"],
      ["statistics", "codex", "gpt-6.3-astra"],
      ["paper", "claudeAgent", "claude-opus-5-5"],
    ] as const;
    const providers: ServerProvider[] = ["codex", "claudeAgent", "antigravity"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: {
        status: "authenticated",
        type: driver === "codex" ? "chatgpt" : driver === "claudeAgent" ? "pro" : "oauth-personal",
      },
      checkedAt: "2026-01-01T00:00:00Z",
      ...(driver === "antigravity" ? { usageLimits: limits(15, 10) } : {}),
      ...(driver === "codex"
        ? {
            usageLimits: {
              checkedAt: stamp,
              windows: [
                { kind: "weekly" as const, id: "secondary", label: "Weekly", usedPercent: 90 },
              ],
            },
          }
        : {}),
      models: routes
        .filter((route) => route[1] === driver)
        .map(([, , model]) => ({
          slug: model,
          name: model,
          isCustom: false,
          capabilities: null,
        })),
      slashCommands: [],
      skills: [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      launched,
      providers,
      runtimeModeCeiling: "approval-required",
      settingsOverrides: {
        providerInstances: {
          [ProviderInstanceId.make("codex")]: { driver: "codex", enabled: true },
          [ProviderInstanceId.make("codex-second")]: { driver: "codex", enabled: true },
          [ProviderInstanceId.make("claudeAgent")]: { driver: "claudeAgent", enabled: true },
          [ProviderInstanceId.make("antigravity")]: { driver: "antigravity", enabled: true },
        },
      },
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const dispatch = (
      role: (typeof routes)[number][0],
      key: string,
      modelSelection?: ModelSelection,
    ) =>
      toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: role,
          ...(modelSelection ? { modelSelection } : {}),
          clientRequestId: key,
          collaboration: { role, scope: "src/example.ts", acceptance: "example test passes" },
          message: "Implement the assigned task.",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((rows) => rows.at(-1)?.result),
          Effect.provide(dependencies),
        );
    for (const [role, instanceId, model] of routes) {
      expect(yield* dispatch(role, role)).toMatchObject({ modelSelection: { instanceId, model } });
      expect(launched.at(-1)?.initialMessage?.text).toContain("example test passes");
      expect(launched.at(-1)?.initialMessage?.text).toContain("src/example.ts");
      expect(launched.at(-1)?.runtimeMode).toBe("approval-required");
      if (["research", "methods", "statistics", "paper"].includes(role)) {
        expect(launched.at(-1)?.interactionMode).toBe("plan");
        expect(launched.at(-1)?.initialMessage?.text).toContain("Read only.");
      }
    }
    const gemini = providers[2]!;
    const codex = providers[0]!;
    const count = launched.length;
    providers[2] = {
      ...gemini,
      models: [
        ...gemini.models,
        {
          slug: "gemini-helium",
          name: "Helium",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                type: "select",
                id: "thought_level",
                label: "Thinking",
                role: "reasoning",
                currentValue: "xhigh",
                options: [
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra" },
                ],
              },
            ],
          },
        },
      ],
    };
    const he = yield* dispatch("implementation", "helium-first");
    expect(he).toMatchObject({
      modelSelection: { model: "gemini-helium", options: [{ id: "thought_level", value: "high" }] },
      collaboration: { basis: "focused" },
    });
    expect(launched.at(-1)?.modelSelection).toMatchObject({
      model: "gemini-helium",
      options: [{ id: "thought_level", value: "high" }],
    });
    expect(launched.length - count).toBe(1);
    providers[2] = gemini;
    const newer = { instanceId: codex.instanceId, model: "gpt-6.4-astra" };
    providers[0] = { ...codex, models: [{ ...codex.models[0]!, slug: newer.model }] };
    expect(yield* dispatch("backend", "updated-auto")).toMatchObject({ modelSelection: newer });
    expect(yield* dispatch("backend", "updated-explicit", newer)).toMatchObject({
      modelSelection: newer,
    });
    expect(yield* dispatch("engineering", "wrong-tier", newer)).toMatchObject({
      code: "invalid_request",
    });
    providers[0] = codex;
    for (const [index, reading] of [
      limits(95, 1),
      limits(98, 1),
      limits(100, 0),
      limits(0, 100),
      limits(0, 0, "2025-12-01T00:00:00Z"),
      { ...limits(0, 0), windows: limits(0, 0).windows.slice(1) },
      { ...limits(0, 0), windows: limits(0, 0).windows.map((w) => ({ ...w, resetsAt: stamp })) },
    ].entries()) {
      providers[2] = { ...gemini, usageLimits: reading };
      expect(yield* dispatch("methods", "block-" + index)).toMatchObject({
        code: "model_unavailable",
      });
    }
    providers[2] = { ...gemini, usageLimits: undefined };
    expect(yield* dispatch("methods", "unknown")).toMatchObject({ code: "model_unavailable" });
    providers[0] = {
      ...codex,
      usageLimits: {
        checkedAt: stamp,
        windows: [{ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    };
    providers[2] = { ...gemini, usageLimits: limits(97.46, 1) };
    expect(yield* dispatch("implementation", "budget-sol")).toMatchObject({
      collaboration: { budgetFallback: "gemini" },
      modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" },
    });
    expect(yield* dispatch("planning", "budget-astra")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
    });
    providers[0] = { ...codex, usageLimits: undefined };
    expect(yield* dispatch("backend", "codex-missing")).toMatchObject({
      code: "model_unavailable",
    });
    providers[1] = {
      ...providers[1]!,
      usageLimits: {
        checkedAt: stamp,
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 65 }],
      },
    };
    expect(yield* dispatch("research", "budget-opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    });
    expect(yield* dispatch("implementation", "no-paid-fallback")).toMatchObject({
      code: "model_unavailable",
    });
    const spentCodex: ServerProvider = {
      ...codex,
      usageLimits: {
        checkedAt: stamp,
        windows: [{ id: "primary", kind: "weekly", label: "Weekly", usedPercent: 100 }],
      },
    };
    providers[0] = spentCodex;
    expect(yield* dispatch("statistics", "limit-without-credits")).toMatchObject({
      code: "model_unavailable",
    });
    const blockedStats = yield* dispatch("statistics", "limit-without-credits-hint");
    expect(blockedStats).toMatchObject({ code: "model_unavailable" });
    expect((blockedStats as { message?: string }).message).toContain("Available roles right now:");
    expect((blockedStats as { message?: string }).message).toContain("product");
    providers[0] = {
      ...spentCodex,
      usageLimits: { ...spentCodex.usageLimits!, creditsAvailable: true },
    };
    expect(yield* dispatch("statistics", "limit-with-credits")).toMatchObject({
      collaboration: { quota: "credits" },
      modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
    });
    // Credits serve Codex roles, not work another subscription cannot take right now.
    expect(yield* dispatch("implementation", "no-credit-fallback")).toMatchObject({
      code: "model_unavailable",
    });
    providers[0] = codex;
    providers[2] = gemini;
    expect(yield* dispatch("implementation", "restored")).toMatchObject({
      modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen" },
    });
    providers[0] = codex;
    const previous = launched.find((row) => row.title === "architecture")?.threadId;
    expect(yield* dispatch("research", "planning")).toMatchObject({ code: "invalid_request" });
    providers.pop();
    expect(yield* dispatch("architecture", "architecture")).toMatchObject({ threadId: previous });
    expect(yield* dispatch("planning", "missing")).toMatchObject({ code: "model_unavailable" });
    expect(yield* dispatch("backend", "architecture")).toMatchObject({ code: "invalid_request" });
    providers.push({ ...providers[0]!, instanceId: ProviderInstanceId.make("codex-second") });
    expect(yield* dispatch("engineering", "ambiguous")).toMatchObject({ code: "invalid_request" });
    providers.length = 0;
    expect(yield* dispatch("engineering", "offline")).toMatchObject({ code: "model_unavailable" });
    expect(launched).toHaveLength(routes.length + 9);
  }),
);

it.effect(
  "refreshes stale Antigravity quota readings on demand for Gemini peer launches without probing on non-Gemini roles",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const staleStamp = "2026-01-01T00:00:00Z";
      const currentStamp = "2026-01-01T00:20:00Z";
      yield* TestClock.setTime(Date.parse(currentStamp));
      let refreshCalls = 0;
      const makeWindows = () => [
        { id: "gemini-weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 68 },
        { id: "gemini-5h", kind: "session" as const, label: "Session", usedPercent: 28 },
      ];
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated", type: "chatgpt" },
          checkedAt: currentStamp,
          usageLimits: {
            checkedAt: currentStamp,
            windows: [{ kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 23 }],
          },
          models: [
            { slug: "gpt-6.3-astra", name: "gpt-6.3-astra", isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated", type: "oauth-personal" },
          checkedAt: staleStamp,
          usageLimits: { checkedAt: staleStamp, windows: makeWindows() },
          models: [
            {
              slug: "gemini-4-carbon",
              name: "gemini-4-carbon",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, dependencies } = clientLaunchHarness({
        launched,
        providers,
        refreshUsage: (instanceId) =>
          Effect.sync(() => {
            refreshCalls += 1;
            expect(instanceId).toBe("antigravity");
            providers[1] = {
              ...providers[1]!,
              checkedAt: currentStamp,
              usageLimits: { checkedAt: currentStamp, windows: makeWindows() },
            };
            return [...providers];
          }),
        runtimeModeCeiling: "approval-required",
        settingsOverrides: {
          providerInstances: {
            [ProviderInstanceId.make("codex")]: { driver: "codex", enabled: true },
            [ProviderInstanceId.make("antigravity")]: { driver: "antigravity", enabled: true },
          },
        },
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launchRole = (role: "statistics" | "methods" | "architecture", key: string) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: key,
            clientRequestId: key,
            collaboration: { role, scope: "read-only proof check", acceptance: "counterexamples" },
            message: "Check the bound.",
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );

      // Non-Gemini role does not probe Antigravity even when Antigravity's reading is stale.
      expect(yield* launchRole("statistics", "stats-1")).toMatchObject({
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
      });
      expect(refreshCalls).toBe(0);

      // Independent Gemini Carbon `methods` check refreshes stale reading on demand and launches.
      expect(yield* launchRole("methods", "methods-1")).toMatchObject({
        modelSelection: { instanceId: "antigravity", model: "gemini-4-carbon" },
      });
      expect(refreshCalls).toBe(1);

      // Subsequent Gemini launch reuses the freshly updated reading without probing again.
      expect(yield* launchRole("architecture", "arch-1")).toMatchObject({
        modelSelection: { instanceId: "antigravity", model: "gemini-4-carbon" },
      });
      expect(refreshCalls).toBe(1);
    }),
);

it.effect(
  "reviews with a different family, respects quota groups and replays the same decision",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const stamp = "2026-01-01T00:00:00Z";
      yield* TestClock.setTime(Date.parse(stamp));
      const provider = (
        driver: string,
        model: string,
        authType: string,
        usedPercent: number,
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated", type: authType },
        checkedAt: stamp,
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: stamp,
          windows: [
            {
              id: driver === "antigravity" ? "gemini-weekly" : "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent,
            },
            {
              id: driver === "antigravity" ? "gemini-5h" : "seven_day",
              kind: "session",
              label: "Session",
              usedPercent: 10,
            },
            {
              id: driver === "antigravity" ? "3p-5h" : "seven_day_sonnet",
              kind: "weekly",
              label: "Unrelated",
              usedPercent: 100,
            },
          ],
        },
      });
      const opus = provider("claudeAgent", "claude-opus-5-5", "Claude Pro", 95);
      const neon = provider("antigravity", "gemini-4-neon", "oauth-personal", 10);
      const providers = [opus, neon];
      const { projectId, dependencies } = clientLaunchHarness({
        launched,
        providers,
        runtimeModeCeiling: "full-access",
        defaultRuntimeMode: "full-access",
        settingsOverrides: {
          providerInstances: {
            [opus.instanceId]: { driver: "claudeAgent", enabled: true },
            [neon.instanceId]: { driver: "antigravity", enabled: true },
          },
        },
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const review = (
        key: string,
        reviewOf?: "gemini" | "codex" | "claude",
        selection?: ModelSelection,
      ) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Review",
            clientRequestId: key,
            message: "Find regressions.",
            collaboration: {
              role: "reviewer",
              ...(reviewOf ? { reviewOf } : {}),
              scope: "src",
              acceptance: "reproduction",
            },
            ...(selection ? { modelSelection: selection } : {}),
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );
      expect(yield* review("missing")).toMatchObject({ code: "invalid_request" });
      const claude = { instanceId: opus.instanceId, model: "claude-opus-5-5" };
      expect(yield* review("same", "claude", claude)).toMatchObject({ code: "invalid_request" });
      expect(yield* review("first", "codex")).toMatchObject({
        modelSelection: { instanceId: neon.instanceId },
        collaboration: { role: "reviewer", quota: "available" },
      });
      expect(launched[0]).toMatchObject({
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      expect(yield* review("low", "gemini")).toMatchObject({
        modelSelection: claude,
        collaboration: { quota: "low" },
      });
      const astra = provider("codex", "gpt-6.3-astra", "chatgpt", 100);
      providers.push({
        ...astra,
        usageLimits: { ...astra.usageLimits!, creditsAvailable: true },
      });
      expect(yield* review("plan-before-credits", "gemini")).toMatchObject({
        modelSelection: claude,
        collaboration: { quota: "low" },
      });
      providers.pop();
      providers[1] = provider("antigravity", "gemini-4-neon", "oauth-personal", 100);
      expect(
        yield* review("blocked-explicit", "codex", {
          instanceId: neon.instanceId,
          model: "gemini-4-neon",
        }),
      ).toMatchObject({ code: "model_unavailable" });
      expect(yield* review("first", "codex")).toMatchObject({
        modelSelection: { instanceId: neon.instanceId },
        collaboration: { quota: "replay" },
      });
      expect(yield* review("first", "claude")).toMatchObject({ code: "invalid_request" });
      expect(yield* review("spent", "claude")).toMatchObject({ code: "model_unavailable" });
      yield* TestClock.adjust("16 minutes");
      expect(yield* review("stale", "gemini")).toMatchObject({
        collaboration: { quota: "unknown" },
      });
      providers[0] = { ...opus, auth: { status: "authenticated", type: "apiKey" } };
      expect(yield* review("paid", "gemini")).toMatchObject({ code: "model_unavailable" });
      providers[0] = { ...opus, auth: { ...opus.auth, endpoint: "https://custom.example" } };
      expect(yield* review("proxy", "gemini")).toMatchObject({ code: "model_unavailable" });
      expect(launched).toHaveLength(5);
    }),
);

it.effect(
  "reuses a completed peer for a new assignment and rolls over only the pressured session",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00Z"));
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make("project:client-target");
      const controller = {
        id: ThreadId.make("main"),
        projectId,
        providerInstanceId: instanceId,
        runtimeMode: "approval-required",
        interactionMode: "default",
        activeRunId: RunId.make("main-active"),
        archivedAt: null,
        deletedAt: null,
        branch: null,
        worktreePath: null,
      } as OrchestrationV2ThreadShell;
      const lock = yield* KeyedLock.make<ThreadId>();
      let compactions = 0;
      let perRun = 2;
      let missingRun = false;
      let failed = false;
      let priorSession = false;
      let audioOnly = false;
      let used = 500;
      let busy = false;
      let other = false;
      let seatModel: ModelSelection | undefined;
      let savedDelivery = false;
      let lookups = 0;
      const versions = [
        { slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null },
      ];
      const { dependencies } = clientLaunchHarness({
        launched,
        controller,
        runtimeModeCeiling: "approval-required",
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            installed: true,
            enabled: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated", type: "chatgpt" },
            checkedAt: "2026-01-01T00:00:00Z",
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 20 }],
            },
            skills: [],
            slashCommands: [],
            models: versions,
          },
        ],
        peers: {
          withPeerLaunchLock: lock.withLock,
          receiptThreadId: (id) =>
            Effect.succeed(sent.find((row) => row.commandId === id)?.threadId),
          listActiveShellIndex: () =>
            Effect.sync(() => {
              lookups++;
              return launched.map((row) => ({
                id: row.threadId!,
                projectId,
                launchedByThreadId: other ? ThreadId.make("someone") : controller.id,
                lineage: {
                  parentThreadId: null,
                  rootThreadId: row.threadId!,
                  relationshipToParent: null,
                },
                mayBeLive: busy,
                hasRemoteTasks: false,
                settledAt: null,
                settledOverride: null,
                snoozedUntil: null,
                pinnedAt: null,
                pinOrderKey: null,
              }));
            }),
          getThreadShell: (id) => {
            if (id === controller.id) return Effect.succeed(controller);
            const launch = launched.find((row) => row.threadId === id);
            return Effect.succeed(
              launch
                ? ({
                    ...controller,
                    id,
                    executionRole: "backend",
                    modelSelection: seatModel ?? launch.modelSelection,
                    ...(savedDelivery
                      ? {
                          delivery: {
                            role: "backend",
                            workstream: "same",
                            deliverable: "first-output",
                            label: "Task",
                            revision: MessageId.make("work"),
                          },
                        }
                      : {}),
                    launchedByThreadId: controller.id,
                    activeRunId: busy ? RunId.make("busy") : null,
                    latestRunId: RunId.make("first"),
                    createdBy: "agent",
                    creationSource: "mcp",
                    title: launch.title,
                    activeProviderThreadId: ProviderThreadId.make("native-1"),
                    lineage: { parentThreadId: null, rootThreadId: id, relationshipToParent: null },
                    status: busy ? "running" : "completed",
                    pendingRuntimeRequest: null,
                    latestUserAuthoredMessageAt: null,
                    settledOverride: null,
                    pendingBackgroundTasks: [],
                    snoozedUntil: null,
                  } as OrchestrationV2ThreadShell)
                : null,
            );
          },
          getMessagesById: (id, ids) => {
            const first = launched.find((row) => row.threadId === id)?.initialMessage;
            const text = sent.find((row) => row.messageId === ids[0])?.text ?? first?.text;
            return Effect.succeed(
              new Map([
                [
                  ids[0]!,
                  {
                    text,
                    role: "user",
                    threadId: id,
                    senderThreadId: controller.id,
                    runId: RunId.make("second"),
                    createdBy: "agent",
                    creationSource: "mcp",
                  } as OrchestrationV2ConversationMessage,
                ],
              ]),
            );
          },
          getThreadRecords: (() =>
            Effect.succeed({
              runs: [
                {
                  id: RunId.make("second"),
                  status: "completed",
                  userMessageId: sent[0]?.messageId,
                  modelSelection: { instanceId, model: "gpt-6.3-astra" },
                },
              ],
              providerThreads: [
                {
                  id: "native-1",
                  providerInstanceId: instanceId,
                  status: "idle",
                  contextUsage: {
                    usedTokens: used,
                    autoCompactThreshold: 1000,
                    maxTokens: 2000,
                    totalProcessedTokens: 100000,
                  },
                },
              ],
              turnItems: Array.from({ length: compactions }, (_, i) => ({
                id: String(i),
                runId: missingRun ? null : RunId.make("run-" + Math.floor(i / perRun)),
                type: "compaction",
                status: failed ? "failed" : "completed",
                driver: "codex",
                ...(audioOnly ? { audioRemovedCount: 1 } : {}),
                providerThreadId: priorSession ? "retired" : "native-1",
              })),
            })) as unknown as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
          sendToThread: (input) => {
            sent.push(input);
            return Effect.succeed({
              run: { id: RunId.make("second"), status: "starting" },
              delivery: "started",
            } as ThreadManagement.ThreadManagementSendResult);
          },
        },
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const dispatch = (key: string, task = key, fresh = false, keep = false) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "backend work",
            message: task,
            clientRequestId: key,
            collaboration: {
              role: "backend",
              scope: "src/" + task,
              acceptance: "tests pass",
              ...(savedDelivery
                ? { workstream: "same", deliverable: task, writePaths: ["src/test.ts"] }
                : {}),
              ...(keep ? { context: "continue" as const } : {}),
              ...(task === "eighth" ? { handoff: "Parser fixed. Verify exports." } : {}),
              ...(fresh ? { fresh: true } : {}),
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );
      yield* dispatch("first");
      const id = launched[0]!.threadId!;
      expect(yield* dispatch("second")).toMatchObject({
        threadId: id,
        runId: "second",
        collaboration: { session: "reused" },
      });
      expect(sent[0]).toMatchObject({ threadId: id, mode: "queue", senderThreadId: controller.id });
      expect(sent[0]?.text).toContain("src/second");
      compactions = 1;
      used = 900;
      expect(yield* dispatch("third")).toMatchObject({
        threadId: id,
        collaboration: { session: "reused" },
      });
      busy = true;
      expect(yield* dispatch("busy")).toMatchObject({ code: "invalid_request" });
      busy = false;
      compactions = 2;
      expect(yield* dispatch("two")).toMatchObject({
        threadId: id,
        collaboration: { session: "reused" },
      });
      compactions = 4;
      expect(yield* dispatch("four")).toMatchObject({
        threadId: id,
        collaboration: { session: "reused" },
      });
      compactions = 5;
      expect(yield* dispatch("five")).toMatchObject({
        threadId: id,
        collaboration: { session: "reused", contextCheck: { completed: 5, usagePercent: 90 } },
      });
      expect(sent.at(-1)?.text).toContain("Verify the current scope");
      expect(yield* dispatch("five")).toMatchObject({
        threadId: id,
        collaboration: { session: "replay" },
      });
      compactions = 7;
      missingRun = true;
      expect(yield* dispatch("seven")).toMatchObject({
        threadId: id,
        collaboration: { session: "reused", contextCheck: { completed: 7 } },
      });
      missingRun = false;
      compactions = 8;
      expect(yield* dispatch("eighth")).toMatchObject({
        collaboration: { session: "reset", reason: "repeated_compaction" },
      });
      expect(launched).toHaveLength(1);
      expect(sent.at(-1)?.text).toContain("Parser fixed. Verify exports.");
      expect(yield* dispatch("second")).toMatchObject({
        threadId: id,
        runId: "second",
        collaboration: { session: "replay" },
      });
      expect(yield* dispatch("second", "changed")).toMatchObject({ code: "invalid_request" });
      compactions = 3;
      perRun = 3;
      used = 100;
      audioOnly = true;
      expect(yield* dispatch("audio-release")).toMatchObject({
        collaboration: { session: "reused" },
      });
      audioOnly = false;
      expect(yield* dispatch("burst")).toMatchObject({
        collaboration: { session: "reset", reason: "compaction_burst" },
      });
      const current = launched.at(-1)!.threadId;
      priorSession = true;
      compactions = 3;
      expect(yield* dispatch("old-compactions")).toMatchObject({
        threadId: current,
        collaboration: { session: "reused" },
      });
      priorSession = false;
      failed = true;
      compactions = 1;
      expect(yield* dispatch("failed-compaction")).toMatchObject({
        collaboration: { session: "reset", reason: "compaction_failed" },
      });
      compactions = 0;
      used = 100;
      expect(yield* dispatch("isolated", "isolated", true)).toMatchObject({
        collaboration: { session: "reset" },
      });
      other = true;
      expect(yield* dispatch("not-mine")).toMatchObject({ collaboration: { session: "new" } });
      expect(sent).toHaveLength(12);
      expect(sent.at(-1)).toMatchObject({ freshContext: true });
      expect(launched).toHaveLength(2);
      other = false;
      const experiment = (key: string, writePaths: readonly string[]) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "scorer",
            message: "Implement the approved scorer.",
            clientRequestId: key,
            collaboration: {
              role: "experiment",
              deliverable: "scorer",
              writePaths,
              scope: "src",
              acceptance: "exact fixture",
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );
      expect(yield* experiment("traversal", ["src/../other"])).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* experiment("valid", ["src/example.ts"])).toMatchObject({
        modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
        collaboration: { role: "experiment", deliverable: "scorer", session: "new" },
      });
      expect(launched.at(-1)?.initialMessage?.text).toContain("Deliverable: scorer");
      expect(launched.at(-1)?.initialMessage?.text).not.toContain("Read only.");
      expect(launched.at(-1)?.interactionMode).toBe("default");
      expect(launched).toHaveLength(3);
      const advise = (
        role: "statistics" | "experiment",
        opts: { fresh?: boolean; handoff?: string; writePaths?: string[] },
      ) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Review",
            message: "Check blinded data.",
            clientRequestId: "review-" + launched.length,
            collaboration: {
              role,
              scope: "anonymous table",
              deliverable: "scorer",
              blind: true,
              acceptance: "check denominator",
              ...opts,
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((rows) => rows.at(-1)?.result),
            Effect.provide(dependencies),
          );
      expect(
        yield* advise("statistics", { fresh: true, handoff: "previous opinion" }),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* advise("statistics", {})).toMatchObject({ code: "invalid_request" });
      expect(yield* advise("statistics", { fresh: true, writePaths: ["src"] })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* advise("experiment", { fresh: true, writePaths: ["src"] })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* advise("statistics", { fresh: true })).toMatchObject({
        collaboration: { session: "fresh", role: "statistics" },
      });
      expect(launched.at(-1)?.interactionMode).toBe("plan");
      expect(launched.at(-1)?.initialMessage?.text).toContain("Blind review");
      expect(launched).toHaveLength(4);
      seatModel = { instanceId, model: "gpt-6.2-astra" };
      versions.push({ ...versions[0]!, slug: seatModel.model });
      savedDelivery = true;
      const beforeSeats = lookups;
      const beforeDispatch = sent.length;
      expect(yield* dispatch("preserve", "first-output")).toMatchObject({
        modelSelection: seatModel,
        collaboration: { basis: "continuation", session: "reused" },
      });
      expect(sent.at(-1)).toMatchObject({ modelSelection: seatModel, freshContext: false });
      expect(lookups - beforeSeats).toBe(1);
      expect(yield* dispatch("keep-working", "next-output", false, true)).toMatchObject({
        modelSelection: seatModel,
        collaboration: { basis: "continuation", session: "reused" },
      });
      expect(sent.at(-1)).toMatchObject({ modelSelection: seatModel, freshContext: false });
      versions.pop();
      expect(yield* dispatch("missing-version", "first-output")).toMatchObject({
        code: "model_unavailable",
      });
      expect(sent.length - beforeDispatch).toBe(2);
      expect(yield* dispatch("different-output", "next-output")).toMatchObject({
        modelSelection: { model: "gpt-6.3-astra" },
        collaboration: { session: "reset", resetReason: "model_changed" },
      });
      savedDelivery = false;
      expect(yield* dispatch("upgrade")).toMatchObject({
        collaboration: { session: "reset", resetReason: "model_changed" },
      });
      expect(sent.at(-1)).toMatchObject({
        modelSelection: { model: "gpt-6.3-astra" },
        freshContext: true,
      });
      seatModel = {
        instanceId,
        model: "gpt-6.3-astra",
        options: [{ id: "reasoning_effort", value: "high" }],
      };
      expect(yield* dispatch("options")).toMatchObject({ collaboration: { session: "reused" } });
      expect(sent.at(-1)).toMatchObject({ modelSelection: seatModel, freshContext: false });
      busy = true;
      expect(yield* dispatch("parallel", "parallel", true)).toMatchObject({
        collaboration: { session: "ephemeral_parallel" },
      });
      expect(launched).toHaveLength(5);
    }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect(
  "a launch rejects options its model does not declare and normalizes legacy ultracode effort",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    role: "reasoning",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  { id: "ultracode", label: "Ultracode", type: "boolean" },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launchWith = (options: NonNullable<ModelSelection["options"]>) =>
        toolkit
          .handle("t3_thread_launch", {
            title: "Options check",
            projectId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
              options,
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
            Effect.provide(dependencies),
          );

      expect(yield* launchWith([{ id: "thought_level", value: "high" }])).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Unknown option thought_level"),
      });
      expect(launched).toHaveLength(0);

      yield* launchWith([{ id: "effort", value: "ultracode" }]);
      expect(launched.map((launch) => launch.modelSelection.options)).toEqual([
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      ]);
    }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch key of any length or content gives a short id and never a defect", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string) =>
      toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    // Percent-encoding would grow this six times; scratch folders are named from the id.
    yield* launch("\u00e9".repeat(256));
    expect(launched.map((input) => input.commandId)).toEqual([
      expect.stringMatching(/^mcp:launch:[0-9a-f]{64}$/),
    ]);

    const loneSurrogate = yield* launch("key-\ud800").pipe(Effect.exit);
    expect(Exit.isFailure(loneSurrogate) && Cause.hasDies(loneSurrogate.cause)).toBe(false);
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a retried launch replays after the project loses its default model", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, projectDefaults, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId: "fix-1" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    projectDefaults.model = null;
    const retried = (yield* launch).at(-1)?.result;
    expect(retried).toMatchObject({ projectId, modelSelection });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a worktree launch that omits startFromOrigin follows the new-worktree setting", () =>
  Effect.gen(function* () {
    const cases = [
      { setting: true, given: undefined, expected: true },
      { setting: false, given: undefined, expected: false },
      { setting: true, given: false, expected: false },
    ];
    for (const { setting, given, expected } of cases) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const checked: Array<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"]> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        newWorktreesStartFromOrigin: setting,
        checkWorktreeBase: ({ workspaceStrategy }) =>
          Effect.sync(() => {
            checked.push(workspaceStrategy);
          }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: "main",
            ...(given === undefined ? {} : { startFromOrigin: given }),
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const strategy = { type: "worktree", baseRef: "main", startFromOrigin: expected };
      expect(checked).toEqual([strategy]);
      expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([strategy]);
    }
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its branch collides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        Effect.fail(
          new ThreadLaunch.ThreadLaunchBranchConflictError({
            projectId,
            projectTitle: "Client target",
            branch: workspaceStrategy.branch ?? "",
            conflictingBranch: "werkstatt",
          }),
        ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const refused = (yield* toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "main", branch: "werkstatt/baseline" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

    expect(refused).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "werkstatt/baseline" cannot be created in project "Client target": branch "werkstatt" exists. No thread was created. Use a name that does not nest under or contain an existing branch, such as "werkstatt-baseline".',
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a launch into an unknown project says the project was not found", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    for (const workspaceStrategy of [
      undefined,
      { type: "worktree", baseRef: "main", startFromOrigin: false } as const,
    ]) {
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          message: "Fix the bug",
          projectId: ProjectId.make("current"),
          modelSelection,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: "The project was not found.",
      });
    }
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a retried worktree launch replays after its base ref is gone", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const base = { exists: true };
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        base.exists || workspaceStrategy.type !== "worktree"
          ? Effect.void
          : Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        clientRequestId: "fix-worktree",
        workspaceStrategy: { type: "worktree", baseRef: "feature", startFromOrigin: false },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    base.exists = false;
    expect((yield* launch).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

it.effect("creating a project through MCP refuses a model default instead of dropping it", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        create: () => Effect.die("the project was created without its model default"),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_create", {
        title: "client-target",
        workspaceRoot: "/projects/client-target",
        defaultModelSelection: harness.modelSelection,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("t3_project_update"),
    });
  }),
);

it.effect("an agent's clone is not cut off while git is still transferring", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-clone-" });
    const destinationPath = path.join(parent, "repo");
    const started = yield* Deferred.make<void>();
    const transferred = yield* Deferred.make<void>();
    const { dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const repositories = Repositories.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
        }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          invalidateRefs: () => Effect.void,
          // Like the real driver, the clone fails once it outlives the deadline it was given.
          execute: (input) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(transferred)),
              Effect.as({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
              Effect.timeoutOrElse({
                duration: input.timeoutMs ?? Infinity,
                orElse: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: input.operation,
                      command: "git",
                      cwd: input.cwd,
                      detail: "Git command timed out.",
                    }),
                  ),
              }),
            ),
        }),
      ),
      Layer.provideMerge(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(repositories)),
      ),
    );

    const clone = yield* toolkit
      .handle("t3_project_clone", { remoteUrl: "https://example.test/repo.git", destinationPath })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(repositories), Effect.forkChild);
    yield* Deferred.await(started);
    // A large repository over a slow link; agents' MCP calls get a far longer budget.
    yield* TestClock.adjust("10 minutes");
    yield* Deferred.succeed(transferred, undefined);

    expect((yield* Fiber.join(clone)).at(-1)?.result).toMatchObject({ cwd: destinationPath });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("deleting a project through MCP also discards its clone record", () =>
  Effect.gen(function* () {
    const discarded: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(Project.ProjectService)({
          delete: (input) => Effect.succeed(deletedProject(input.projectId)),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
          discard: (projectId) => Effect.sync(() => void discarded.push(projectId)),
        }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(discarded).toEqual([harness.projectId]);
  }),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("reading a project shows the default model and actions saved in Settings", () =>
  Effect.gen(function* () {
    const overrideModel = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet",
    };
    const overrideScripts = [
      { id: "test", name: "Test", command: "pnpm test", icon: "test", runOnWorktreeCreate: false },
    ] satisfies ProjectScript[];
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      overrideModel,
      overrideScripts,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeedSome({
            id: projectId,
            title: "Client target",
            workspaceRoot: "/projects/client-target",
            defaultModelSelection: null,
            scripts: [
              {
                id: "stale",
                name: "Stale",
                command: "true",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const read = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(read.at(-1)?.result).toMatchObject({
      defaultModelSelection: overrideModel,
      scripts: overrideScripts,
    });
  }),
);

it.effect("a project update or create that is refused tells the agent why", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const detail = "Project monograms must contain at most two characters.";
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        update: (input) =>
          Effect.fail(new Project.ProjectInvalidError({ projectId: input.projectId, detail })),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_update", {
        projectId: harness.projectId,
        projectIcon: { kind: "monogram", text: "ABC", color: "blue" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({ code: "invalid_request", message: detail });

    // A project started from its title has no folder yet for tracked folders to be checked against.
    const dropped = yield* toolkit
      .handle("t3_project_create", {
        title: "Wrapper",
        trackedFolders: [{ path: "/repos/api", name: "api" }],
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(dropped.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }),
);
