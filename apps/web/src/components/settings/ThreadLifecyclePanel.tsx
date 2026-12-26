// oxlint-disable t3code/no-untranslated-copy -- English and Chinese live side by side below, outside the generated catalogs
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type CollaborationHealthReport,
  type CollaborationHealthSignal,
  type EnvironmentId,
  type ThreadLifecycleReport,
  type ThreadLifecycleRow,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useLocale } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

type RowState = ThreadLifecycleRow["state"];
type RowReason = ThreadLifecycleRow["reason"];
type HealthKind = CollaborationHealthSignal["kind"];
type HealthSeat = CollaborationHealthSignal["seats"][number];
type ReasonFilter = "all" | "reusable" | "legacy" | RowReason;

const INTERVALS = [6, 12, 24, 48, 168];
const PAGE_SIZE = 50;

const EN = {
  title: "Thread management",
  chooseMachine: "Choose one connected machine above to manage its threads.",
  overview: "Threads and tool records",
  overviewHint:
    "Sizes estimate the tool records each thread keeps. They are not total disk use. Nothing loads until you ask.",
  noPermission: "This connection does not have permission to manage threads on this machine.",
  load: "Load",
  loading: "Loading…",
  refresh: "Refresh",
  measure: "Measure sizes",
  auto: "Automatic archiving",
  autoHint:
    "Off by default. When on, it archives only temporary agent threads idle for 7 days and replaced ones idle for 3 days. You can restore each one.",
  interval: "Check interval",
  hours: (count: number) => `${count} hours`,
  candidates: "Automatic archive candidates",
  noCandidates: "Nothing qualifies for automatic archiving now.",
  reminder: (count: number) =>
    `Reminder only: ordinary threads you may want to tidy up yourself: ${count}. They are never archived automatically.`,
  state: "State",
  reason: "Reason",
  allStates: "All states",
  allReasons: "All reasons",
  reusable: "Reusable",
  legacy: "Older executions",
  reviewOlder: "Review older executions",
  olderHint:
    "Idle for at least 7 days and missing ownership records. These threads stay protected from automatic archiving.",
  candidate: "Archive candidate",
  noMatches: "No threads match.",
  threads: (count: number) => `Threads: ${count}`,
  more: (count: number) => `Show more (${count})`,
  restore: "Restore",
  restoreThread: (title: string) => `Restore ${title}`,
  handoff: "Create handoff",
  handoffThread: (title: string) => `Create handoff for ${title}`,
  handoffLabel: "Handoff brief",
  handoffHint:
    "Paste this into a new thread. No model was used and the original thread is unchanged.",
  copy: "Copy",
  copied: "Copied",
  close: "Close",
  failed: (label: string) => `Thread management failed on ${label}`,
  noHandoff: "The server returned no handoff brief.",
  copyFailed: "Could not copy the handoff brief",
  health: "Collaboration health",
  healthHint:
    "Checked on this machine from run, receipt and read records. It uses no model and changes nothing. A risk is a pattern to look at, not a proven fault.",
  healthChecked: (time: string) => `Last checked: ${time}`,
  healthCheck: "Check again",
  healthLevels: {
    ok: "OK",
    risk: "At risk",
    confirmed: "Confirmed",
    unknown: "Cannot tell",
  } satisfies Record<CollaborationHealthSignal["level"], string>,
  healthKinds: {
    duplicate_reports: "Repeated reports",
    undelivered: "Missing delivery receipts",
    long_running: "Runs open for long",
    failure_unreported: "Failures without a report",
    seat_growth: "Surge of new seats",
  } satisfies Record<HealthKind, string>,
  healthRules: {
    duplicate_reports: ({ windowHours, threshold }) =>
      `One result reached its coordinator ${threshold} or more times in the last ${windowHours} hours.`,
    undelivered: ({ windowHours, threshold, factor = 1 }) =>
      `Work finished in the last ${windowHours} hours has had no receipt for ${threshold} minutes, or ${threshold * factor} while its coordinator is busy.`,
    long_running: ({ threshold }) =>
      `Still open ${threshold / 60} hours after it was requested. Long experiments can be normal.`,
    failure_unreported: ({ windowHours, threshold }) =>
      `A seat last failed or stopped within ${windowHours} hours, and its coordinator has had no notice for ${threshold} minutes. That can hold back later results.`,
    seat_growth: ({ windowHours, threshold, factor = 1 }) =>
      `A coordinator started at least ${threshold} seats in ${windowHours} hours and ${factor} times its daily average of the week before, or ${threshold * 2} without such a week.`,
  } satisfies Record<HealthKind, (rule: CollaborationHealthSignal) => string>,
  healthDetails: {
    same_receipt: ({ count }) => `the same receipt arrived ${count} times`,
    second_receipt: ({ count }) => `one result under ${count} receipts`,
    owner_idle: () => "finished, coordinator idle",
    owner_busy: () => "finished, coordinator still busy",
    still_open: () => "still open",
    not_reported: () => "coordinator not told",
    holds_owner: () => "may be holding back its coordinator's own result",
    new_seats: ({ count }) => `${count} new seats`,
  } satisfies Record<HealthSeat["detail"], (seat: HealthSeat) => string>,
  healthMore: (count: number) => `${count} more are not listed.`,
  states: { active: "Active", sleeping: "Sleeping", archived: "Archived" } satisfies Record<
    RowState,
    string
  >,
  reasons: {
    hub: "Coordinator",
    busy: "Busy",
    protected: "Protected",
    current: "Current seat",
    temporary: "Temporary",
    replaced: "Replaced",
    personal: "Ordinary thread",
    suggestion: "Consider archiving",
    manual: "Archived by you",
    automatic: "Archived automatically",
  } satisfies Record<RowReason, string>,
};

