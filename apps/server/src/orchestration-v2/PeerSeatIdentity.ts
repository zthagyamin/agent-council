interface PeerSeatKeyInput {
  readonly role: string;
  readonly family: string;
  readonly worktreePath: string | null;
  readonly lane?: string | undefined;
  readonly workstream?: string | undefined;
  readonly chatPerTopic: boolean;
}

/** Compare seats only within the same project and controller. */
export function peerSeatKey(input: PeerSeatKeyInput): string {
  return JSON.stringify([
    input.role,
    input.role === "reviewer" ? input.family : null,
    input.worktreePath,
    input.lane ?? null,
    input.chatPerTopic ? (input.workstream ?? null) : null,
  ]);
}
