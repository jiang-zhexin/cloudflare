import { diffRevisions, type Op } from "@earendil-works/chord/delta";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";

import type { ServerEvent, ConversationSummary } from "@/shared/protocol.ts";

type Snapshot = Extract<ServerEvent, { type: "session.snapshot" }>;
type Delta = Extract<ServerEvent, { type: "session.ops" }>;
export type ProjectChange =
  | "connect"
  | "defaults"
  | "topology"
  | "environments"
  | { id: number; patch: Partial<Pick<ConversationSummary, "title" | "envGrantId" | "envCwd">> };
type Source = {
  conversations(): Promise<Snapshot["conversations"]>;
  environments(): Promise<Snapshot["envGrants"]>;
  defaults(
    grants: Snapshot["envGrants"],
  ): Pick<Snapshot, "defaultEnvGrantId" | "defaultThinkingLevel">;
};

// Normalize optional fields once on the way in; untouched slices keep their identity.
function wire<T>(value: T): T {
  return copyJson(value as unknown as JsonValue, { omitUndefinedProperties: true }) as T;
}

/** Disposable read model. A targeted delta addresses an ID, not an index that could change during hibernation. */
export class ProjectView {
  #snapshot?: Snapshot;
  readonly #index = new Map<number, number>();
  reset() {
    this.#snapshot = undefined;
    this.#index.clear();
  }

  async update(
    change: ProjectChange,
    source: Source,
    allV2: boolean,
  ): Promise<{ snapshot?: Snapshot; delta?: Delta }> {
    const prev = this.#snapshot;
    if (typeof change === "object" && (prev || allV2)) {
      const { id, patch } = change;
      const index = this.#index.get(id);
      if (prev && index !== undefined) {
        const summary = prev.conversations[index]!;
        this.#snapshot = {
          ...prev,
          conversations: prev.conversations.with(index, wire({ ...summary, ...patch })),
        };
      }
      const ops: Op[] = Object.entries(patch).map(([key, value]) =>
        value === undefined ? ["d", [key]] : ["s", [key], value],
      );
      return { snapshot: this.#snapshot, delta: { type: "session.ops", conversationId: id, ops } };
    }
    if (prev && change === "connect")
      return { snapshot: prev, delta: { type: "session.ops", ops: [] } };
    const [conversations, envGrants] = await Promise.all([
      !prev || change === "topology" ? source.conversations().then(wire) : prev.conversations,
      !prev || change === "environments" ? source.environments().then(wire) : prev.envGrants,
    ]);
    if (prev?.conversations !== conversations) {
      this.#index.clear();
      conversations.forEach((c, i) => this.#index.set(c.id, i));
    }
    const snapshot: Snapshot = {
      type: "session.snapshot",
      protocol: 2,
      conversations,
      envGrants,
      ...source.defaults(envGrants),
    };
    this.#snapshot = snapshot;
    if (!prev) return { snapshot };
    const ops = diffRevisions(prev as unknown as JsonValue, snapshot as unknown as JsonValue);
    return { snapshot, delta: { type: "session.ops", ops } };
  }
}