const ZH: typeof EN = {
  title: "会话管理",
  chooseMachine: "请先在上方选择一台已连接的机器，再管理它的会话。",
  overview: "会话与工具记录",
  overviewHint: "点击统计大小，按项目和会话估算工具记录占用。结果缓存 5 分钟。",
  noPermission: "当前连接没有管理这台机器会话的权限。",
  load: "加载",
  loading: "加载中…",
  refresh: "刷新",
  measure: "统计大小",
  auto: "自动归档",
  autoHint:
    "默认关闭。仅归档有总控交付回执的临时会话（闲置 7 天）或已替代席位（闲置 3 天）。恢复后不再自动归档。",
  interval: "检查周期",
  hours: (count) => `${count} 小时`,
  candidates: "自动归档候选",
  noCandidates: "目前没有符合自动归档条件的会话。",
  reminder: (count) => `仅提醒：有 ${count} 个普通会话可以考虑自行整理，它们不会被自动归档。`,
  state: "状态",
  reason: "原因",
  allStates: "全部状态",
  allReasons: "全部原因",
  reusable: "可复用",
  legacy: "旧执行会话",
  reviewOlder: "查看旧执行会话",
  olderHint: "已闲置至少 7 天，缺少完整的派工归属记录。仅供人工核对，不会自动归档。",
  candidate: "归档候选",
  noMatches: "没有符合条件的会话。",
  threads: (count) => `${count} 个会话`,
  more: (count) => `显示更多（${count}）`,
  restore: "恢复",
  restoreThread: (title) => `恢复 ${title}`,
  handoff: "生成交接",
  handoffThread: (title) => `为 ${title} 生成交接`,
  handoffLabel: "交接简报",
  handoffHint: "粘贴到新会话即可继续。生成时没有调用模型，原会话保持不变。",
  copy: "复制",
  copied: "已复制",
  close: "关闭",
  failed: (label) => `${label} 上的会话管理操作失败`,
  noHandoff: "服务器没有返回交接简报。",
  copyFailed: "无法复制交接简报",
  health: "协作健康检查",
  healthHint:
    "仅在本机核对运行记录、回执和答复，不调用模型，也不会改动会话。缺少回执时，结果仍可能已通过其他方式送达。",
  healthChecked: (time) => `上次检查：${time}`,
  healthCheck: "重新检查",
  healthLevels: { ok: "正常", risk: "有风险", confirmed: "已证实", unknown: "无法判断" },
  healthKinds: {
    duplicate_reports: "重复汇报",
    undelivered: "缺少交付回执",
    long_running: "长时间未结束",
    failure_unreported: "失败后缺少通知",
    seat_growth: "新建席位激增",
  },
  healthRules: {
    duplicate_reports: ({ windowHours, threshold }) =>
      `近 ${windowHours} 小时内，同一结果向总控汇报了 ${threshold} 次或更多。`,
    undelivered: ({ windowHours, threshold, factor = 1 }) =>
      `近 ${windowHours} 小时内完成的工作，超过 ${threshold} 分钟仍没有回执。总控忙碌时放宽到 ${threshold * factor} 分钟。`,
    long_running: ({ threshold }) =>
      `发起 ${threshold / 60} 小时后仍未结束。长时间实验可能属于正常情况。`,
    failure_unreported: ({ windowHours, threshold }) =>
      `近 ${windowHours} 小时内，席位最后一次运行失败或停止，超过 ${threshold} 分钟仍未找到通知记录。`,
    seat_growth: ({ windowHours, threshold, factor = 1 }) =>
      `同一总控 ${windowHours} 小时内新建至少 ${threshold} 个席位，且达到前一周日均的 ${factor} 倍。前一周没有记录时按 ${threshold * 2} 个算。`,
  },
  healthDetails: {
    same_receipt: ({ count }) => `同一回执送达 ${count} 次`,
    second_receipt: ({ count }) => `同一结果对应 ${count} 份回执`,
    owner_idle: () => "已完成，总控空闲",
    owner_busy: () => "已完成，总控仍在忙",
    still_open: () => "仍未结束",
    not_reported: () => "总控未收到通知",
    holds_owner: () => "可能挡住了上级自己的结果",
    new_seats: ({ count }) => `新建了 ${count} 个席位`,
  },
  healthMore: (count) => `另有 ${count} 个未列出。`,
  states: { active: "活跃", sleeping: "休眠", archived: "已归档" },
  reasons: {
    hub: "总控",
    busy: "正在运行",
    protected: "受保护",
    current: "当前席位",
    temporary: "临时会话",
    replaced: "已被替代",
    personal: "普通会话",
    suggestion: "建议整理",
    manual: "手动归档",
    automatic: "自动归档",
  },
};

