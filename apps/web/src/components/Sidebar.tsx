import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { m } from "../i18n/messages";
import { attachSidebarTree } from "../lib/sidebarTree";
import { type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import {
  completedChildrenByProject,
  isSettledImportedConsultation,
  SidebarCompletedChildren,
} from "./sidebar/SidebarCompletedChildren";
import {
  sidebarCollectionContains,
  sidebarNamedCollections,
} from "./sidebar/sidebarNamedCollections";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  DndContext,
  pointerWithin,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  applySidebarFolderOrder,
  insertSidebarFolderThread,
  moveSidebarFolderThread,
  sidebarFolderOrderKey,
  useSidebarFolderThreadOrder,
  useSidebarFolderThreadPlacement,
  type SidebarFolderPlacement,
} from "./sidebar/sidebarFolderOrder";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  activeThreadSortKey,
  sortSettledThreads,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type ContextMenuSource,
  ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  resolveListedAncestorThreadRef,
  unloadedOlderSettledCount,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderPlusIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { type AnyRouter, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScopeKeys,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { environmentProjects } from "../state/projects";
import { threadEnvironment, threadFamilies } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { cn } from "~/lib/utils";
import { ProjectEnvironmentBadge } from "./ProjectEnvironmentBadge";
import { ProjectRowActions } from "./ProjectComboboxRow";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  isThreadTriageAction,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByProject,
  resolveThreadLastVisitedAt,
  sidebarFolderBand,
  sidebarFolderRowIsWorking,
  type SidebarFolderBand,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  firstValidTimestampMs,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  reduceSidebarProjectScopeMenuState,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarThreadSection,
  resolveSidebarThreadStatus,
  groupSidebarActivity,
  sidebarActivity,
  type SidebarActivityFilter,
  resolveSidebarReorderableThreadKeys,
  searchSidebarThreads,
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { ProjectFavicon } from "./ProjectFavicon";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { Button } from "./ui/button";
import { isProjectPinShortcut, ProjectPinButton } from "./ProjectPinButton";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
  useComboboxFilter,
} from "./ui/combobox";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarFolderDropTarget } from "./sidebar/SidebarFolderDropTarget";
import {
  SidebarExecutionFolderHeader,
  SidebarExecutionToggle,
  SidebarDirectTasks,
  SidebarExecutionSummary,
} from "./sidebar/SidebarExecutionFolderHeader";
import { visibleProjectRows, groupFilteredThreads } from "./sidebar/sidebarTree";
import { SidebarActivityBar } from "./sidebar/SidebarActivityBar";
import {
  automaticExecutionThreadPriority,
  executionAncestors,
  foldDormantAutomaticExecutions,
  groupSidebarAutomaticExecutions,
  MAX_AUTOMATIC_EXECUTION_DEPTH,
  rootExecutionOwner,
  selectDormantAutomaticExecutionKeys,
  type SidebarAutomaticExecutionLink,
} from "./sidebar/sidebarAutomaticExecution";
import {
  foldSidebarSubagents,
  groupSidebarExecutionRoles,
  looseIdleOverflow,
  groupSidebarTasks,
  recurringTeam,
  sidebarExecutionRole,
  teamSeat,
  type ExecutionEntry,
} from "./sidebar/sidebarExecutionRoles";
import {
  SidebarExecutionRoleHeader,
  SidebarExecutionGuides,
  useExecutionRoleLabels,
} from "./sidebar/SidebarExecutionRoleHeader";
import {
  deriveHubSidebarLinks,
  mergeSidebarExecutionHints,
  sidebarAutomaticExecutionSince,
  useSidebarExecutionSnapshotHints,
} from "./sidebar/sidebarExecutionHints";
import {
  getSidebarExecutionNativeCounts,
  resolveSidebarExecutionFolders,
  useSidebarExecutionFolders,
} from "./sidebar/sidebarExecutionFolders";
import { SidebarHeaderIconButton, SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { TooltipProvider, TooltipScrollDismissArea } from "./ui/tooltip";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  draftTerminalLabel,
  SidebarDraftBlock,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly includedExecutionKeys: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend
  // on the clock, so the minute tick, the precise snooze-wake tick and the inbox
  // tracker's expiry version are inputs: a new key repartitions.
  readonly clockKey: string;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const NO_DRAGGED_ORDER: readonly string[] = [];
const executionViewsSchema = Schema.Record(Schema.String, Schema.Boolean);
const defaultExecutionViews: typeof executionViewsSchema.Type = {};
const executionHistoryId = (
  row: string,
  entry: Exclude<ExecutionEntry<EnvironmentThreadShell>, { kind: "thread" }>,
) =>
  entry.kind === "tasks" ? row + (entry.team ? ":team" : ":tasks") : row + ":role:" + entry.role;

const HISTORY_PREVIEW_COUNT = 8;
function executionHistoryRows<T>(rows: readonly T[], key: string, expanded: ReadonlySet<string>) {
  if (!expanded.has(key)) return [];
  return !expanded.has(key + ":all") ? rows.slice(0, HISTORY_PREVIEW_COUNT) : rows;
}
const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
}): typeof NO_DRAGGED_ORDERS {
  const { drag, threadByKey, settledThreads, activeThreads, workingShelfEnabled } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  return {
    settledOrder: sortSettledThreads([
      ...others(settledThreads),
      applySidebarThreadDrop(thread, "settled", drag.occurredAt),
    ]).map(threadShellKey),
    activeOrder: workingShelfEnabled
      ? sortInboxThreadsByReturn(
          [...others(activeThreads), applySidebarThreadDrop(thread, "active", drag.occurredAt)],
          inboxReturns.returnedAt,
        ).map(threadShellKey)
      : undefined,
  };
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

function sidebarCollectionProjectKey(projectKey: string, name: string) {
  return `collection:${projectKey}:${name}`;
}

function sidebarFolderDropId(projectKey: string, section: SidebarFolderPlacement["section"]) {
  return `folder-drop:${sidebarFolderOrderKey(projectKey, section)}` as const;
}

function sidebarExecutionDropId(controllerKey: string) {
  return `folder-drop:${sidebarFolderOrderKey(controllerKey, "children")}` as const;
}

function sidebarExecutionFolderRowId(controllerKey: string) {
  return `execution-folder:${controllerKey}`;
}

function isSidebarFolderDropId(id: string): id is ReturnType<typeof sidebarFolderDropId> {
  return id.startsWith("folder-drop:");
}

function sidebarDisplayFolderKeys(groups: readonly SidebarProjectSnapshot[]): Set<string> {
  return new Set(
    groups.flatMap((group) => [
      group.projectKey,
      ...sidebarNamedCollections
        .filter((collection) => collection.sourceProject === group.displayName)
        .map((collection) => sidebarCollectionProjectKey(group.projectKey, collection.name)),
    ]),
  );
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  readonly routeDraftProjectKey: string | null;
  readonly departingThreadKey: string | null;
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  readonly allFolderKeys: ReadonlySet<string>;
  readonly folderThreadPlacements: Readonly<Record<string, SidebarFolderPlacement>>;
  readonly executionFolders: ReadonlyMap<string, readonly string[]>;
  readonly executionOwners: ReadonlyMap<string, string>;
  readonly automaticExecutionFolders: ReadonlyMap<string, readonly SidebarAutomaticExecutionLink[]>;
  readonly localVisits: Readonly<Record<string, string>>;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
    routeDraftProjectKey,
    departingThreadKey,
    folderGroups,
    allFolderKeys,
    folderThreadPlacements,
    executionFolders,
    executionOwners,
    automaticExecutionFolders,
    localVisits,
    keepEmptyFolders: keepEmpty,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  // Folders already separate the work, so boring mode has no Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [openFolders, setOpenFolders] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [openHistoryFolders, setOpenHistoryFolders] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [openExecutionFolders, setOpenExecutionFolders] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [openExecutionRoleHistories, setOpenExecutionRoleHistories] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [filedExecutionKeys, setFiledExecutionKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [roleViews, setRoleViews] = useLocalStorage(
    "t3code:sidebar:role-views:v1",
    defaultExecutionViews,
    executionViewsSchema,
  );
  const [folderThreadOrder, setFolderThreadOrder] = useSidebarFolderThreadOrder();
  const [settledTail, setSettledTail] = useState({
    scopeKey: projectScopeKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== projectScopeKey) {
    setSettledTail({ scopeKey: projectScopeKey, count: SETTLED_TAIL_INITIAL_COUNT });
  }
  const settledVisibleCount =
    settledTail.scopeKey === projectScopeKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;

  const visibleFolderKeys = folderGroups === null ? null : sidebarDisplayFolderKeys(folderGroups);
  const allThreadsByKey = new Map(threads.map((thread) => [threadShellKey(thread), thread]));
  const partitionThreads =
    visibleFolderKeys !== null && scopedProjectKeys !== null
      ? threads.filter((thread) => {
          const owner = rootExecutionOwner(threadShellKey(thread), executionOwners);
          const projectThread =
            owner === undefined ? thread : (allThreadsByKey.get(owner) ?? thread);
          const placement = folderThreadPlacements[threadShellKey(projectThread)];
          if (placement && allFolderKeys.has(placement.projectKey)) {
            return visibleFolderKeys.has(placement.projectKey);
          }
          return scopedProjectKeys.has(`${projectThread.environmentId}:${projectThread.projectId}`);
        })
      : threads;
  const partition = partitionSidebarThreads({
    threads: partitionThreads,
    scopedProjectKeys: folderGroups === null ? scopedProjectKeys : null,
    delegatedUnderParent,
    includedExecutionKeys:
      folderGroups === null
        ? new Set()
        : new Set([...executionOwners.keys(), ...Object.keys(folderThreadPlacements)]),
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    clockKey: `${nowMinute}:${snoozeWakeClock}:${inboxReturnsVersion}`,
  });

  const { pinnedThreads, activeThreads, workingThreads, snoozedThreads, settledThreads } =
    partition;
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes([...serverConfigs.keys()], scopedProjectKeys),
    expanded: folderGroups === null && settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);
  const settledCount =
    settledThreads.length + olderSettledShelf.unloadedCount(partition.visibleThreads);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      shelfRouteThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === shelfRouteThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === shelfRouteThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, shelfRouteThreadKey);
  const visibleSnoozedThreads = snoozedShelfExpanded
    ? snoozedThreads
    : routeThreadOnly(snoozedThreads, shelfRouteThreadKey);
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey);
  const baseProjectFolders =
    folderGroups === null
      ? null
      : groupSidebarThreadsByProject(
          folderGroups,
          sortWorkingThreadsBySend(partition.visibleThreads),
          () => true,
        ).flatMap((folder) => {
          const historicalMembers = folder.group.memberProjectRefs.filter(
            ({ environmentId, projectId }) =>
              (olderSettledShelf.environments.get(environmentId)?.older?.counts.get(projectId) ??
                0) > 0,
          );
          const historyScopes = olderSettledScopes(
            [...new Set(historicalMembers.map((member) => member.environmentId))],
            new Set(
              historicalMembers.map((member) => `${member.environmentId}:${member.projectId}`),
            ),
          );
          const collections = sidebarNamedCollections.filter(
            (collection) => collection.sourceProject === folder.group.displayName,
          );
          const assigned = new Set<EnvironmentThreadShell>();
          const namedFolders = collections.map((collection) => {
            const threads = folder.threads.filter((thread) => {
              if (assigned.has(thread) || !sidebarCollectionContains(collection, thread))
                return false;
              assigned.add(thread);
              return true;
            });
            return {
              group: {
                ...folder.group,
                projectKey: sidebarCollectionProjectKey(folder.group.projectKey, collection.name),
                displayName: collection.name,
              },
              named: true,
              threads,
              unloaded: Math.max(0, collection.threadHashes.size - threads.length),
            };
          });
          const regularUnloaded = unloadedOlderSettledCount({
            olderSettled: (environmentId) =>
              olderSettledShelf.environments.get(environmentId)?.older ?? null,
            scopes: historyScopes,
            threads: folder.threads,
          });
          const sourceFolder = {
            group: folder.group,
            named: false,
            threads: folder.threads.filter((thread) => !assigned.has(thread)),
            unloaded: Math.max(
              0,
              regularUnloaded - namedFolders.reduce((count, named) => count + named.unloaded, 0),
            ),
          };
          const sourceIsCurrentDraft = folder.group.memberProjectRefs.some(
            ({ environmentId, projectId }) =>
              `${environmentId}:${projectId}` === routeDraftProjectKey,
          );
          return [...namedFolders, sourceFolder].map((entry) => ({
            ...entry,
            historyScopes,
            sourceIsCurrentDraft,
          }));
        });
  const placedThreads = new Map<
    string,
    {
      working: EnvironmentThreadShell[];
      remaining: EnvironmentThreadShell[];
    }
  >();
  if (baseProjectFolders !== null) {
    const originalFolders = new Map(
      baseProjectFolders.flatMap(({ group, threads }) =>
        threads.map((thread) => [threadShellKey(thread), group.projectKey] as const),
      ),
    );
    for (const thread of sortWorkingThreadsBySend(partition.visibleThreads)) {
      const key = threadShellKey(thread);
      const owner = rootExecutionOwner(key, executionOwners);
      const placementKey = owner ?? key;
      const assigned = folderThreadPlacements[placementKey]?.projectKey;
      const projectKey =
        assigned && allFolderKeys.has(assigned) && !isSettledImportedConsultation(thread)
          ? assigned
          : originalFolders.get(placementKey);
      if (projectKey === undefined || !visibleFolderKeys?.has(projectKey)) continue;
      let rows = placedThreads.get(projectKey);
      if (!rows) {
        rows = { working: [], remaining: [] };
        placedThreads.set(projectKey, rows);
      }
      (sidebarFolderRowIsWorking(thread) ? rows.working : rows.remaining).push(thread);
    }
  }
  const projectFolders =
    baseProjectFolders?.flatMap((folder) => {
      const { group, named, unloaded, historyScopes, sourceIsCurrentDraft } = folder;
      const { projectKey } = group;
      const placed = placedThreads.get(projectKey);
      const arranged = placed ? [...placed.working, ...placed.remaining] : EMPTY_THREADS;
      if (arranged.length === 0 && unloaded === 0 && !keepEmpty(group)) return [];
      const arrangedByKey = new Map(arranged.map((thread) => [threadShellKey(thread), thread]));
      const nowMs = Math.max(Date.parse(`${nowMinute}:00.000Z`) || 0, snoozeWakeClock);
      const routeAncestors =
        routeRowThreadKey === null
          ? new Set<string>()
          : executionAncestors(routeRowThreadKey, executionOwners);
      const childControllerKeys = new Set(executionFolders.keys());
      const registeredHubKeys = new Set(
        arranged
          .filter(
            (thread) =>
              serverConfigs.get(thread.environmentId)?.settings?.collaboration?.hubs?.[
                thread.id
              ] !== undefined,
          )
          .map(threadShellKey),
      );
      const childFolders = new Map<
        string,
        {
          open: boolean;
          active: boolean;
          threads: readonly EnvironmentThreadShell[];
          entries: readonly ExecutionEntry<EnvironmentThreadShell>[];
          roleView: boolean | undefined;
          team: ReadonlySet<string> | undefined;
          historyCount: number;
          visibleThreads: readonly EnvironmentThreadShell[];
          activity: ReturnType<typeof groupSidebarActivity<EnvironmentThreadShell>>;
          branches: readonly EnvironmentThreadShell[];
          direct:
            | {
                id: string;
                open: boolean;
                activity: ReturnType<typeof groupSidebarActivity<EnvironmentThreadShell>>;
              }
            | undefined;
        }
      >();
      for (const key of arrangedByKey.keys()) {
        const children = executionFolders.get(key);
        if (children === undefined) continue;
        const loadedChildren = children.flatMap((child) => {
          const row = arrangedByKey.get(child);
          return row ? [row] : [];
        });
        const siblings = applySidebarFolderOrder(
          loadedChildren,
          folderThreadOrder[sidebarFolderOrderKey(key, "children")],
          threadShellKey,
        );
        const links = automaticExecutionFolders.get(key) ?? [];
        const linked = new Set(links.map((link) => link.childKey));
        const subagents = new Set(
          links.filter((link) => link.kind === "subagent").map((link) => link.childKey),
        );
        const priorityContext = {
          links,
          routeRowThreadKey,
          routeAncestors,
          localVisits,
          filedExecutionKeys,
          childControllerKeys,
          registeredHubKeys,
          nowMs,
        };
        const priority = (thread: EnvironmentThreadShell) =>
          automaticExecutionThreadPriority(thread, priorityContext);
        const deliverableOf = (thread: EnvironmentThreadShell) => {
          const delivery = thread.source.delivery;
          return delivery?.isolated ? "isolated:" + delivery.deliverable : delivery?.deliverable;
        };
        const manualOrder = !!folderThreadOrder[sidebarFolderOrderKey(key, "children")]?.length;
        // Keep hand-placed and re-ordered rows exactly where their owner put them.
        // Only split a true hub with both confirmed branches and automatic direct work.
        const lineKeys = new Set(
          links.filter((link) => link.explicit).map((link) => link.childKey),
        );
        const splitLines =
          !manualOrder &&
          lineKeys.size > 0 &&
          siblings.every((t) => linked.has(threadShellKey(t))) &&
          siblings.some((t) => lineKeys.has(threadShellKey(t))) &&
          siblings.some((t) => !lineKeys.has(threadShellKey(t)));
        // Explicit branch links have a stable attachment order. Live updates to the
        // underlying sessions must not move the navigation targets under the pointer.
        const branches = splitLines
          ? links.flatMap((link) => {
              const child = link.explicit ? arrangedByKey.get(link.childKey) : undefined;
              return child ? [child] : [];
            })
          : EMPTY_THREADS;
        const ordered = splitLines
          ? siblings.filter((t) => !lineKeys.has(threadShellKey(t)))
          : siblings;
        const activityTime = (thread: EnvironmentThreadShell) =>
          Date.parse(resolveThreadActivityTimestamp(thread) ?? thread.createdAt) || 0;
        const team = recurringTeam(ordered, {
          keyOf: threadShellKey,
          updatedAt: activityTime,
          seatOf: (thread) => (linked.has(threadShellKey(thread)) ? teamSeat(thread) : undefined),
          isActive: (thread) => priority(thread) < 3,
          nowMs,
          available: (thread) =>
            !thread.latestUserAuthoredMessageAt &&
            !thread.goal &&
            !thread.snoozedUntil &&
            thread.settledOverride !== "settled" &&
            !["failed", "cancelled", "interrupted", "rolled_back"].includes(thread.source.status) &&
            (thread.source.status === "completed" ||
              priority(thread) === 1 ||
              thread.hasPendingApprovals ||
              thread.hasPendingUserInput),
        });
        const roles = groupSidebarExecutionRoles({
          threads: ordered,
          automatic: links,
          keyOf: threadShellKey,
          roleOf: (thread) => sidebarExecutionRole(thread.source),
          deliverableOf,
          keepVisible: (thread) => priority(thread) < 3 || !!team?.has(threadShellKey(thread)),
        });
        const executionRow = sidebarExecutionFolderRowId(key);
        const hasRoles = roles.some((entry) => entry.kind === "role");
        const roleView = hasRoles ? (roleViews[key] ?? team !== undefined) : undefined;
        const dormantKeys = selectDormantAutomaticExecutionKeys({
          ...priorityContext,
          threads: ordered,
          activeTeamKeys: roleView ? team : undefined,
        });
        const folded = new Set([
          ...dormantKeys,
          ...looseIdleOverflow(ordered, {
            keyOf: threadShellKey,
            isLoose: (thread) => {
              const threadKey = threadShellKey(thread);
              return (
                !dormantKeys.has(threadKey) &&
                !subagents.has(threadKey) &&
                (!linked.has(threadKey) || sidebarExecutionRole(thread.source) === undefined)
              );
            },
            keepVisible: (thread) => priority(thread) < 3,
            updatedAt: activityTime,
            manualOrder,
          }),
        ]);
        const hasFolded = folded.size > 0;
        const usesTaskGroups = roleView === false || team !== undefined || (!hasRoles && hasFolded);
        const rawEntries = usesTaskGroups
          ? groupSidebarTasks(roles, {
              threads: ordered,
              keyOf: threadShellKey,
              deliverableOf,
              priority,
              updatedAt: activityTime,
              team: roleView ? team : undefined,
              subagents: folded,
              manualOrder,
            })
          : hasFolded
            ? foldSidebarSubagents(roles, {
                keyOf: threadShellKey,
                priority,
                updatedAt: activityTime,
                subagents: folded,
                manualOrder,
              })
            : roles;
        const entries = foldDormantAutomaticExecutions(rawEntries, {
          dormantKeys,
          keyOf: threadShellKey,
          updatedAt: activityTime,
          manualOrder,
        });
        const containsRoute = loadedChildren.some((thread) =>
          routeAncestors.has(threadShellKey(thread)),
        );
        const visibleThreads = entries.flatMap((entry) => {
          if (entry.kind === "thread") return [entry.thread];
          return [
            ...entry.current,
            ...executionHistoryRows(
              entry.history,
              executionHistoryId(executionRow, entry),
              openExecutionRoleHistories,
            ),
          ];
        });
        const directId = executionRow + ":direct";
        const direct = splitLines
          ? {
              id: directId,
              open:
                openExecutionFolders.get(directId) ??
                ordered.some(
                  (t) =>
                    routeAncestors.has(threadShellKey(t)) ||
                    filedExecutionKeys.has(threadShellKey(t)),
                ),
              activity: groupSidebarActivity(ordered, localVisits),
            }
          : undefined;
        childFolders.set(key, {
          branches,
          direct,
          open: openExecutionFolders.get(key) ?? containsRoute,
          active: false,
          activity: { attention: [], running: [] },
          roleView,
          team,
          historyCount: entries.reduce(
            (total, entry) => total + (entry.kind === "thread" ? 0 : entry.history.length),
            0,
          ),
          threads: siblings,
          entries,
          visibleThreads: direct
            ? [...branches, ...(direct.open ? visibleThreads : [])]
            : visibleThreads,
        });
      }
      // Activity covers the whole loaded subtree, even while closed. Folder labels and
      // history counts still describe direct children, never the number of active runs.
      for (const [key, entry] of childFolders) {
        const descendants = entry.threads.flatMap((child) => [
          child,
          ...(childFolders.get(threadShellKey(child))?.threads ?? []),
        ]);
        entry.activity = groupSidebarActivity(descendants, localVisits);
        entry.active = entry.activity.running.length > 0 || entry.activity.attention.length > 0;
        const owner = arrangedByKey.get(key);
        // Include a coordinating run once in the subtree total; a lone active
        // controller already has its own status icon and needs no extra badge.
        if (entry.active && owner && sidebarActivity(owner, localVisits[key]) === "running")
          entry.activity.running.unshift(owner);
      }
      const defaultOpen =
        routeThreadOnly(arranged, routeRowThreadKey).length > 0 ||
        (!named &&
          (sourceIsCurrentDraft || (scopedProjectKeys !== null && folderGroups?.length === 1)));
      const collapsed = !(openFolders.get(projectKey) ?? defaultOpen);
      let recentRemaining = 3;
      const bands: Record<SidebarFolderBand, EnvironmentThreadShell[]> = {
        pinned: [],
        live: [],
        recent: [],
      };
      const overflow: EnvironmentThreadShell[] = [];
      for (const thread of arranged) {
        if (isSettledImportedConsultation(thread)) continue;
        const key = threadShellKey(thread);
        if (executionOwners.has(key)) continue;
        const placement = folderThreadPlacements[key];
        const section = placement?.projectKey === projectKey ? placement.section : undefined;
        const childFolder = childFolders.get(key);
        const band = sidebarFolderBand(
          {
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisits[key]),
          },
          childFolder?.active === true,
        );
        const essential =
          band !== "recent" || (childFolder !== undefined && thread.settledOverride !== "settled");
        const current = key === routeRowThreadKey && section !== "history";
        if (
          essential ||
          current ||
          section === "preview" ||
          (section !== "history" && recentRemaining > 0)
        ) {
          bands[band].push(thread);
          if (!essential && !current && section !== "preview") recentRemaining -= 1;
        } else {
          overflow.push(thread);
        }
      }
      // Closing the project hides every row without clearing pins or inner disclosure state.
      const savedPreviewOrder = folderThreadOrder[sidebarFolderOrderKey(projectKey, "preview")];
      const bandRows = [
        ["pinned", sortPinnedThreadsForSidebar(bands.pinned)],
        ["live", bands.live],
        ["recent", bands.recent],
      ] as const;
      const previewBands = new Map<string, SidebarFolderBand>();
      // A hand-made order applies inside each band, so it never holds a running row down.
      const previewThreads = collapsed
        ? []
        : bandRows.flatMap(([band, rows]) => {
            for (const thread of rows) previewBands.set(threadShellKey(thread), band);
            return applySidebarFolderOrder(rows, savedPreviewOrder, threadShellKey);
          });
      const historyOpen =
        openHistoryFolders.get(projectKey) ??
        overflow.some((thread) => routeAncestors.has(threadShellKey(thread)));
      const historyThreads =
        !collapsed && historyOpen
          ? applySidebarFolderOrder(
              overflow,
              folderThreadOrder[sidebarFolderOrderKey(projectKey, "history")],
              threadShellKey,
            )
          : EMPTY_THREADS;
      const visibleRows = visibleProjectRows(
        [...previewThreads, ...historyThreads],
        childFolders,
        threadShellKey,
      );
      return [
        {
          group,
          named,
          collapsed,
          historyOpen,
          historyScopes,
          loadHistory: !collapsed && (historyOpen || named),
          unloadedCount: unloaded,
          moreCount: overflow.length + unloaded,
          familyThreads: arranged,
          childFolders,
          visibleRows,
          previewThreads,
          previewBands,
          historyThreads,
          hiddenThreads: collapsed ? arranged : EMPTY_THREADS,
          overflow,
        },
      ];
    }) ?? null;
  const orderedThreads =
    projectFolders !== null
      ? projectFolders.flatMap((folder) => folder.visibleRows)
      : [
          ...pinnedThreads,
          ...activeThreads,
          ...visibleWorkingThreads,
          ...visibleSnoozedThreads,
          ...renderedSettledThreads,
        ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    threads,
    workingShelfEnabled,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        count: current.count + SETTLED_TAIL_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    projectFolders,
    toggleProjectFolder: (projectKey: string, collapsed: boolean) =>
      setOpenFolders((current) => new Map(current).set(projectKey, collapsed)),
    toggleProjectHistory: (projectKey: string, open: boolean) =>
      setOpenHistoryFolders((current) => new Map(current).set(projectKey, open)),
    toggleExecutionFolder: (controllerKey: string, open: boolean) =>
      setOpenExecutionFolders((current) => new Map(current).set(controllerKey, open)),
    openExecutionRoleHistories,
    setRoleView: (controller: string, showRoles: boolean) =>
      setRoleViews((previous) => ({ ...previous, [controller]: showRoles })),
    toggleExecutionRoleHistory: (rowId: string) =>
      setOpenExecutionRoleHistories((current) => {
        const next = new Set(current);
        if (next.delete(rowId)) next.delete(rowId + ":all");
        else next.add(rowId);
        return next;
      }),
    keepFiledExecutionVisible: (threadKey: string) =>
      setFiledExecutionKeys((current) => new Set(current).add(threadKey)),
    setFolderThreadOrder,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map([
      ...threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
      ...activeThreads.map(
        (thread) => [threadShellKey(thread), activeThreadSortKey(thread)] as const,
      ),
    ]),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    includedExecutionKeys,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
  } = input;
  const preciseNow = new Date().toISOString();
  const visible = filterSidebarV2VisibleThreads(threads, scopedProjectKeys, delegatedUnderParent);
  if (includedExecutionKeys.size > 0) {
    const visibleKeys = new Set(visible.map(threadShellKey));
    for (const thread of threads) {
      const key = threadShellKey(thread);
      if (
        !visibleKeys.has(key) &&
        includedExecutionKeys.has(key) &&
        thread.archivedAt === null &&
        thread.deletedAt === null
      )
        visible.push(thread);
    }
  }
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const section = resolveSidebarThreadSection({
        snoozed: configLoaded && effectiveSnoozed(thread, { now: preciseNow }),
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "settled"
          ? settled
          : section === "pinned"
            ? pinned
            : inbox(thread)
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = workingShelfEnabled
    ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
    : sortThreadsForSidebar(active);
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads: sortWorkingThreadsBySend(working),
    snoozedThreads: snoozed.toSorted(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil ?? null) -
        firstValidTimestampMs(right.snoozedUntil ?? null),
    ),
    settledThreads: sortSettledThreads(settled),
    visibleThreads: visible,
    snoozeNow: preciseNow,
  };
}

