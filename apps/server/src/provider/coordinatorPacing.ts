// Session object identity also isolates environments. Keep no arguments, results, or balances.
// Deliver a bounded checkpoint on a normal T3 reply, never a new model turn or a user message.
const hints = new WeakMap<object, { owner: object; repeated: boolean }>();
export function setCoordinatorHint(session: object, owner: object, repeated: boolean) {
  hints.set(session, { owner, repeated });
}
export function clearCoordinatorHint(session: object, owner: object) {
  if (hints.get(session)?.owner === owner) hints.delete(session);
}
export function takeCoordinatorHint(session: object) {
  const hint = hints.get(session);
  if (!hint) return;
  hints.delete(session);
  return hint.repeated
    ? "T3: identical successful checks recurred. Reuse unchanged evidence. Recheck on input changes, uncertainty or required verification."
    : "T3 budget checkpoint: batch remaining independent work. Skip redundant calls. Finish required verification and preserve quality.";
}