const displaySize = (n: number) => (n < 0 ? "…" : formatBytes(n));
const sumBytes = (rows: ReadonlyArray<ThreadLifecycleRow>) =>
  rows.reduce((total, row) => total + row.bytes, 0);

/** Groups by project id, since two projects can share a name. Largest first throughout. */
function groupByProject(rows: ReadonlyArray<ThreadLifecycleRow>) {
  const groups = new Map<string, ThreadLifecycleRow[]>();
  for (const row of rows) {
    const group = groups.get(row.projectId);
    if (group) group.push(row);
    else groups.set(row.projectId, [row]);
  }
  return [...groups]
    .map(([projectId, projectRows]) => ({
      projectId,
      project: projectRows[0]!.project,
      bytes: sumBytes(projectRows),
      rows: projectRows.toSorted((a, b) => b.bytes - a.bytes),
    }))
    .toSorted((a, b) => b.bytes - a.bytes);
}

/** Mounts a long list in steps, since a project can hold thousands of threads. */
function ThreadList({
  rows,
  label,
  copy,
  children,
}: {
  rows: ReadonlyArray<ThreadLifecycleRow>;
  label: string;
  copy: typeof EN;
  children: (row: ThreadLifecycleRow) => ReactNode;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <ul aria-label={label} className="divide-y divide-border/50">
        {rows.slice(0, limit).map((row) => (
          <li key={row.threadId} className="space-y-2 px-3 py-2.5 sm:px-4">
            {children(row)}
          </li>
        ))}
      </ul>
      {rows.length > limit && (
        <div className="px-3 py-2 sm:px-4">
          <Button variant="ghost" size="xs" onClick={() => setLimit(limit + PAGE_SIZE)}>
            {copy.more(rows.length - limit)}
          </Button>
        </div>
      )}
    </>
  );
}

function ProjectThreads({
  project,
  bytes,
  rows,
  copy,
  children,
}: Omit<ReturnType<typeof groupByProject>[number], "projectId"> & {
  copy: typeof EN;
  children: (row: ThreadLifecycleRow) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        onClick={() => setOpen(!open)}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">{project}</span>
        <span className="shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          {copy.threads(rows.length)} · {displaySize(bytes)}
        </span>
      </button>
      {open && (
        <div className="border-t border-border/50">
          <ThreadList rows={rows} label={project} copy={copy}>
            {children}
          </ThreadList>
        </div>
      )}
    </div>
  );
}

