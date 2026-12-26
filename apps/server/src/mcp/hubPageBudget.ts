// Registered coordinators can inspect any evidence. As broad browsing grows,
// trade page size for another explicit page rather than dropping results or stopping work.
// The caller's service isolates environments. Keep counters, never prompts or tool text.
const windows = new WeakMap<object, Map<string, { used: number }>>();
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
export function hubPageBudget(server: object, caller: string, run: string) {
  let recent = windows.get(server);
  if (!recent) {
    recent = new Map();
    windows.set(server, recent);
  }
  const key = JSON.stringify([caller, run]);
  let budget = recent.get(key);
  if (!budget) {
    const oldest = recent.keys().next().value;
    if (recent.size >= 128 && oldest !== undefined) recent.delete(oldest);
    budget = { used: 0 };
    recent.set(key, budget);
  }
  const current = budget;
  return {
    get pageBytes() {
      return Math.max(8000, Math.min(18000, 48000 - current.used));
    },
    record(value: unknown) {
      current.used += bytes(value);
    },
  };
}

export function fitHubListPage<T>(
  rows: readonly T[],
  cursor: number,
  total: number,
  header: object,
  budget: ReturnType<typeof hubPageBudget>,
  requested = rows.length,
): { threads: T[]; nextCursor: number | null } {
  const threads: T[] = [];
  let size = bytes(header) + 48;
  for (const row of rows) {
    size += bytes(row) + 1;
    if (threads.length && size > budget.pageBytes) break;
    threads.push(row);
  }
  const next = cursor + (threads.length < rows.length ? threads.length : requested);
  const result = { threads, nextCursor: next > cursor && next < total ? next : null };
  budget.record({ ...header, ...result });
  return result;
}
