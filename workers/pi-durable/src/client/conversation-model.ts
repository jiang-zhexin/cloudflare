import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  ConversationTranscript,
  type ConversationView,
  type EntryId,
  type EntryLoader,
  type TranscriptItem,
} from "@earendil-works/pi-durable";

import { MAX_ENTRY_PAGE } from "@/shared/protocol.ts";

export type Gap = Extract<TranscriptItem, { kind: "gap" }>;

/** Keep the server's delta base separate from the (possibly sparse) local transcript. */
export class ConversationModel {
  readonly #load: EntryLoader;
  readonly #transcript: ConversationTranscript;
  #view!: ConversationView;
  #items: readonly TranscriptItem[] = [];

  constructor(load: EntryLoader) {
    this.#load = load;
    this.#transcript = new ConversationTranscript(load, { pageSize: MAX_ENTRY_PAGE });
  }

  receive(view: ConversationView) {
    if (this.#view?.entries === view.entries && this.#view?.before === view.before) {
      this.#view = view;
      return { view, items: this.#items, hasOlder: this.#items[0]?.kind === "earlier" };
    }
    this.#view = view;
    return this.current();
  }

  apply(ops: readonly Op[]) {
    return this.receive(applyImmutable(this.#view, ops));
  }

  current() {
    const { items } = this.#transcript.merge(this.#view);
    this.#items = items;
    return { view: this.#view, items, hasOlder: items[0]?.kind === "earlier" };
  }

  async load(gap?: Gap) {
    if (gap) await this.#transcript.fillGap(gap, ctx);
    else await this.#transcript.loadEarlier(ctx);
  }

  /** Reserve a predecessor on the older page: adjacent IDs may belong to other branches. */
  async reveal(id: number) {
    if (this.current().items.some((item) => item.kind === "entry" && item.entry.id === id)) return;
    const target = id as EntryId;
    const [older, newer] = await Promise.all([
      this.#load({ maxEntryId: target, order: "descending" }, MAX_ENTRY_PAGE, ctx),
      this.#load({ minEntryId: target, order: "ascending" }, MAX_ENTRY_PAGE, ctx),
    ]);
    if (older.items[0]?.id !== target) return;
    const previous = older.items.toReversed();
    const before = older.next === undefined ? undefined : previous.shift()?.id;
    this.#transcript.merge({
      ...this.#view,
      before,
      entries: [...previous, ...newer.items.filter((e) => e.id > id)],
    });
  }
}