function FilterSelect<Value extends string | number>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<readonly [value: Value, label: string]>;
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={value}
      disabled={disabled ?? false}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} className="w-auto max-w-full">
        <SelectValue>{options.find(([option]) => option === value)?.[1]}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map(([option, text]) => (
          <SelectItem key={option} value={option}>
            {text}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function HandoffBrief({
  text,
  copy,
  onClose,
}: {
  text: string;
  copy: typeof EN;
  onClose: () => void;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add({ type: "error", title: copy.copyFailed, description: error.message }),
  });
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{copy.handoffHint}</p>
      <Textarea readOnly size="sm" aria-label={copy.handoffLabel} value={text} />
      <div className="flex gap-1.5">
        <Button variant="outline" size="xs" onClick={() => copyToClipboard(text, undefined)}>
          {isCopied ? copy.copied : copy.copy}
        </Button>
        <Button variant="ghost" size="xs" onClick={onClose}>
          {copy.close}
        </Button>
      </div>
    </div>
  );
}

function HealthSignal({
  signal,
  copy,
  formatTime,
}: {
  signal: CollaborationHealthSignal;
  copy: typeof EN;
  formatTime: (at: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const { kind, level, count, seats } = signal;
  const heading = (
    <>
      <span className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
        {copy.healthKinds[kind]}
      </span>{" "}
      <span
        className={cn(
          "shrink-0 text-xs tabular-nums",
          level === "confirmed"
            ? "text-destructive"
            : level === "risk"
              ? "text-warning"
              : "text-muted-foreground",
        )}
      >
        {copy.healthLevels[level]}
        {count > 0 && ` · ${count}`}
      </span>
    </>
  );
  return (
    <div>
      {seats.length > 0 ? (
        <button
          type="button"
          aria-expanded={open}
          className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 pt-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
          onClick={() => setOpen(!open)}
        >
          {heading}
          <ChevronRightIcon
            aria-hidden
            className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-90")}
          />
        </button>
      ) : (
        <div className="flex items-center gap-2 px-3 pt-2.5 sm:px-4">{heading}</div>
      )}
      <p className="px-3 pb-2.5 text-xs text-muted-foreground sm:px-4">
        {copy.healthRules[kind](signal)}
      </p>
      {open && seats.length > 0 && (
        <ul
          aria-label={copy.healthKinds[kind]}
          className="divide-y divide-border/50 border-t border-border/50"
        >
          {seats.map((seat) => (
            <li key={seat.threadId} className="px-3 py-2.5 sm:px-4">
              <p className="text-sm wrap-anywhere">{seat.title}</p>
              <p className="text-xs text-muted-foreground wrap-anywhere">
                {[
                  copy.healthLevels[seat.level],
                  copy.healthDetails[seat.detail](seat),
                  seat.project,
                  formatTime(seat.since),
                ].join(" · ")}
              </p>
            </li>
          ))}
          {count > seats.length && (
            <li className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
              {copy.healthMore(count - seats.length)}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function HealthSection({
  health,
  copy,
  locale,
  disabled,
  onCheck,
}: {
  health: CollaborationHealthReport;
  copy: typeof EN;
  locale: string;
  disabled: boolean;
  onCheck: () => void;
}) {
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const formatTime = (at: string) => time.format(new Date(at));
  return (
    <SettingsGroup>
      <SettingsRow
        title={copy.health}
        description={
          <>
            {copy.healthHint}
            <span className="block">{copy.healthChecked(formatTime(health.checkedAt))}</span>
          </>
        }
        control={
          <Button variant="outline" size="sm" disabled={disabled} onClick={onCheck}>
            {copy.healthCheck}
          </Button>
        }
      />
      {health.signals.map((signal) => (
        <HealthSignal key={signal.kind} signal={signal} copy={copy} formatTime={formatTime} />
      ))}
    </SettingsGroup>
  );
}

function MachineThreads({
  environmentId,
  label,
  copy,
  locale,
}: {
  environmentId: EnvironmentId;
  label: string;
  copy: typeof EN;
  locale: string;
}) {
  const run = useAtomCommand(serverEnvironment.threadLifecycle);
  const allowed = useAtomValue(serverEnvironment.threadLifecycle.permissionAtom(environmentId));
  // Loading and handoffs only read; the server asks for more to restore or to change the setting.
  const canRestore = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [report, setReport] = useState<ThreadLifecycleReport | null>(null);
  const [handoff, setHandoff] = useState<{ threadId: string; text: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [stateFilter, setStateFilter] = useState<"all" | RowState>("all");
  const [reasonFilter, setReasonFilter] = useState<ReasonFilter>("all");
  const disabled = pending || !allowed;
  const configureDisabled = disabled || !canRestore || !canWriteSettings;

  const fail = (description: string) =>
    toastManager.add({ type: "error", title: copy.failed(label), description });
  const send = async (input: Parameters<typeof run>[0]["input"]) => {
    if (disabled) return null;
    setPending(true);
    const result = await run({ environmentId, input }).finally(() => setPending(false));
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      fail(thrownErrorMessage(error) ?? String(error));
    }
    return null;
  };
  const update = async (input: Parameters<typeof send>[0]) => {
    const next = await send(input);
    if (!next) return;
    setReport(next);
    setHandoff(null);
  };
  const createHandoff = async ({ threadId, updatedAt }: ThreadLifecycleRow) => {
    const next = await send({ action: "handoff", threadId, updatedAt });
    if (!next) return;
    if (next.handoff) setHandoff({ threadId, text: next.handoff });
    else fail(copy.noHandoff);
  };

  const rows = report?.rows ?? [];
  const candidates = rows.filter((row) => row.eligible);
  const older = rows.filter((row) => row.legacyReview).length;
  const reminders = rows.filter((row) => row.reason === "suggestion").length;
  const inState = rows.filter((row) => stateFilter === "all" || row.state === stateFilter);
  const shown = inState.filter(
    (row) =>
      reasonFilter === "all" ||
      (reasonFilter === "reusable"
        ? row.reusable
        : reasonFilter === "legacy"
          ? row.legacyReview
          : row.reason === reasonFilter),
  );
  const count = (text: string, matches: number) => `${text} (${matches})`;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });

  const summary = (row: ThreadLifecycleRow, details: ReadonlyArray<string>) => (
    <div className="min-w-0 flex-1 basis-48">
      <p className="text-sm wrap-anywhere">{row.title}</p>
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {[...details, displaySize(row.bytes), date.format(new Date(row.updatedAt))].join(" · ")}
      </p>
    </div>
  );

  return (
    <>
      <SettingsGroup>
        <SettingsRow
          title={copy.overview}
          description={
            <>
              {allowed ? copy.overviewHint : copy.noPermission}
              {report && (
                <span className="block">
                  {label} · {copy.threads(rows.length)} · {displaySize(sumBytes(rows))}
                </span>
              )}
            </>
          }
          control={
            <div className="flex flex-wrap gap-2">
              {report && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void update({ action: "preview", measure: true })}
                >
                  {copy.measure}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => void update({ action: "preview" })}
              >
                {report ? copy.refresh : pending ? copy.loading : copy.load}
              </Button>
            </div>
          }
        />
      </SettingsGroup>
      {report && (
        <>
          {report.health && (
            <HealthSection
              health={report.health}
              copy={copy}
              locale={locale}
              disabled={disabled}
              onCheck={() => void update({ action: "preview", health: true })}
            />
          )}
          <SettingsGroup>
            <SettingsRow
              title={copy.auto}
              description={copy.autoHint}
              control={
                <div className="flex items-center gap-3">
                  <FilterSelect
                    label={copy.interval}
                    value={report.intervalHours}
                    disabled={configureDisabled}
                    options={[...new Set([...INTERVALS, report.intervalHours])]
                      .toSorted((a, b) => a - b)
                      .map((hours) => [hours, copy.hours(hours)] as const)}
                    onChange={(intervalHours) =>
                      void update({ action: "configure", enabled: report.enabled, intervalHours })
                    }
                  />
                  <Switch
                    aria-label={copy.auto}
                    checked={report.enabled}
                    disabled={configureDisabled}
                    onCheckedChange={(enabled) =>
                      void update({
                        action: "configure",
                        enabled,
                        intervalHours: report.intervalHours,
                      })
                    }
                  />
                </div>
              }
            />
            <div>
              <h3 className="px-3 pt-2.5 text-xs font-medium text-muted-foreground sm:px-4">
                {count(copy.candidates, candidates.length)}
              </h3>
              {candidates.length === 0 ? (
                <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                  {copy.noCandidates}
                </p>
              ) : (
                <div className="max-h-64 overflow-y-auto">
                  <ThreadList rows={candidates} label={copy.candidates} copy={copy}>
                    {(row) => summary(row, [row.project, copy.reasons[row.reason]])}
                  </ThreadList>
                </div>
              )}
            </div>
            {older > 0 && (
              <SettingsRow
                title={copy.legacy}
                description={copy.olderHint}
                control={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setStateFilter("all");
                      setReasonFilter("legacy");
                    }}
                  >
                    {count(copy.reviewOlder, older)}
                  </Button>
                }
              />
            )}
            {reminders > 0 && (
              <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                {copy.reminder(reminders)}
              </p>
            )}
          </SettingsGroup>
          <SettingsGroup>
            <div className="flex flex-wrap gap-2 px-3 py-2.5 sm:px-4">
              <FilterSelect
                label={copy.state}
                value={stateFilter}
                options={[
                  ["all", count(copy.allStates, rows.length)],
                  ...(["active", "sleeping", "archived"] as const).map(
                    (value) =>
                      [
                        value,
                        count(copy.states[value], rows.filter((row) => row.state === value).length),
                      ] as const,
                  ),
                ]}
                onChange={setStateFilter}
              />
              <FilterSelect
                label={copy.reason}
                value={reasonFilter}
                options={[
                  ["all", count(copy.allReasons, inState.length)],
                  ["reusable", count(copy.reusable, inState.filter((row) => row.reusable).length)],
                  ["legacy", count(copy.legacy, inState.filter((row) => row.legacyReview).length)],
                  ...(Object.keys(copy.reasons) as RowReason[]).map(
                    (value) =>
                      [
                        value,
                        count(
                          copy.reasons[value],
                          inState.filter((row) => row.reason === value).length,
                        ),
                      ] as const,
                  ),
                ]}
                onChange={setReasonFilter}
              />
            </div>
            {shown.length === 0 && (
              <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">{copy.noMatches}</p>
            )}
            {groupByProject(shown).map(({ projectId, ...group }) => (
              <ProjectThreads key={projectId} {...group} copy={copy}>
                {(row) => (
                  <>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      {summary(row, [
                        copy.states[row.state],
                        copy.reasons[row.reason],
                        ...(row.legacyReview ? [copy.legacy] : []),
                        ...(row.reusable ? [copy.reusable] : []),
                        ...(row.eligible ? [copy.candidate] : []),
                      ])}
                      <div className="flex flex-wrap gap-1.5">
                        {row.state === "archived" && row.reason === "automatic" && (
                          <Button
                            variant="outline"
                            size="xs"
                            aria-label={copy.restoreThread(row.title)}
                            disabled={disabled || !canRestore}
                            onClick={() =>
                              void update({
                                action: "restore",
                                threadId: row.threadId,
                                updatedAt: row.updatedAt,
                              })
                            }
                          >
                            {copy.restore}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={copy.handoffThread(row.title)}
                          disabled={disabled}
                          onClick={() => void createHandoff(row)}
                        >
                          {copy.handoff}
                        </Button>
                      </div>
                    </div>
                    {handoff?.threadId === row.threadId && (
                      <HandoffBrief
                        key={handoff.text}
                        text={handoff.text}
                        copy={copy}
                        onClose={() => setHandoff(null)}
                      />
                    )}
                  </>
                )}
              </ProjectThreads>
            ))}
          </SettingsGroup>
        </>
      )}
    </>
  );
}

/** Lists one machine's threads, archives idle agent threads, and writes handoff briefs. */
export function ThreadLifecyclePanel() {
  const locale = useLocale();
  const copy = locale.startsWith("zh") ? ZH : EN;
  const { environments, connectedEnvironments } = useSettingsScope();
  const machine = environments.length === 1 ? connectedEnvironments[0] : undefined;
  if (machine && machine.serverConfig?.environment.capabilities.threadLifecycle !== true)
    return null;
  return (
    <SettingsSection id="storage-threads" title={copy.title} variant="plain">
      {machine ? (
        <div className="space-y-3">
          {/* Remounts per machine, so nothing loaded from one machine can reach another. */}
          <MachineThreads
            key={machine.environmentId}
            environmentId={machine.environmentId}
            label={machine.label}
            copy={copy}
            locale={locale}
          />
        </div>
      ) : (
        <p role="status" className="px-3 text-sm text-muted-foreground sm:px-4">
          {copy.chooseMachine}
        </p>
      )}
    </SettingsSection>
  );
}
