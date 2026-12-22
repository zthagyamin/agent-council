import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { codexDispatchState } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";

export function CodexDispatchNotice({
  limits,
  now,
  prefix,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
  readonly prefix?: string | undefined;
}) {
  const gt = useGT();
  if (
    !limits.windows.some(
      (w) => (w.kind === "weekly" || w.kind === "session") && w.usedPercent >= 100,
    )
  )
    return null;
  const state = codexDispatchState(limits, now);
  if (state === "plan") return null;
  const notice =
    state === "credits"
      ? gt("Weekly limit reached. New Codex assignments may use credits.")
      : state === "session"
        ? gt("Short window exhausted. Automatic Codex assignments paused.")
        : state === "blocked"
          ? gt("Weekly limit reached. No usable credits confirmed.")
          : gt("Awaiting a fresh quota reading before assigning Codex work.");
  return (
    <p
      className={
        state === "credits" ? "text-xs font-medium text-warning" : "text-xs text-muted-foreground"
      }
    >
      {prefix ? prefix + " · " : null}
      {notice}
    </p>
  );
}
