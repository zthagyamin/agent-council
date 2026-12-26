import { describe, expect, it } from "@effect/vitest";
import { peerSeatKey } from "./PeerSeatIdentity.ts";

describe("peerSeatKey", () => {
  const seat = {
    role: "experiment",
    family: "codex",
    worktreePath: null,
    lane: "prediction",
    workstream: "study",
    chatPerTopic: true,
  };

  it("preserves role, workspace, lane and coordinator topic isolation", () => {
    for (const change of [
      { role: "engineering" },
      { worktreePath: "/test/checkout" },
      { lane: "scoring" },
      { workstream: "study2" },
      { workstream: undefined },
    ]) {
      expect(peerSeatKey({ ...seat, ...change })).not.toBe(peerSeatKey(seat));
    }
  });

  it("splits reviewers by model family and keeps one research seat per role outside the hub", () => {
    const reviewer = { ...seat, role: "reviewer" };
    expect(peerSeatKey({ ...reviewer, family: "claude" })).not.toBe(peerSeatKey(reviewer));
    const standalone = { ...seat, chatPerTopic: false };
    expect(peerSeatKey({ ...standalone, family: "claude", workstream: "study2" })).toBe(
      peerSeatKey(standalone),
    );
  });
});