/** The sidebar's scope per environment: the scoped projects there, or every project. */
function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopedProjectKeys: ReadonlySet<string> | null,
): ReadonlyArray<OlderSettledScope> {
  if (scopedProjectKeys === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const prefix = `${environmentId}:`;
    const projectIds = [...scopedProjectKeys].flatMap((key) =>
      key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

function ProjectFolderHistory({ scopes }: { scopes: ReadonlyArray<OlderSettledScope> }) {
  const gt = useGT();
  const shelf = useOlderSettledShelf({ scopes, expanded: true, visibleCount: Infinity });
  useOlderSettledShelfGrowth(shelf, EMPTY_THREADS);
  if (shelf.failed) {
    return (
      <li>
        <button type="button" onClick={shelf.retry}>
          {gt("Could not load older threads. Retry")}
        </button>
      </li>
    );
  }
  return shelf.loading ? (
    <li className="px-2 text-xs text-sidebar-muted-foreground">{gt("Loading")}</li>
  ) : null;
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups() {
  const gt = useGT();
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  const projectGroupByScopeKey = new Map(
    projectGroups.map((project) => [project.projectKey, project] as const),
  );
  const projectScopeItems = [
    { value: ADD_PROJECT_SCOPE_ITEM_VALUE, label: gt("Add project") },
    { value: "all", label: gt("All projects") },
    ...pickableProjectGroups(projectGroups).map((project) => ({
      value: project.projectKey,
      label: project.displayName,
    })),
  ];
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems,
  };
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  return threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const messages = useMessages();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems: lookupProjectScopeItems,
  } = useSidebarLookups();
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
    prepareDeletion,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy thread ID"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const automaticExecutionSince = boringSidebarEnabled ? sidebarAutomaticExecutionSince() : null;
  const executionSnapshotHints = useSidebarExecutionSnapshotHints(automaticExecutionSince !== null);
  const [folderThreadPlacements, setFolderThreadPlacements] = useSidebarFolderThreadPlacement();
  const [savedExecutionFolders, setSavedExecutionFolders] = useSidebarExecutionFolders();
  const allFolderKeys = sidebarDisplayFolderKeys(projectGroups);
  const placedThreadKeys = boringSidebarEnabled
    ? [
        ...new Set([
          ...Object.keys(folderThreadPlacements),
          ...Object.entries(savedExecutionFolders).flatMap(([key, members]) => [key, ...members]),
        ]),
      ]
        .sort()
        .join("\n")
    : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep older moved rows loaded even when their original folder stays closed
  useEffect(() => {
    if (!placedThreadKeys) return;
    const releases = placedThreadKeys.split("\n").flatMap((key) => {
      const ref = parseScopedThreadKey(key);
      return ref ? [threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId)] : [];
    });
    return () => releases.forEach((release) => release());
  }, [placedThreadKeys]);
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const [projectScopeMenuState, dispatchProjectScopeMenu] = useReducer(
    reduceSidebarProjectScopeMenuState,
    { open: false, query: "" },
  );
  const projectScopeFilter = useComboboxFilter();
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [activityFilter, setActivityFilter] = useState<SidebarActivityFilter>("all");
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const priorTreeScroll = useRef<{
    top: number;
    scope: string | null;
  } | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const dragScrollRef = useRef<{ readonly viewport: Element; readonly top: number } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = () => openCommandPalette({ open: "add-project" });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = (keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const scopeGroups = pickableProjectGroups(projectGroups);
  const archivedProjectKeys = new Set(
    projectGroups.filter((project) => project.archived).map((project) => project.projectKey),
  );
  const chosenProjectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  }).filter((key) => !archivedProjectKeys.has(key));
  const chosenProjectGroups = scopeGroups.filter((project) =>
    chosenProjectScopeKeys.includes(project.projectKey),
  );
  const chosenScopeProjectKeys =
    chosenProjectGroups.length === 0
      ? null
      : new Set(
          chosenProjectGroups.flatMap((project) =>
            project.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
        );
  const threads = useQuietThreadShells();
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const hasSearchText = threadSearchQuery.trim().length > 0;
  const isSearchingThreads = hasSearchText || activityFilter !== "all";
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  // History, the palette and links can open a thread the scope hides or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const executionCandidates = boringSidebarEnabled
    ? filterSidebarV2VisibleThreads(threads, null, delegatedUnderParent)
    : EMPTY_THREADS;
  const executionCandidateKeys = new Set(executionCandidates.map(threadShellKey));
  const nativeExecutionCounts = boringSidebarEnabled
    ? getSidebarExecutionNativeCounts(executionCandidates, savedExecutionFolders)
    : new Map<string, number>();
  const executionSourceThreads =
    nativeExecutionCounts.size > 0 || Object.keys(savedExecutionFolders).length > 0
      ? threads.filter((thread) => thread.archivedAt === null && thread.deletedAt === null)
      : executionCandidates;
  const pinnedExecutionFolders = boringSidebarEnabled
    ? resolveSidebarExecutionFolders(executionSourceThreads, savedExecutionFolders)
    : new Map<string, readonly string[]>();
  const { links: hubSidebarLinks, rootHubKeys } = deriveHubSidebarLinks(serverConfigs, threads);
  const { folders: executionFolders, automatic: automaticExecutionFolders } =
    groupSidebarAutomaticExecutions({
      links: mergeSidebarExecutionHints(
        executionSnapshotHints,
        threads,
        automaticExecutionSince,
        hubSidebarLinks,
      ),
      manualFolders: pinnedExecutionFolders,
      manuallyPlacedKeys: new Set(Object.keys(folderThreadPlacements)),
      availableControllers: executionCandidateKeys,
      sinceMs: automaticExecutionSince,
      rootHubKeys,
    });
  const executionOwners = new Map<string, string>();
  for (const [owner, children] of executionFolders) {
    if (!executionCandidateKeys.has(owner)) continue;
    for (const child of children) executionOwners.set(child, owner);
  }
  const routeRowThreadKey =
    routeThreadRef === null || routeThreadKey === null
      ? null
      : boringSidebarEnabled &&
          (executionOwners.has(routeThreadKey) ||
            folderThreadPlacements[routeThreadKey] !== undefined)
        ? routeThreadKey
        : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const routeOwner =
    routeRowThreadKey === null ? undefined : rootExecutionOwner(routeRowThreadKey, executionOwners);
  const routeScopeKey = routeOwner ?? routeRowThreadKey;
  const routePlacementKey =
    routeScopeKey === null ? undefined : folderThreadPlacements[routeScopeKey]?.projectKey;
  const chosenKeysForReveal =
    boringSidebarEnabled &&
    routePlacementKey !== undefined &&
    allFolderKeys.has(routePlacementKey) &&
    chosenScopeProjectKeys !== null
      ? sidebarDisplayFolderKeys(chosenProjectGroups).has(routePlacementKey)
        ? null
        : new Set<string>()
      : chosenScopeProjectKeys;
  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRowThreadKey,
    routeKeyInPlace,
    isSearching: isSearchingThreads,
    scopedProjectKeys: chosenKeysForReveal,
    delegatedUnderParent,
    findThread: (key) =>
      threads.find(
        (candidate) =>
          threadShellKey(candidate) === (rootExecutionOwner(key, executionOwners) ?? key),
      ),
  });
  const projectScopeKeys = revealWidensScope ? [] : chosenProjectScopeKeys;
  const projectScopeKey = projectScopeKeys.length === 0 ? null : projectScopeKeys.join("\n");
  const toggleProjectScopeKey = (key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    );
  // The widened scope outlives the reveal, so it is written back to the persisted
  // scope. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide a widening, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened project scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (!revealWidensScope) return;
    clearSelection();
    setPersistedProjectScopeKeys([]);
  }, [clearSelection, revealWidensScope, setPersistedProjectScopeKeys]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRowThreadKey, routeKeyInPlace);
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  // Pinning from a row keeps rows in place while the menu is open.
  const projectScopeItems = useOrderWhileOpen(
    lookupProjectScopeItems,
    (item) => item.value,
    projectScopeMenuState.open,
  );
  const selectedProjectScopeItem =
    projectScopeKeys.length > 1
      ? null
      : (projectScopeItems.find((item) => item.value === (projectScopeKeys[0] ?? "all")) ??
        projectScopeItems.find((item) => item.value === "all")!);
  const filteredProjectScopeItems = filterSidebarProjectScopeItems({
    items: projectScopeItems,
    query: projectScopeMenuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });
  const scopedProjectGroups = revealWidensScope ? [] : chosenProjectGroups;
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const scopedProjectKeys = revealWidensScope ? null : chosenScopeProjectKeys;
  const threadSearch = useThreadSearch(
    connectedEnvironmentIds,
    threadSearchQuery,
    scopedProjectGroups.length === 0
      ? {}
      : { projectIds: scopedProjectRefs.map((projectRef) => projectRef.projectId) },
  );
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (
        draftTerminalLabel(session, draftTerminalLabels) === null &&
        !composerDraftHasUserContent(store.draftsByThreadKey[draftKey])
      ) {
        continue;
      }
      if (
        scopedProjectKeys !== null &&
        !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const {
    canPinProjectGroup: canPinProject,
    setProjectGroupPinned,
    toggleProjectGroupPin,
  } = useProjectPin();
  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchProjectScopeMenu({ type: "project-settings-opened" });
      openProjectSettings(projectGroup);
    },
  );
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [group],
      preferredProjectRef: resolveThreadActionProjectRef({
        ...newThreadContext,
        activeThread: newThreadContext.activeThread ?? undefined,
      }),
    });
    const target = entry?.targetProject ?? group;
    void handleNewThread(scopeProjectRef(target.environmentId, target.id));
  });
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt("New thread") },
              { id: "copy-path", label: gt("Copy path") },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt("Unpin project"), icon: "pin-off" }
                      : { id: "pin", label: gt("Pin project"), icon: "pin" },
                  ]
                : []),
              { id: "project-settings", label: gt("Project settings"), icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );

  const {
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    toggleProjectHistory,
    toggleExecutionFolder,
    openExecutionRoleHistories,
    setRoleView,
    toggleExecutionRoleHistory,
    keepFiledExecutionVisible,
    setFolderThreadOrder,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
  } = useSidebarThreads({
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads: listedThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    routeDraftProjectKey:
      routeDraftThread == null
        ? null
        : `${routeDraftThread.environmentId}:${routeDraftThread.projectId}`,
    departingThreadKey,
    allFolderKeys,
    folderThreadPlacements,
    executionFolders,
    executionOwners,
    automaticExecutionFolders,
    localVisits,
    folderGroups: boringSidebarEnabled
      ? scopedProjectGroups.length === 0
        ? // An archived project keeps a folder for its active threads, below the rest.
          [...scopeGroups, ...projectGroups.filter((project) => project.archived)]
        : scopedProjectGroups
      : null,
    keepEmptyFolders: (group) =>
      scopedProjectGroups.length > 0 || (group.pinned && !group.archived),
  });
  const completedProjectChildren =
    projectFolders === null
      ? null
      : completedChildrenByProject(
          threads.filter((thread) => {
            const key = threadShellKey(thread);
            return !executionOwners.has(key) && folderThreadPlacements[key] === undefined;
          }),
          delegatedUnderParent,
        );

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // already shown keep their places while slower environments answer.
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchableThreads.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread ? threadSearchSubject(thread, null) : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchSidebarThreads(searchableThreads, threadSearchQuery, new Set(messageOrder.keys));
  const searchOwners = new Map<string, string>();
  if (isSearchingThreads && executionOwners.size > 0) {
    for (const thread of searchableThreads) {
      if (executionFolders.has(threadShellKey(thread)))
        searchOwners.set(threadShellKey(thread), thread.title);
    }
  }
  const queryWords = foldSearchQuery(threadSearchQuery);
  const roleLabels = useExecutionRoleLabels();
  const extraResults: EnvironmentThreadShell[] = [];
  if (queryWords && !queryWords.startsWith('"')) {
    const ranked = new Set([...threadTitleResults, ...threadContentResults]);
    const words = queryWords.split(" ");
    for (const thread of searchableThreads) {
      if (ranked.has(thread)) continue;
      const instance = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
      const provider = providerEntriesByEnvironment.get(thread.environmentId)?.get(instance);
      const project = projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`);
      const ancestors = [...executionAncestors(threadShellKey(thread), executionOwners)].slice(1);
      const role = sidebarExecutionRole(thread.source);
      const metadata = foldSearchQuery(
        [
          project,
          thread.source.delivery?.label,
          thread.source.delivery?.deliverable,
          thread.source.delivery?.workstream,
          role,
          role && roleLabels[role],
          provider?.displayName,
          thread.runtime?.providerName,
          thread.modelSelection.model,
          ...ancestors.map((owner) => searchOwners.get(owner)),
        ]
          .filter(Boolean)
          .join(" "),
      );
      if (
        words.some((word) => metadata.includes(word)) &&
        words.every(
          (word) => metadata.includes(word) || foldSearchQuery(thread.title).includes(word),
        )
      ) {
        extraResults.push(thread);
      }
    }
  }
  const matchingThreads = hasSearchText
    ? [...threadTitleResults, ...threadContentResults, ...extraResults]
    : searchableThreads;
  const activityRows = groupSidebarActivity(matchingThreads, localVisits);
  const filtered =
    activityFilter === "all"
      ? undefined
      : groupFilteredThreads(
          activityFilter === "pinned"
            ? sortPinnedThreadsForSidebar(matchingThreads.filter((t) => t.pinnedAt != null))
            : activityRows[activityFilter],
          projectFolders,
          executionOwners,
          searchOwners,
          threadShellKey,
        );
  const threadSearchResults = filtered?.threads ?? (hasSearchText ? matchingThreads : []);
  const controller = routeOwner
    ? threads.find((row) => threadShellKey(row) === routeOwner)
    : undefined;
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = threadSearchResults.map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const activeSearchResultIndex = Math.max(
    0,
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey),
  );
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = threadSearchResults.length;
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
  );
  // Draft rows sit above the threads, so jumps and traversal reach them first.
  // Search hides them, so they drop out while it is open.
  const listedDraftIds = isSearchingThreads ? EMPTY_DRAFT_IDS : draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const orderedRowKeys = isSearchingThreads
    ? threadSearchResultKeys
    : [...draftIdByRowKey.keys(), ...orderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    setSelectionAnchor(scopedThreadKey(threadRef));
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const clearThreadSearch = () => {
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  };
  const rememberTreePosition = () => {
    if (isSearchingThreads) return;
    const viewport = sidebarContentRef.current?.closest("[data-slot=scroll-area-viewport]");
    if (viewport)
      priorTreeScroll.current = {
        top: viewport.scrollTop,
        scope: projectScopeKey,
      };
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a temporary filter replaces the entire tree; restore its viewport only when cancelling in place
  useLayoutEffect(() => {
    if (isSearchingThreads) return;
    const saved = priorTreeScroll.current;
    priorTreeScroll.current = null;
    if (saved && saved.scope === projectScopeKey) {
      sidebarContentRef.current
        ?.closest("[data-slot=scroll-area-viewport]")
        ?.scrollTo({ top: saved.top });
    }
  }, [isSearchingThreads, projectScopeKey, priorTreeScroll, sidebarContentRef]);
  const changeActivity = (filter: SidebarActivityFilter) => {
    if (filter === activityFilter) return;
    rememberTreePosition();
    clearSelection();
    setSearchHighlightKey(null);
    setActivityFilter(filter);
    scrollSidebarToTop(sidebarContentRef.current);
    if (filter !== "all" && !isMobile) threadSearchInputRef.current?.focus({ preventScroll: true });
  };
  const revealThreadFolder = (key: string) => {
    const rootOwner = rootExecutionOwner(key, executionOwners);
    const folder = projectFolders?.find((row) =>
      row.familyThreads.some((t) => threadShellKey(t) === (rootOwner ?? key)),
    );
    if (!folder) return;
    if (folder.collapsed) toggleProjectFolder(folder.group.projectKey, true);
    for (const ancestor of executionAncestors(key, executionOwners)) {
      if (ancestor !== key) toggleExecutionFolder(ancestor, true);
    }
    const owner = executionOwners.get(key);
    const parent = owner && folder.childFolders.get(owner);
    if (parent && parent.direct && !parent.branches.some((t) => threadShellKey(t) === key))
      toggleExecutionFolder(parent.direct.id, true);
    if (folder.overflow.some((thread) => threadShellKey(thread) === (rootOwner ?? key)))
      toggleProjectHistory(folder.group.projectKey, true);
  };
  const focusSidebarRow = (rowId: string, block: ScrollLogicalPosition) =>
    requestAnimationFrame(() => {
      // A row that is fading out leaves an inert copy, which cannot take focus.
      const row = sidebarContentRef.current?.querySelector<HTMLElement>(
        `[data-sidebar-row="${CSS.escape(rowId)}"]:not([inert] *)`,
      );
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block, inline: "nearest" });
    });
  const openAttentionThread = (target: EnvironmentThreadShell) => {
    revealThreadFolder(threadShellKey(target));
    void navigateToThread(scopeThreadRef(target.environmentId, target.id));
  };
  const locateCurrentThread = () => {
    if (routeRowThreadKey === null) return;
    priorTreeScroll.current = null;
    clearThreadSearch();
    setActivityFilter("all");
    revealThreadFolder(routeRowThreadKey);
    focusSidebarRow(routeRowThreadKey, "center");
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    if (activityFilter === "all") {
      priorTreeScroll.current = null;
      clearThreadSearch();
      revealThreadFolder(threadShellKey(thread));
    } else {
      setSearchHighlightKey(threadShellKey(thread));
    }
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      if (hasSearchText) clearThreadSearch();
      else changeActivity("all");
      return;
    }
    if (threadSearchResults.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to rename thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    if (isTrailingDoubleClick(event.detail) && routeThreadKey === threadKey) {
      return;
    }
    navigateToThread(threadRef);
  };

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const currentIndex = orderedKeys.indexOf(threadKey);
    const nextCardKey =
      currentIndex === -1
        ? null
        : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
            (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
          ) ?? null);
    const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
    return nextThread
      ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
      : shell
        ? () => void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId))
        : () => void router.navigate({ to: "/" });
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef);
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to settle thread"),
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettle), [attemptSettle]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to un-settle thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to wake thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  const isContextDrag =
    dragState?.contextDrag === true ||
    (projectFolders === null && dragState?.activeSection === "working");
  const dragTargetSection =
    isContextDrag || projectFolders !== null ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    dragScrollRef.current = null;
    endThreadContextDrag();
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
      setFolderDropRow(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    const keys = selected.has(key) ? [...selected] : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (scroll && scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    setDragState((current) =>
      current === null || current.contextDrag === contextDrag
        ? current
        : { ...current, contextDrag },
    );
    if (!contextDrag) {
      endThreadContextDrag();
      return false;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt("Thread");
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = orderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to pin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to unpin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const activeSection = sectionByThreadKey.get(activeKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    dragScrollRef.current = viewport ? { viewport, top: viewport.scrollTop } : null;
    const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top - listRect.top + SIDEBAR_DRAG_LABEL_HEIGHT * scale;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      contextDrag: false,
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const hasProjectFolders = projectFolders !== null && projectFolders.length > 0;
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    if (projectFolders !== null) {
      if (!hasProjectFolders) return [];
      return [
        { kind: "marker", marker: "active-placeholder" },
        ...projectFolders.flatMap((folder) =>
          folder.visibleRows.map((thread): SidebarListItem => ({
            kind: "thread",
            key: threadShellKey(thread),
            section: sectionByThreadKey.get(threadShellKey(thread))!,
          })),
        ),
      ];
    }
    if (
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        settledCount ===
      0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(pinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(activeThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  })();
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) => (item.kind === "thread" ? item.section + ":" + item.key : item.marker))
    .join("\n");
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // Update the local list too; threadByKey already omits rows moved into collapsed shelves.
    sidebarListItems = sidebarListItemsFresh;
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    projectFolders
      ?.map((folder) => `${folder.group.projectKey}:${folder.visibleRows.length}`)
      .join("\n") ?? "",
    visibleDraftSessionCount,
    routeDraftIdForRows ?? "",
  ].join("\0");
  const listMotionAnimate =
    dragState === null && sidebarListItems.length + visibleDraftSessionCount > 0;
  // Cache on both fields so layout-key changes trigger the effect even when animate is unchanged.
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const shelfExpansionKey = [workingShelfExpanded, snoozedShelfExpanded, settledShelfExpanded].join(
    ":",
  );
  const previousShelfExpansionKeyRef = useRef(shelfExpansionKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Shelf rows would travel over stationary headers below the bottom-anchored shelf.
    const shelvesUnchanged = previousShelfExpansionKeyRef.current === shelfExpansionKey;
    previousShelfExpansionKeyRef.current = shelfExpansionKey;
    listMotionRef.current?.update(listMotionPass.animate && shelvesUnchanged);
  }, [listMotionPass, shelfExpansionKey]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    if (projectFolders !== null) {
      const target = event.over ? String(event.over.id) : null;
      setFolderDropRow(target !== String(event.active.id) ? target : null);
      return;
    }
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    setDragState((current) =>
      current === null || current.activeKey !== String(event.active.id)
        ? current
        : { ...current, targetSection: target?.section ?? null },
    );
  };
  const sortableIds =
    projectFolders === null ? sidebarListItems.map(sidebarListItemId) : orderedThreadKeys;
  type FolderDragGroup = { projectKey: string; key: string; title: string; threads: string[] } & (
    | { section: SidebarFolderPlacement["section"] }
    | { section: "execution"; controllerKey: string }
  );
  const folderDragGroupByThread = new Map<string, FolderDragGroup>();
  const executionLaneByThread = new Map<string, string>();
  const teamRows = new Set<string>();
  const folderDragHeaders = new Map<ReturnType<typeof sidebarFolderDropId>, FolderDragGroup>();
  for (const folder of projectFolders ?? []) {
    for (const [section, rows] of [
      ["preview", folder.previewThreads],
      ["history", folder.historyThreads],
    ] as const) {
      const projectKey = folder.group.projectKey;
      const group = {
        key: sidebarFolderOrderKey(projectKey, section),
        projectKey,
        section,
        title: folder.group.displayName,
        threads: rows.map(threadShellKey),
      };
      folderDragHeaders.set(sidebarFolderDropId(projectKey, section), group);
      for (const key of group.threads) {
        folderDragGroupByThread.set(key, group);
        const band = folder.previewBands.get(key);
        if (section === "preview" && band) executionLaneByThread.set(key, band);
      }
    }
    // Parents must be registered before their children, even when a child had a
    // newer timestamp and arrived first in the environment snapshot.
    for (const parent of folder.visibleRows) {
      const controllerKey = threadShellKey(parent);
      const children = folder.childFolders.get(controllerKey);
      if (!children || !folderDragGroupByThread.has(controllerKey)) continue;
      const group = {
        key: sidebarFolderOrderKey(controllerKey, "children"),
        projectKey: folder.group.projectKey,
        section: "execution" as const,
        controllerKey,
        title: threadByKey.get(controllerKey)?.title ?? folder.group.displayName,
        threads: children.open ? children.visibleThreads.map(threadShellKey) : [],
      };
      folderDragHeaders.set(sidebarExecutionDropId(controllerKey), group);
      if (children.open) {
        for (const entry of children.entries) {
          if (entry.kind === "thread") continue;
          const lane = entry.kind === "tasks" ? (entry.team ? "tasks-team" : "tasks") : entry.role;
          for (const thread of entry.current) {
            const rowKey = threadShellKey(thread);
            executionLaneByThread.set(rowKey, lane);
            if (entry.kind === "tasks" && entry.team && children.team?.has(rowKey))
              teamRows.add(rowKey);
          }
          for (const thread of entry.history)
            executionLaneByThread.set(threadShellKey(thread), lane + ":history");
        }
      }
      for (const key of group.threads) folderDragGroupByThread.set(key, group);
    }
  }
  const [folderDropRow, setFolderDropRow] = useState<string | null>(null);
  const folderDropGroup = (target: string) =>
    isSidebarFolderDropId(target)
      ? folderDragHeaders.get(target)
      : folderDragGroupByThread.get(target);
  const validFolderDrop = (source: string, target: string) => {
    if (source === target) return false;
    const thread = threadByKey.get(source);
    const destination = folderDropGroup(target);
    if (!thread || !destination) return false;
    if (destination.section === "execution") {
      if (
        !isSidebarFolderDropId(target) &&
        folderDragGroupByThread.get(source) === destination &&
        executionLaneByThread.get(source) !== executionLaneByThread.get(target)
      ) {
        return false;
      }
      return source !== destination.controllerKey && !executionFolders.has(source);
    }
    // Pinned, running and idle rows keep their own stretch; dragging sorts within it.
    if (
      destination.section === "preview" &&
      !isSidebarFolderDropId(target) &&
      folderDragGroupByThread.get(source) === destination &&
      executionLaneByThread.get(source) !== executionLaneByThread.get(target)
    )
      return false;
    return (
      destination.section !== "history" ||
      (!executionFolders.has(source) &&
        thread.pinnedAt === null &&
        !isThreadWorking(thread) &&
        !["approval", "input", "request"].includes(resolveSidebarThreadStatus(thread)))
    );
  };
  const [folderOrderAnnouncement, setFolderOrderAnnouncement] = useState("");
  const moveFolderThread = (source: string, target: string) => {
    const original = folderDragGroupByThread.get(source);
    const group = folderDropGroup(target);
    const thread = threadByKey.get(source);
    if (!original || !group || !thread || !validFolderDrop(source, target)) return;
    const sameGroup = original === group;
    const isHeader = isSidebarFolderDropId(target);
    const destinationKeys =
      group.section === "execution" && isHeader
        ? (executionFolders.get(group.controllerKey) ?? group.threads)
        : group.threads;
    const next =
      sameGroup && !isHeader
        ? moveSidebarFolderThread(group.threads, source, target)
        : insertSidebarFolderThread(destinationKeys, source, isHeader ? null : target);
    if (!next || (sameGroup && next.every((key, index) => key === group.threads[index]))) return;
    setFolderThreadOrder((current) => ({ ...current, [group.key]: next }));
    if (!sameGroup) {
      if (original.section === "execution" || group.section === "execution") {
        setSavedExecutionFolders((current) => {
          const changed = { ...current };
          if (original.section === "execution") {
            const children =
              current[original.controllerKey] ?? executionFolders.get(original.controllerKey) ?? [];
            changed[original.controllerKey] = children.filter((key) => key !== source);
          }
          if (group.section === "execution") {
            const children =
              current[group.controllerKey] ?? executionFolders.get(group.controllerKey) ?? [];
            changed[group.controllerKey] = insertSidebarFolderThread(
              children,
              source,
              isHeader ? null : target,
            );
          }
          return changed;
        });
      }
      if (group.section === "execution") {
        keepFiledExecutionVisible(source);
        toggleExecutionFolder(group.controllerKey, true);
      } else {
        const section = group.section;
        setFolderThreadPlacements((current) => ({
          ...current,
          [source]: { projectKey: group.projectKey, section },
        }));
      }
      toggleProjectFolder(group.projectKey, true);
      if (group.section === "history") toggleProjectHistory(group.projectKey, true);
    }
    setFolderOrderAnnouncement(
      gt("Moved {title} to position {position} of {count} in {folder}.", {
        title: thread.title,
        position: next.indexOf(source) + 1,
        count: next.length,
        folder: group.title,
      }),
    );
  };
  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const { settledOrder: draggedSettledOrder, activeOrder: draggedActiveOrder } =
    dragState === null
      ? NO_DRAGGED_ORDERS
      : resolveDraggedOrders({
          drag: dragState,
          threadByKey,
          settledThreads,
          activeThreads,
          workingShelfEnabled,
        });
  const sidebarSortingStrategy =
    projectFolders !== null && !isContextDrag
      ? (args: Parameters<typeof verticalListSortingStrategy>[0]) => {
          const source = sortableIds[args.activeIndex];
          const target = sortableIds[args.overIndex];
          if (
            source === undefined ||
            target === undefined ||
            folderDragGroupByThread.get(source) !== folderDragGroupByThread.get(target) ||
            executionLaneByThread.get(source) !== executionLaneByThread.get(target)
          )
            return null;
          return verticalListSortingStrategy(args);
        }
      : createSidebarSortingStrategy({
          items: sidebarListItems,
          enabled: !isContextDrag,
          boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
          settledOrder: draggedSettledOrder,
          ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
          settledExpanded: settledShelfExpanded,
          settledVisibleCount,
          routeThreadKey: routeRowThreadKey,
          snoozedThreadCount: snoozedThreads.length,
        });
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = (() => {
    if (projectFolders !== null)
      return (args: Parameters<typeof pointerWithin>[0]) => {
        const active = String(args.active.id);
        if (!folderDragGroupByThread.has(active)) return [];
        const [target] = pointerWithin(args);
        return target && validFolderDrop(active, String(target.id)) ? [target] : [];
      };
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveSidebarDropTarget(sidebarListItems, draggedThreadKey, id);
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement: serverConfigs.has(source.environmentId),
            target,
            pinnedOrder: pinnedKeys,
            pinnedKeysById,
            reorderableKeys: draggableThreadKeys,
            activeOrder: activeKeys,
            activeKeysById,
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered: workingShelfEnabled,
          }).kind !== "none"
        );
      },
      {
        items: sidebarListItems,
        activationY: dragActivationY ?? null,
      },
    );
  })();
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (projectFolders !== null) {
      if (event.over) moveFolderThread(String(event.active.id), String(event.over.id));
      return;
    }
    const activeKey = String(event.active.id);
    const activeSection = sectionByThreadKey.get(activeKey);
    const target =
      event.over === null
        ? null
        : resolveSidebarDropTarget(sidebarListItems, activeKey, String(event.over.id));
    const activeThread = threadByKey.get(activeKey);
    if (activeSection === undefined || target === null || activeThread === undefined) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection,
      activePinned: activeThread.pinnedAt != null,
      activeSettled: activeThread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(activeThread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys: draggableThreadKeys,
      activeOrder: activeKeys,
      activeKeysById,
      activeReorderableKeys: activeReorderableThreadKeys,
      activeTimeOrdered: workingShelfEnabled,
    });
    if (plan.kind === "none") return;
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: activeSection,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      // Stored keys, not sort keys: an unpinned row gaining its implied key is not a foreign write.
      keysAtDrop:
        target.section === "active"
          ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
          : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), gt("Failed to settle thread")).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt("Failed to unpin thread"))))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt("Failed to un-settle thread")))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt("Failed to wake thread"))))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt("Failed to pin thread"),
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        if (
          !(await run(
            (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
              scopeThreadRef(thread.environmentId, thread.id),
              assignment.orderKey,
            ),
            plan.kind === "move-active"
              ? gt("Failed to reorder active threads")
              : gt("Failed to reorder pinned threads"),
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    if (navigateAfterSnooze) departRouteThread(threadKey);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      stayOnRouteThread(threadKey);
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    } else {
      stayOnRouteThread(threadKey);
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to snooze thread"),
              description: thrownErrorMessage(outcome.error, m) ?? gt("An error occurred."),
            }),
          );
          return;
        }
      })();
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: gt("Settle ({count})", { count }),
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
            },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: gt("Snooze ({count})", { count }),
                    disabled: !canOperateThreads(selectedThreads, true),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: preset.label,
                        detail: preset.whenLabel,
                        disabled: !canOperateThreads(selectedThreads, true),
                      })),
                      {
                        id: "snooze:custom",
                        label: gt("Custom…"),
                        separatorBefore: snoozePresets.length > 0,
                        disabled: !canOperateThreads(selectedThreads, true),
                      },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            { id: "mark-unread", label: gt("Mark unread ({count})", { count }) },
            {
              id: "delete",
              label: gt("Delete ({count})", { count }),
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (
        clicked.value !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(clicked.value))
      )
        return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
              );
        if (preset) {
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? gt(
                        "{count, plural, one {Failed to snooze {count} thread} other {Failed to snooze {count} threads}}",
                        { count: failures.length },
                      )
                    : gt("Failed to snooze threads"),
                description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          if (thread) markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      const prepared = await settlePromise(() =>
        prepareDeletion(
          threadKeys.flatMap((key) => {
            const ref = parseScopedThreadKey(key);
            return ref ? [ref] : [];
          }),
        ),
      );
      if (prepared._tag === "Failure") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description:
              thrownErrorMessage(squashAtomCommandFailure(prepared), m) ?? gt("An error occurred."),
          }),
        );
        return;
      }
      const { scopes, covered } = prepared.value;
      const roots = threadKeys.filter((key) => !covered.has(key));
      if (roots.length === 0) return;
      if (confirmThreadDelete || covered.size) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("{count, plural, one {Delete {count} thread?} other {Delete {count} threads?}}", {
                count: roots.length,
              }),
              ...(covered.size
                ? [
                    gt(
                      "This also permanently deletes {count} execution threads, including any archived ones.",
                      { count: covered.size },
                    ),
                  ]
                : []),
              gt("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: roots.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
            ...(scopes.has(threadKey) ? { confirmedScope: scopes.get(threadKey)! } : {}),
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const currentFolder = folderDragGroupByThread.get(threadKey);
        const folderDestinations =
          currentFolder && !fromSearch
            ? [...folderDragHeaders].flatMap(([id, candidate]) => {
                if (candidate === currentFolder || !validFolderDrop(threadKey, id)) return [];
                return [
                  {
                    id,
                    label:
                      candidate.section === "history"
                        ? gt("{project} / More threads", { project: candidate.title })
                        : candidate.section === "execution"
                          ? gt("{thread} / Execution threads", { thread: candidate.title })
                          : candidate.title,
                  },
                ];
              })
            : [];
        const envHubs =
          serverConfigs.get(threadRef.environmentId)?.settings?.collaboration?.hubs ?? {};
        const isRegisteredHub = envHubs[thread.id] !== undefined;
        const canWriteSettings =
          configLoaded && readEnvironmentScope(threadRef.environmentId, AuthSettingsWriteScope);
        const threadIsIdle = threadRuntimeCanArchive(thread.runtime);
        const adoptedUnderRootId = Object.entries(envHubs).find(
          ([rootId, hub]) => rootId !== thread.id && hub.lines?.[thread.id] !== undefined,
        )?.[0] as ThreadId | undefined;
        const hasOwnHubChildren =
          Object.values(envHubs).some((hub) => hub.parent === thread.id) ||
          Object.keys(envHubs[thread.id]?.lines ?? {}).length > 0;
        const attachableRootHubs =
          canWriteSettings &&
          !hasOwnHubChildren &&
          adoptedUnderRootId === undefined &&
          envHubs[thread.id]?.parent === undefined &&
          sidebarExecutionRole(thread.source) === undefined
            ? Object.entries(envHubs)
                .filter(([rootId, hub]) => {
                  if (rootId === thread.id || hub.parent !== undefined) return false;
                  const rootThread = threads.find(
                    (candidate) =>
                      candidate.environmentId === threadRef.environmentId &&
                      candidate.id === rootId,
                  );
                  if (!rootThread || rootThread.projectId !== thread.projectId) return false;
                  const branchCount = new Set([
                    ...Object.entries(envHubs)
                      .filter(([id, h]) => h.parent === rootId && id !== rootId)
                      .map(([id]) => id),
                    ...Object.keys(hub.lines ?? {}),
                  ]).size;
                  return branchCount < 3;
                })
                .map(([rootId]) => ({
                  id: `attach-hub-line:${rootId}` as `attach-hub-line:${string}`,
                  label: gt("Attach to hub: {title}", {
                    title:
                      threads.find(
                        (candidate) =>
                          candidate.environmentId === threadRef.environmentId &&
                          candidate.id === rootId,
                      )?.title ?? rootId,
                  }),
                }))
            : [];
        const hubMenuItems = [
          ...(canWriteSettings &&
          threadIsIdle &&
          (isRegisteredHub || sidebarExecutionRole(thread.source) === undefined)
            ? [
                {
                  id: isRegisteredHub ? ("disable-hub" as const) : ("enable-hub" as const),
                  label: isRegisteredHub
                    ? gt("Disable coordinator hub")
                    : gt("Set as coordinator hub"),
                },
              ]
            : []),
          ...(canWriteSettings && adoptedUnderRootId !== undefined
            ? [{ id: "detach-hub-line" as const, label: gt("Detach from coordinator hub") }]
            : []),
          ...(attachableRootHubs.length === 1
            ? [attachableRootHubs[0]!]
            : attachableRootHubs.length > 1
              ? [
                  {
                    id: "attach-hub-line-menu" as const,
                    label: gt("Attach to coordinator hub"),
                    children: attachableRootHubs,
                  },
                ]
              : []),
        ];
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              ...hubMenuItems,
              ...(currentFolder &&
              !fromSearch &&
              currentFolder.section !== "execution" &&
              !executionFolders.has(threadKey)
                ? [{ id: "create-execution-folder" as const, label: gt("Create execution folder") }]
                : []),
              ...(folderDestinations.length > 0
                ? [
                    {
                      id: "sidebar-folder-destinations" as const,
                      label: gt("Move to sidebar folder"),
                      children: folderDestinations,
                    },
                  ]
                : []),
              ...buildThreadActionMenuItems({
                canOperate: readEnvironmentScope(
                  threadRef.environmentId,
                  AuthOrchestrationOperateScope,
                ),
                canTriage: threadTriagePermitted(threadRef.environmentId),
                branch: thread.branch ?? null,
                // An archived project is not a filter choice.
                projectFilter:
                  threadProjectGroup && !threadProjectGroup.archived
                    ? {
                        label: threadProjectGroup.displayName,
                        isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                      }
                    : null,
                isPinned,
                isSettled,
                autoSettleEnabled: thread.autoSettleDisabledAt == null,
                isSnoozed,
                canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
                isRegeneratingTitle,
                isRunning: !threadRuntimeCanArchive(thread.runtime),
                hasCompletedRun: thread.latestRun?.completedAt != null,
                canShareWithGuest: appAtomRegistry.get(
                  canShareWithGuestAtom(threadRef.environmentId),
                ),
                canTurnIntoProject: canTurnThreadIntoProject(threadRef),
                canRename: !fromSearch,
                supports: {
                  settlement: configLoaded,
                  autoSettleOptOut: supportsAutoSettleOptOut,
                  snooze: configLoaded,
                  pinning: configLoaded,
                  titleRegeneration: configLoaded,
                },
                snoozePresets,
              }),
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (clicked.value === "enable-hub") {
          const project = projects.find(
            (candidate) =>
              candidate.environmentId === threadRef.environmentId &&
              candidate.id === thread.projectId,
          );
          if (!project?.workspaceRoot) return;
          const sep = project.workspaceRoot.includes("\\") ? "\\" : "/";
          const slug =
            thread.title
              .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
              .replace(/\s+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 40) || thread.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(-12);
          const ledger = `${project.workspaceRoot.replace(/[\\/]+$/, "")}${sep}.t3-hubs${sep}${slug}${sep}ledger.md`;
          void runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            {
              environmentId: threadRef.environmentId,
              input: {
                patch: {
                  collaboration: {
                    hubs: {
                      [thread.id]: {
                        ledger,
                        since: new Date().toISOString(),
                      },
                    },
                  },
                },
              },
            },
            { reportFailure: true },
          );
          return;
        }
        if (clicked.value === "disable-hub") {
          void runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            {
              environmentId: threadRef.environmentId,
              input: {
                patch: {
                  collaboration: {
                    hubs: {
                      [thread.id]: null,
                    },
                  },
                },
              },
            },
            { reportFailure: true },
          );
          return;
        }
        if (clicked.value === "detach-hub-line") {
          const rootHub =
            adoptedUnderRootId === undefined ? undefined : envHubs[adoptedUnderRootId];
          if (!rootHub || adoptedUnderRootId === undefined) return;
          const nextLines = { ...rootHub.lines };
          delete nextLines[thread.id];
          void runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            {
              environmentId: threadRef.environmentId,
              input: {
                patch: {
                  collaboration: {
                    hubs: {
                      [adoptedUnderRootId]: {
                        ledger: rootHub.ledger,
                        ...(rootHub.since === undefined ? {} : { since: rootHub.since }),
                        ...(rootHub.scripts === undefined ? {} : { scripts: rootHub.scripts }),
                        ...(Object.keys(nextLines).length > 0 ? { lines: nextLines } : {}),
                      },
                    },
                  },
                },
              },
            },
            { reportFailure: true },
          );
          return;
        }
        if (typeof clicked.value === "string" && clicked.value.startsWith("attach-hub-line:")) {
          const rootId = clicked.value.slice("attach-hub-line:".length) as ThreadId;
          const rootHub = envHubs[rootId];
          if (!rootHub) return;
          void runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            {
              environmentId: threadRef.environmentId,
              input: {
                patch: {
                  collaboration: {
                    hubs: {
                      [rootId]: {
                        ...rootHub,
                        lines: {
                          ...rootHub.lines,
                          [thread.id]: { since: new Date().toISOString() },
                        },
                      },
                    },
                  },
                },
              },
            },
            { reportFailure: true },
          );
          return;
        }
        if (clicked.value === "attach-hub-line-menu") return;
        const actionId = clicked.value as Exclude<
          typeof clicked.value,
          `attach-hub-line:${string}`
        >;
        if (isSidebarFolderDropId(actionId)) {
          moveFolderThread(threadKey, actionId);
          return;
        }
        if (actionId === "create-execution-folder") {
          if (!currentFolder) return;
          setSavedExecutionFolders((current) => ({ ...current, [threadKey]: [] }));
          toggleProjectFolder(currentFolder.projectKey, true);
          toggleExecutionFolder(threadKey, true);
          return;
        }
        if (actionId === "sidebar-folder-destinations") return;
        if (
          threadActionRequiresOperate(actionId) &&
          !checkThreadOperations([thread], isThreadTriageAction(actionId))
        )
          return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not create thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt("Project created"),
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Path unavailable"),
                  description: gt("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              confirm: confirmThreadArchive,
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? gt("Thread archived, but navigation failed")
                    : gt("Failed to archive thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            const result = await deleteThread(threadRef, { confirm: confirmThreadDelete });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to delete thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = isSearchingThreads
          ? threadSearchResults.find((thread) => threadShellKey(thread) === targetRowKey)
          : threadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread && isSearchingThreads) selectThreadSearchResult(targetThread);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId: routeRowKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    draftIdByRowKey,
    isSearchingThreads,
    selectThreadSearchResult,
    threadSearchResults,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    threadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      // The folder sidebar's header button always opens the picker.
      scopedProjectGroups: boringSidebarEnabled ? [] : scopedProjectGroups,
      viewed: newThreadContext.activeThread ?? newThreadContext.activeDraftThread,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopedProjectRef);
      return;
    }
    if (
      shouldCreateNewThreadInCurrentProject(
        event?.shiftKey ?? false,
        scopeGroups.length,
        projectGroups.length,
      )
    ) {
      if (isMobile) setOpenMobile(false);
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread,
      }).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in" });
  };

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (shouldCreateNewThreadInCurrentProject(false, scopeGroups.length, projectGroups.length)
      ? shortcutLabelForCommand(keybindings, "chat.newLocal")
      : undefined);
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        ref={sidebarContentRef}
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <SidebarThreadHeader
              hasProjects={projectGroups.length > 0}
              projectScope={
                <Combobox
                  items={projectScopeItems}
                  filteredItems={filteredProjectScopeItems}
                  autoHighlight
                  itemToStringLabel={(item) => item.label}
                  isItemEqualToValue={(a, b) => a.value === b.value}
                  open={projectScopeMenuState.open}
                  onOpenChange={(open, eventDetails) => {
                    if (eventDetails.isCanceled) return;
                    if (open) suppressNextScopeChangeRef.current = false;
                    dispatchProjectScopeMenu({ type: "open-changed", open });
                  }}
                  onItemHighlighted={(item) => {
                    highlightedProjectScopeKeyRef.current = item?.value ?? null;
                  }}
                  value={selectedProjectScopeItem}
                  onValueChange={(item, eventDetails) => {
                    if (suppressNextScopeChangeRef.current) {
                      suppressNextScopeChangeRef.current = false;
                      return;
                    }
                    if (!item) return;
                    if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                      dispatchProjectScopeMenu({ type: "open-changed", open: false });
                      openAddProjectCommandPalette();
                    } else if (item.value === "all") {
                      setProjectScopeKeys([]);
                    } else if (
                      eventDetails.event instanceof MouseEvent &&
                      eventDetails.event.shiftKey
                    ) {
                      // Canceling skips Base UI's commit, which would freeze the search query, and its close.
                      eventDetails.cancel();
                      toggleProjectScopeKey(item.value);
                    } else {
                      setProjectScopeKeys([item.value]);
                    }
                  }}
                >
                  <ComboboxTrigger
                    render={
                      <SidebarHeaderIconButton
                        label={
                          scopedProjectGroups.length > 0
                            ? gt("Projects: {projects}", {
                                projects: scopedProjectGroups
                                  .map((project) => project.displayName)
                                  .join(", "),
                              })
                            : gt("Projects")
                        }
                      />
                    }
                  >
                    {scopedProjectGroups.length > 1 ? (
                      <span className="flex shrink-0">
                        {scopedProjectGroups.slice(0, 2).map((project, index) => (
                          <span
                            key={project.projectKey}
                            className={
                              index === 0
                                ? "flex"
                                : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                            }
                          >
                            <ProjectFavicon project={project} className="size-3.5" />
                          </span>
                        ))}
                      </span>
                    ) : scopedProjectGroups[0] ? (
                      <span className="flex shrink-0">
                        <ProjectFavicon project={scopedProjectGroups[0]} className="size-4" />
                      </span>
                    ) : (
                      <FolderIcon className="size-4" />
                    )}
                  </ComboboxTrigger>
                  {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
                  <ComboboxPopup
                    align="start"
                    collisionAvoidance={{ side: "flip", align: "shift" }}
                    className="w-[min(18rem,var(--available-width))] overflow-hidden"
                    finalFocus={(closeType) => closeType === "keyboard"}
                    render={<TooltipScrollDismissArea holdPositionOnExit />}
                  >
                    <ComboboxSearchInput
                      aria-label={gt("Search projects")}
                      placeholder={gt("Search projects...")}
                      value={projectScopeMenuState.query}
                      onKeyDown={(event) => {
                        if (
                          event.defaultPrevented ||
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        ) {
                          return;
                        }
                        const scopeKey = highlightedProjectScopeKeyRef.current;
                        const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                        // The thread pin shortcut pins the highlighted project here.
                        if (
                          project &&
                          canPinProject(project) &&
                          isProjectPinShortcut(event, keybindings)
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          toggleProjectGroupPin(project);
                          return;
                        }
                        if (event.ctrlKey || event.altKey || event.metaKey) return;
                        if (event.shiftKey && event.key === "Enter") {
                          if (!project) return;
                          event.preventDefault();
                          toggleProjectScopeKey(project.projectKey);
                          return;
                        }
                        if (
                          event.key !== "ContextMenu" &&
                          !(event.shiftKey && event.key === "F10")
                        ) {
                          return;
                        }
                        if (project) handleProjectSettings(event, project);
                      }}
                      onChange={(event) =>
                        dispatchProjectScopeMenu({
                          type: "query-changed",
                          query: event.target.value,
                        })
                      }
                    />
                    <ComboboxEmpty>
                      <T>No matching projects.</T>
                    </ComboboxEmpty>
                    <ComboboxList aria-multiselectable>
                      {(item: (typeof projectScopeItems)[number]) => {
                        if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                          return (
                            <ComboboxItem key={item.value} hideIndicator value={item}>
                              <FolderPlusIcon className="size-4 shrink-0" />
                              <span className="min-w-0 truncate text-sm">{item.label}</span>
                              {/* Keeps "Add project" as tall as the project rows. */}
                              <span className="ml-auto size-7 shrink-0 sm:size-6" />
                            </ComboboxItem>
                          );
                        }
                        const project = projectGroupByScopeKey.get(item.value) ?? null;
                        const isSelected = project
                          ? projectScopeKeys.includes(item.value)
                          : projectScopeKeys.length === 0;
                        return (
                          <ComboboxItem
                            key={item.value}
                            hideIndicator
                            value={item}
                            aria-selected={isSelected}
                            // The icon badge marks selection; Base UI's single value would shade one row.
                            data-selected={undefined}
                            onContextMenu={(event) => {
                              if (project) handleProjectSettings(event, project);
                            }}
                          >
                            <ProjectScopeRowIcon isSelected={isSelected}>
                              {project ? (
                                <ProjectFavicon project={project} className="size-4 shrink-0" />
                              ) : (
                                <FolderIcon className="size-4 shrink-0" />
                              )}
                            </ProjectScopeRowIcon>
                            <span className="min-w-0 truncate text-sm">{item.label}</span>
                            {project && showProjectEnvironments ? (
                              <ProjectEnvironmentBadge
                                group={project}
                                primaryEnvironmentId={primaryEnvironmentId}
                                machineByEnvironmentId={environmentMachineById}
                              />
                            ) : null}
                            {project ? (
                              <ProjectRowActions
                                pin={
                                  canPinProject(project) ? (
                                    <ProjectPinButton
                                      name={project.displayName}
                                      pinned={project.pinned}
                                      shortcutLabel={shortcutLabelForCommand(
                                        keybindings,
                                        "thread.pin",
                                      )}
                                      onToggle={() => toggleProjectGroupPin(project)}
                                    />
                                  ) : null
                                }
                                settings={
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    tabIndex={-1}
                                    aria-hidden="true"
                                    title={gt("Project settings for {project}", {
                                      project: project.displayName,
                                    })}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                      void handleProjectSettings(event, project);
                                    }}
                                  >
                                    <SettingsIcon className="size-3.5" />
                                  </Button>
                                }
                              />
                            ) : (
                              // Keeps "All projects" as tall as the project rows.
                              <span className="ml-auto size-7 shrink-0 sm:size-6" />
                            )}
                          </ComboboxItem>
                        );
                      }}
                    </ComboboxList>
                  </ComboboxPopup>
                </Combobox>
              }
              onNewThread={handleNewThreadClick}
              newThreadDisabled={projects.length === 0}
              newThreadShortcutLabel={newThreadShortcutLabel}
              newThreadInProjectShortcutLabel={newThreadInProjectShortcutLabel}
              showNewThreadInProjectHint={
                !shouldCreateNewThreadInCurrentProject(
                  false,
                  scopeGroups.length,
                  projectGroups.length,
                )
              }
              searchInputRef={threadSearchInputRef}
              searchQuery={threadSearchQuery}
              onSearchQueryChange={(value) => {
                if (value.trim()) rememberTreePosition();
                setThreadSearchQuery(value);
                setSearchHighlightKey(null);
              }}
              onSearchKeyDown={handleThreadSearchKeyDown}
              isSearching={hasSearchText}
              searchResultCount={threadSearchResults.length}
              activeSearchResultIndex={activeSearchResultIndex}
              onClearSearch={clearThreadSearch}
              onLocate={
                routeRowThreadKey !== null &&
                searchableThreads.some((row) => threadShellKey(row) === routeRowThreadKey)
                  ? locateCurrentThread
                  : undefined
              }
            />
            <SidebarActivityBar
              active={activityFilter}
              attention={activityRows.attention.length}
              running={activityRows.running.length}
              onChange={changeActivity}
              controller={controller?.title}
              onReturn={() => {
                if (!controller) return;
                priorTreeScroll.current = null;
                clearThreadSearch();
                setActivityFilter("all");
                revealThreadFolder(threadShellKey(controller));
                void navigateToThread(scopeThreadRef(controller.environmentId, controller.id));
              }}
            />
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1" role="presentation">
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <TooltipProvider
                key="sidebar-thread-search-tooltips-150"
                delay={150}
                closeDelay={0}
                timeout={400}
              >
                <DndContext
                  sensors={dndSensors}
                  autoScroll={false}
                  onDragStart={(event) => {
                    contextDragKeyRef.current = String(event.active.id);
                  }}
                >
                  <ul
                    ref={searchResultsListRef}
                    id="sidebar-thread-search-results"
                    role="listbox"
                    aria-label={gt("Thread search results")}
                    className="flex flex-col gap-px"
                  >
                    {threadSearchResults.map((thread, index) => {
                      const role = sidebarExecutionRole(thread.source);
                      const threadKey = scopedThreadKey(
                        scopeThreadRef(thread.environmentId, thread.id),
                      );
                      const path = filtered?.headings.get(threadKey);
                      return (
                        <Fragment key={threadKey}>
                          {path && (
                            <li
                              role="presentation"
                              data-result-path=""
                              className="mt-2 first:mt-0 px-2 py-1 text-xs font-medium text-sidebar-muted-foreground flex flex-wrap items-center gap-x-1"
                            >
                              {path.map((segment, index) => (
                                <span
                                  key={segment.key}
                                  className="inline-flex min-w-0 max-w-full items-center gap-1"
                                >
                                  {index > 0 && (
                                    <ChevronRightIcon
                                      aria-hidden
                                      className="size-3 shrink-0 rtl:rotate-180"
                                    />
                                  )}
                                  <span className="break-words line-clamp-2">{segment.label}</span>
                                </span>
                              ))}
                            </li>
                          )}
                          <SidebarSearchResultRow
                            resultPath={filtered?.paths.get(threadKey)}
                            taskRole={role && roleLabels[role]}
                            controllerTitle={searchOwners.get(executionOwners.get(threadKey) ?? "")}
                            isSettled={settledThreadKeys.has(threadKey)}
                            thread={thread}
                            project={
                              projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                              null
                            }
                            projectDisplayName={
                              projectDisplayNameByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              ) ?? null
                            }
                            environmentLabel={
                              environmentLabelById.get(thread.environmentId) ?? null
                            }
                            environmentMachine={
                              environmentMachineById.get(thread.environmentId) ?? "server"
                            }
                            providerEntryByInstanceId={
                              providerEntriesByEnvironment.get(thread.environmentId) ??
                              EMPTY_PROVIDER_ENTRIES
                            }
                            isHighlighted={activeSearchResultIndex === index}
                            isRouteActive={routeRowThreadKey === threadKey}
                            resultId={threadSearchResultId(index)}
                            searchMatch={
                              threadSearchMatchByKey.get(
                                threadSearchMatchKey({
                                  environmentId: thread.environmentId,
                                  threadId: thread.id,
                                }),
                              ) ?? null
                            }
                            searchQuery={threadSearchQuery}
                            searchMatchQuery={threadSearch.query}
                            onHighlight={() => setActiveSearchResultIndex(index)}
                            onSelect={() => selectThreadSearchResult(thread)}
                            onContextMenu={handleSearchResultContextMenu}
                            onFileDropThreads={handleThreadFileDrop}
                          />
                        </Fragment>
                      );
                    })}
                  </ul>
                </DndContext>
              </TooltipProvider>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {hasSearchText && threadSearch.isPending
                  ? gt("Searching thread messages…")
                  : hasSearchText && threadSearch.failed
                    ? gt("Couldn't search thread messages")
                    : !hasSearchText && activityFilter === "attention"
                      ? gt("No threads need your attention")
                      : !hasSearchText && activityFilter === "running"
                        ? gt("No threads running")
                        : !hasSearchText && activityFilter === "pinned"
                          ? gt("No pinned threads")
                          : gt("No threads found")}
              </p>
            )
          ) : null}
          {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
          {!isSearchingThreads &&
          !hasProjectFolders &&
          visibleDraftSessionCount === 0 &&
          pinnedThreads.length +
            activeThreads.length +
            workingThreads.length +
            snoozedThreads.length ===
            0 &&
          (settledCount === 0 || scopedProjectGroups.length > 0) ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              {projects.length === 0 ? (
                <>
                  <span>
                    <T>No projects yet</T>
                  </span>
                  <button
                    type="button"
                    onClick={openAddProjectCommandPalette}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <PlusIcon className="-mx-0.5 size-3" />
                    <T>Add project</T>
                  </button>
                </>
              ) : scopedProjectGroups.length > 0 ? (
                <>
                  <span>
                    {settledCount > 0
                      ? scopedProjectGroups.length > 1
                        ? gt("No active threads in these projects")
                        : gt("No active threads in {project}", {
                            project: scopedProjectGroups[0]!.displayName,
                          })
                      : scopedProjectGroups.length > 1
                        ? gt("No threads in these projects yet")
                        : gt("No threads in {project} yet", {
                            project: scopedProjectGroups[0]!.displayName,
                          })}
                  </span>
                  <button
                    type="button"
                    onClick={() => setProjectScopeKeys([])}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <T>Show all projects</T>
                  </button>
                </>
              ) : (
                <T>No threads yet</T>
              )}
            </div>
          ) : null}
          {!isSearchingThreads ? (
            <TooltipProvider
              key="sidebar-thread-tooltips-150"
              delay={150}
              closeDelay={0}
              timeout={400}
            >
              <DndContext
                sensors={dndSensors}
                autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                collisionDetection={dndCollisionDetection}
                modifiers={dndModifiers}
                onDragStart={handleThreadDragStart}
                onDragOver={handleThreadDragOver}
                onDragEnd={handleThreadDragEnd}
              >
                <span className="sr-only" role="status">
                  {folderOrderAnnouncement}
                </span>
                <SortableContext items={sortableIds} strategy={sidebarSortingStrategy}>
                  <ul
                    ref={attachTreeRef}
                    // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                    // controls.
                    role="presentation"
                    className={cn(
                      "relative flex flex-col gap-px",
                      sidebarListItems.length > 0 && "flex-1",
                      actionSweep !== null && "**:pointer-events-none",
                      // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                      // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                      dragState !== null &&
                        "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                    )}
                  >
                    {(() => {
                      const renderThreadRow = (
                        thread: EnvironmentThreadShell,
                        section: SidebarSection,
                        // The tree row of the project folder this row sits in.
                        folderRow?: string,
                        executionDepth: 0 | 1 | 2 = 0,
                        treeRole?: "root-hub" | "branch",
                        treeControl?: ReactNode,
                        treeSummary?: ReactNode,
                      ) => {
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const isCard =
                          section === "active" || section === "pinned" || section === "working";
                        const rowVariant = folderRow
                          ? folderRowsMultiline
                            ? "folder-multiline"
                            : "folder"
                          : isCard
                            ? "card"
                            : "slim";
                        const folderDragGroup = folderDragGroupByThread.get(threadKey);
                        const taskRole = executionLaneByThread.get(threadKey)?.startsWith("tasks")
                          ? sidebarExecutionRole(thread.source)
                          : undefined;
                        return (
                          <SortableThreadRow
                            key={threadKey}
                            sortableId={threadKey}
                            contextDrag={isContextDrag}
                            folderReorder={
                              folderDragGroup
                                ? {
                                    dropTarget:
                                      folderDropRow === threadKey &&
                                      draggedThreadKey !== undefined &&
                                      folderDragGroupByThread.get(draggedThreadKey) !==
                                        folderDragGroup,
                                    onMove: (direction) => {
                                      const reorderableKeys = folderDragGroup.threads.filter(
                                        (key) =>
                                          sortableIds.includes(key) &&
                                          executionLaneByThread.get(key) ===
                                            executionLaneByThread.get(threadKey),
                                      );
                                      const target =
                                        reorderableKeys[
                                          reorderableKeys.indexOf(threadKey) + direction
                                        ];
                                      if (target !== undefined) moveFolderThread(threadKey, target);
                                    },
                                  }
                                : undefined
                            }
                            inExecutionFolder={
                              executionDepth > 0 || folderDragGroup?.section === "execution"
                            }
                            executionDepth={executionDepth}
                            treeRole={treeRole}
                            treeControl={treeControl}
                            treeSummary={treeSummary}
                            taskRole={taskRole && roleLabels[taskRole]}
                            teamMember={teamRows.has(threadKey)}
                            sortableDisabled={
                              renamingThreadKey === threadKey ||
                              (folderDragGroup === undefined &&
                                !draggableThreadKeys.has(threadKey)) ||
                              optimisticDrop !== null
                            }
                            thread={thread}
                            variant={rowVariant}
                            navigationParent={
                              folderRow ??
                              (section === "working" ||
                              section === "snoozed" ||
                              section === "settled"
                                ? `shelf:${section}`
                                : undefined)
                            }
                            variantAction={
                              section === "snoozed"
                                ? "unsnooze"
                                : section === "settled"
                                  ? "unsettle"
                                  : "settle"
                            }
                            settlementSupported={serverConfigs.has(thread.environmentId)}
                            snoozeSupported={serverConfigs.has(thread.environmentId)}
                            pinningSupported={serverConfigs.has(thread.environmentId)}
                            isPinned={thread.pinnedAt != null}
                            dropVerb={
                              dragState?.activeKey === threadKey
                                ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                                : null
                            }
                            dragOverPinned={
                              dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                            }
                            sweepAction={
                              actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                            }
                            snoozeWakeLabelText={
                              section === "snoozed" && thread.snoozedUntil != null
                                ? snoozeWakeLabel(
                                    thread.snoozedUntil,
                                    { now: new Date().toISOString() },
                                    messages,
                                  )
                                : null
                            }
                            wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                            isActive={routeRowThreadKey === threadKey}
                            revealRef={
                              routeRowThreadKey === threadKey ? revealActiveRow : undefined
                            }
                            isRouteThread={routeThreadKey === threadKey}
                            readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                            jumpLabel={
                              showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null
                            }
                            environmentLabel={
                              environmentLabelById.get(thread.environmentId) ?? null
                            }
                            environmentMachine={
                              environmentMachineById.get(thread.environmentId) ?? "server"
                            }
                            project={
                              projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                              null
                            }
                            projectDisplayName={
                              projectDisplayNameByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              ) ?? null
                            }
                            providerEntryByInstanceId={
                              providerEntriesByEnvironment.get(thread.environmentId) ??
                              EMPTY_PROVIDER_ENTRIES
                            }
                            timestampFormat={timestampFormat}
                            onThreadClick={handleThreadClick}
                            onThreadActivate={navigateToThread}
                            onStartRename={startThreadRename}
                            onRenameTitleChange={setRenamingTitle}
                            onCommitRename={commitThreadRename}
                            onCancelRename={cancelThreadRename}
                            isRenaming={renamingThreadKey === threadKey}
                            renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                            onContextMenu={handleThreadContextMenu}
                            onSettle={attemptSettle}
                            onActionSweepStart={startActionSweep}
                            onUnsettle={attemptUnsettle}
                            onSnooze={attemptSnooze}
                            onUnsnooze={attemptUnsnooze}
                            onUnpin={attemptUnpin}
                            onAcknowledgeWoke={acknowledgeWoke}
                            onFileDropThreads={handleThreadFileDrop}
                          />
                        );
                      };
                      const from = isContextDrag ? null : (dragState?.activeSection ?? null);
                      const items: ReactNode[] = [
                        <SidebarDraftBlock
                          key="draft-sessions"
                          draftIds={draftIds}
                          routeDraftComposer={routeDraftComposer}
                          terminalLabels={draftTerminalLabels}
                          jumpLabelByDraftId={draftJumpLabelById}
                          projectByKey={projectByKey}
                          projectDisplayNameByKey={projectDisplayNameByKey}
                          routeDraftId={routeDraftIdForRows}
                          onNavigateToDraft={navigateToDraft}
                          onDraftContextMenu={handleDraftContextMenu}
                        />,
                      ];
                      for (const item of sidebarListItems) {
                        if (item.kind === "thread") {
                          if (projectFolders !== null) continue;
                          items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                          continue;
                        }
                        if (projectFolders !== null && item.marker === "active-placeholder") {
                          for (const folder of projectFolders) {
                            items.push(
                              <SidebarProjectFolderHeader
                                key={`project-folder:${folder.group.projectKey}`}
                                group={folder.group}
                                collapsed={folder.collapsed}
                                hiddenThreads={folder.hiddenThreads}
                                onAttention={openAttentionThread}
                                dropId={sidebarFolderDropId(folder.group.projectKey, "preview")}
                                onToggle={() =>
                                  toggleProjectFolder(folder.group.projectKey, folder.collapsed)
                                }
                                {...(folder.named
                                  ? {}
                                  : {
                                      onNewThread: startThreadInProjectFolder,
                                      onContextMenu: handleProjectFolderContextMenu,
                                    })}
                              />,
                            );
                            const folderRow = sidebarFolderRowId(folder.group.projectKey);
                            const renderWithExecutionFolder = (
                              thread: EnvironmentThreadShell,
                              parentRow: string,
                              depth: 0 | 1 | 2 = 0,
                            ): ReactNode[] => {
                              const key = threadShellKey(thread);
                              const childItems: ReactNode[] = [];
                              const execution = folder.childFolders.get(key);
                              const isRegisteredHub =
                                serverConfigs.get(thread.environmentId)?.settings?.collaboration
                                  ?.hubs?.[thread.id] !== undefined;
                              const rowTreeRole =
                                depth === 0 && (rootHubKeys.has(key) || isRegisteredHub)
                                  ? ("root-hub" as const)
                                  : depth === 1 && (execution !== undefined || isRegisteredHub)
                                    ? ("branch" as const)
                                    : undefined;
                              const renderOwner = (
                                treeControl?: ReactNode,
                                treeSummary?: ReactNode,
                              ) =>
                                renderThreadRow(
                                  thread,
                                  sectionByThreadKey.get(key)!,
                                  parentRow,
                                  depth,
                                  rowTreeRole,
                                  treeControl,
                                  treeSummary,
                                );
                              if (!execution || depth >= MAX_AUTOMATIC_EXECUTION_DEPTH)
                                return [renderOwner()];
                              const rowId = sidebarExecutionFolderRowId(key);
                              const automatic = automaticExecutionFolders.get(key) ?? [];
                              const legacyCount = nativeExecutionCounts.get(key);
                              const loadThreadKeys = new Set(
                                automatic.map((link) =>
                                  link.kind === "subagent" ? key : link.childKey,
                                ),
                              );
                              if ((legacyCount ?? 0) > 0) loadThreadKeys.add(key);
                              const expectedCount =
                                (legacyCount ?? pinnedExecutionFolders.get(key)?.length ?? 0) +
                                automatic.length;
                              const nextDepth = (depth + 1) as 1 | 2;
                              const count = Math.max(execution.threads.length, expectedCount);
                              const { attention, running } = execution.activity;
                              const at = attention.findIndex(
                                (t) => threadShellKey(t) === routeRowThreadKey,
                              );
                              const next = attention[at + 1] ?? attention[0];
                              childItems.push(
                                renderOwner(
                                  <SidebarExecutionToggle
                                    rowId={rowId}
                                    parentThreadKey={key}
                                    dropId={sidebarExecutionDropId(key)}
                                    expanded={execution.open}
                                    count={count}
                                    loaded={execution.threads.length}
                                    historyCount={execution.historyCount}
                                    running={running.length}
                                    attention={attention.length}
                                    onToggle={() => toggleExecutionFolder(key, !execution.open)}
                                  />,
                                  attention.length || running.length ? (
                                    <SidebarExecutionSummary
                                      running={running.length}
                                      attention={attention.length}
                                      next={next}
                                      onAttention={openAttentionThread}
                                      partial={execution.threads.length < count}
                                    />
                                  ) : undefined,
                                ),
                              );
                              if (!execution.open) return childItems;
                              for (const branch of execution.branches)
                                childItems.push(
                                  ...renderWithExecutionFolder(branch, rowId, nextDepth),
                                );
                              const direct = execution.direct;
                              if (direct)
                                childItems.push(
                                  <SidebarDirectTasks
                                    key={direct.id}
                                    id={direct.id}
                                    parent={rowId}
                                    expanded={direct.open}
                                    onToggle={() => toggleExecutionFolder(direct.id, !direct.open)}
                                    running={direct.activity.running.length}
                                    attention={direct.activity.attention}
                                    onAttention={openAttentionThread}
                                  />,
                                );
                              const childrenParent = direct?.id ?? rowId;
                              childItems.push(
                                <SidebarExecutionFolderHeader
                                  key={rowId}
                                  count={count}
                                  loaded={execution.threads.length}
                                  nested={depth > 0}
                                  roleView={direct && !direct.open ? undefined : execution.roleView}
                                  teamCount={execution.team?.size}
                                  onViewChange={(showRoles) => setRoleView(key, showRoles)}
                                  loadThreadKeys={[...loadThreadKeys].sort().join("\n")}
                                />,
                              );
                              if (direct && !direct.open) return childItems;
                              for (const entry of execution.entries) {
                                const renderChild = (
                                  child: EnvironmentThreadShell,
                                  parent: string,
                                ): ReactNode[] => {
                                  const childKey = threadShellKey(child);
                                  if (folder.childFolders.has(childKey)) {
                                    return renderWithExecutionFolder(child, parent, nextDepth);
                                  }
                                  const childIsHub =
                                    serverConfigs.get(child.environmentId)?.settings?.collaboration
                                      ?.hubs?.[child.id] !== undefined ||
                                    automatic.some(
                                      (link) => link.childKey === childKey && link.explicit,
                                    );
                                  return [
                                    renderThreadRow(
                                      child,
                                      sectionByThreadKey.get(childKey)!,
                                      parent,
                                      nextDepth,
                                      nextDepth === 1 && childIsHub ? "branch" : undefined,
                                    ),
                                  ];
                                };
                                if (entry.kind === "thread") {
                                  childItems.push(...renderChild(entry.thread, childrenParent));
                                  continue;
                                }
                                const roleRow = executionHistoryId(rowId, entry);
                                const historyOpen = openExecutionRoleHistories.has(roleRow);
                                if (entry.kind === "role")
                                  childItems.push(
                                    <SidebarExecutionRoleHeader
                                      key={roleRow}
                                      role={entry.role}
                                      nested={depth > 0}
                                    />,
                                  );
                                for (const child of entry.current)
                                  childItems.push(...renderChild(child, childrenParent));
                                if (entry.history.length === 0) continue;
                                childItems.push(
                                  <SidebarExecutionRoleHeader
                                    key={roleRow + ":history"}
                                    role={entry.kind === "role" ? entry.role : undefined}
                                    nested={depth > 0}
                                    history={{
                                      rowId: roleRow,
                                      parentRow: childrenParent,
                                      count: entry.history.length,
                                      expanded: historyOpen,
                                      onToggle: () => toggleExecutionRoleHistory(roleRow),
                                    }}
                                  />,
                                );
                                if (historyOpen) {
                                  const shown = executionHistoryRows(
                                    entry.history,
                                    roleRow,
                                    openExecutionRoleHistories,
                                  );
                                  for (const child of shown)
                                    childItems.push(...renderChild(child, roleRow));
                                  if (entry.history.length > HISTORY_PREVIEW_COUNT) {
                                    const all = shown.length === entry.history.length;
                                    childItems.push(
                                      <li
                                        key={roleRow + ":all"}
                                        className={cn(
                                          "relative list-none",
                                          depth > 0 ? "ps-12" : "ps-8",
                                        )}
                                      >
                                        <SidebarExecutionGuides nested={depth > 0} />
                                        <button
                                          type="button"
                                          className="min-h-6 w-full cursor-pointer rounded-sm px-2 text-start text-2xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                          data-sidebar-row={roleRow + ":all"}
                                          data-sidebar-parent={roleRow}
                                          aria-expanded={all}
                                          onClick={() => {
                                            toggleExecutionRoleHistory(roleRow + ":all");
                                            if (all) focusSidebarRow(roleRow, "nearest");
                                          }}
                                        >
                                          {all
                                            ? gt("Show less history")
                                            : gt("Show all {count} previous sessions", {
                                                count: entry.history.length,
                                              })}
                                        </button>
                                      </li>,
                                    );
                                  }
                                }
                              }
                              // Subtle bottom rhythm separating an expanded L0 coordinator tree from siblings below.
                              if (depth === 0) {
                                childItems.push(
                                  <li
                                    key={`${rowId}:spacer`}
                                    aria-hidden
                                    className="relative h-1.5 list-none"
                                  ></li>,
                                );
                              }
                              return childItems;
                            };
                            for (const thread of folder.previewThreads) {
                              items.push(...renderWithExecutionFolder(thread, folderRow));
                            }
                            if (!folder.collapsed && (folder.moreCount > 0 || dragState !== null)) {
                              const historyRow = `${folderRow}:history`;
                              items.push(
                                <SidebarFolderDropTarget
                                  key={historyRow}
                                  id={sidebarFolderDropId(folder.group.projectKey, "history")}
                                >
                                  {({ ref, isOver }) => (
                                    <li ref={ref} className="ml-3">
                                      <button
                                        type="button"
                                        data-testid="project-more-threads"
                                        data-sidebar-row={historyRow}
                                        data-sidebar-parent={folderRow}
                                        aria-expanded={folder.historyOpen}
                                        onClick={() =>
                                          toggleProjectHistory(
                                            folder.group.projectKey,
                                            !folder.historyOpen,
                                          )
                                        }
                                        className={cn(
                                          "flex w-full cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2.5 py-1 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                          isOver &&
                                            "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
                                        )}
                                      >
                                        <ChevronRightIcon
                                          aria-hidden
                                          className={cn(
                                            "size-3 shrink-0",
                                            folder.historyOpen && "rotate-90",
                                          )}
                                        />
                                        {gt("More threads")}
                                        <span className="ml-auto tabular-nums">
                                          {folder.moreCount}
                                        </span>
                                      </button>
                                    </li>
                                  )}
                                </SidebarFolderDropTarget>,
                              );
                              for (const thread of folder.historyThreads) {
                                items.push(...renderWithExecutionFolder(thread, historyRow));
                              }
                            }
                            if (
                              !folder.collapsed &&
                              !folder.named &&
                              (folder.historyOpen || folder.moreCount === 0) &&
                              completedProjectChildren !== null
                            ) {
                              const familyKeys = new Set(
                                folder.familyThreads
                                  .filter(
                                    (thread) =>
                                      serverConfigs.get(thread.environmentId)?.shellThreadFamilies,
                                  )
                                  .map((thread) =>
                                    scopedThreadKey(
                                      scopeThreadRef(
                                        thread.environmentId,
                                        thread.lineage.rootThreadId,
                                      ),
                                    ),
                                  ),
                              );
                              items.push(
                                <SidebarCompletedChildren
                                  key={`completed-children:${folder.group.projectKey}`}
                                  projectKey={folder.group.projectKey}
                                  familyKeys={[...familyKeys].sort().join("\n")}
                                  onOpenThread={navigateToThread}
                                >
                                  {folder.group.memberProjectRefs.flatMap(
                                    ({ environmentId, projectId }) =>
                                      completedProjectChildren.get(
                                        `${environmentId}:${projectId}`,
                                      ) ?? EMPTY_THREADS,
                                  )}
                                </SidebarCompletedChildren>,
                              );
                            }
                            if (folder.loadHistory && folder.historyScopes.length > 0) {
                              items.push(
                                <ProjectFolderHistory
                                  key={`history:${folder.group.projectKey}`}
                                  scopes={folder.historyScopes}
                                />,
                              );
                            }
                          }
                          continue;
                        }
                        switch (item.marker) {
                          case "pinned-header":
                            items.push(
                              <SidebarDragBoundary
                                key="pinned-header"
                                marker="pinned-header"
                                label={gt("Pinned", { $context: "sidebar section" })}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "pinned"}
                              />,
                            );
                            break;
                          case "pinned-divider":
                            items.push(
                              <SidebarDragBoundary
                                key="pinned-divider"
                                marker="pinned-divider"
                                label={gt("Active", { $context: "sidebar section" })}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "active"}
                              />,
                            );
                            break;
                          case "active-placeholder":
                            items.push(
                              <SidebarSectionPlaceholder
                                key="active-placeholder"
                                marker="active-placeholder"
                                label={gt("Active", { $context: "sidebar section" })}
                                showHint={
                                  from !== null &&
                                  (activeThreads.length === 0 ||
                                    (from === "active" &&
                                      activeThreads.length === 1 &&
                                      dragTargetSection !== null &&
                                      dragTargetSection !== "active"))
                                }
                                isDropTarget={dragTargetSection === "active"}
                              />,
                            );
                            break;
                          case "working-header":
                            items.push(
                              <SidebarSectionHeader
                                key="working-shelf-header"
                                marker="working-header"
                                className="mt-auto"
                                label={gt("Working", { $context: "sidebar section" })}
                                count={workingThreads.length}
                                toggle={{
                                  expanded: workingShelfExpanded,
                                  onToggle: toggleWorkingShelf,
                                }}
                              />,
                            );
                            break;
                          case "snoozed-header":
                            items.push(
                              <SidebarSectionHeader
                                key="snoozed-shelf-header"
                                marker="snoozed-header"
                                className={cn(workingThreads.length === 0 && "mt-auto")}
                                label={gt("Snoozed", { $context: "sidebar section" })}
                                count={snoozedThreads.length}
                                toggle={{
                                  expanded: snoozedShelfExpanded,
                                  onToggle: toggleSnoozedShelf,
                                }}
                              />,
                            );
                            break;
                          case "settled-header":
                            items.push(
                              <SidebarSectionHeader
                                key="settled-shelf-header"
                                marker="settled-header"
                                className={cn(
                                  workingThreads.length + snoozedThreads.length === 0 && "mt-auto",
                                )}
                                label={gt("Settled", { $context: "sidebar section" })}
                                count={settledCount}
                                dragging={from !== null}
                                isDropTarget={dragTargetSection === "settled"}
                                toggle={{
                                  expanded: settledShelfExpanded,
                                  onToggle: toggleSettledShelf,
                                }}
                              />,
                            );
                            break;
                          case "settled-placeholder":
                            items.push(
                              <SidebarSectionPlaceholder
                                key="settled-placeholder"
                                marker="settled-placeholder"
                                label={gt("Settled", { $context: "sidebar section" })}
                                showHint={
                                  from !== null &&
                                  (renderedSettledThreads.length === 0 ||
                                    (from === "settled" &&
                                      renderedSettledThreads.length === 1 &&
                                      dragTargetSection !== null &&
                                      dragTargetSection !== "settled"))
                                }
                                isDropTarget={dragTargetSection === "settled"}
                              />,
                            );
                            break;
                        }
                      }
                      return items;
                    })()}
                    {projectFolders === null && settledShelfExpanded && hiddenSettledCount > 0 ? (
                      <li className="list-none">
                        <button
                          type="button"
                          data-sidebar-row="settled:more"
                          data-sidebar-parent="shelf:settled"
                          aria-disabled={olderSettledShelf.loading}
                          onClick={() => {
                            if (olderSettledShelf.loading) return;
                            olderSettledShelf.retry();
                            showMoreSettled();
                          }}
                          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                        >
                          {/* Plus means "add", so revealing more uses a chevron. */}
                          <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                          {olderSettledShelf.loading
                            ? gt("Loading")
                            : olderSettledShelf.failed
                              ? gt("Could not load older threads. Retry")
                              : gt(
                                  "{count, plural, one {Show {count} more} other {Show {count} more}}",
                                  {
                                    count: Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT),
                                  },
                                )}
                        </button>
                      </li>
                    ) : null}
                  </ul>
                </SortableContext>
              </DndContext>
            </TooltipProvider>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter />
    </SidebarFolderDrop>
  );
}
