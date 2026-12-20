import { EnvironmentId, ThreadId, type ExecutionIndexEntry } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it } from "vite-plus/test";
import { executionSelection } from "./executionScope";
const env = EnvironmentId.make("local");
const key = (id: string) => scopedThreadKey(scopeThreadRef(env, ThreadId.make(id)));
const target = scopeThreadRef(env, ThreadId.make("owner"));
const row = (id: string, owner?: string): ExecutionIndexEntry => ({
  id: ThreadId.make(id),
  owner: owner ? ThreadId.make(owner) : null,
  archived: false,
  busy: false,
});
it("honors manual moves, protects other groups and never guesses from an unrelated row", () => {
  const rows = [
    row("owner"),
    row("a", "owner"),
    row("b", "owner"),
    row("c", "owner"),
    row("sub", "b"),
    row("manual"),
    row("ordinary"),
  ];
  const plan = executionSelection(
    target,
    rows,
    "thread.delete",
    { [key("owner")]: [key("manual")], [key("other")]: [key("b")] },
    { [key("c")]: { section: "preview", projectKey: "p" } },
  );
  expect(plan.scope.members).toEqual(["a", "manual"]);
  expect(plan.scope.excluded).toEqual(["b", "c"]);
  expect(plan.scope.manual).toEqual(["manual"]);
});
it("never follows a cycle back into the controller and refuses a hidden busy worker", () => {
  const rows = [row("owner", "nested"), row("a", "owner"), { ...row("nested", "a"), busy: true }];
  const plan = executionSelection(target, rows, "thread.archive", {}, {});
  expect(plan.scope.members).toEqual(["a", "nested"]);
  expect(plan.busy).toBe(true);
});
