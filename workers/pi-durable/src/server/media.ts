import type { Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationView,
  EntryRecord,
  InboxItem,
  InboxState,
} from "@earendil-works/pi-durable";

import type { MediaImageRef } from "../shared/protocol.ts";

export const MEDIA_ENTRY_KIND = "app.media";
/** Keeps a single app.media entry safely below Durable Object SQLite's 8 MB row limit (~3.75 MiB raw binary). */
export const MAX_SAVED_MEDIA_BASE64_CHARACTERS = 5_000_000;

export const INLINE_SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export interface SavedMediaEntryData {
  readonly mimeType: string;
  readonly data: string;
  readonly filename?: string;
  readonly bytes?: number;
}

export interface ExtractedImageBinary {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly filename?: string;
}

export interface EntryMediaBlock {
  readonly index: number;
  readonly mimeType: string;
  readonly data: string;
  readonly filename?: string;
  readonly bytes?: number;
}

interface RawImageBlock {
  readonly type: "image";
  readonly mimeType: string;
  readonly data: string;
  readonly mediaRef?: MediaImageRef;
}

const HEX = "0123456789abcdef";
const TEXT_ENCODER = new TextEncoder();
/** 16 bytes = 128-bit capability token encoded as 32 lowercase hex characters. */
const MEDIA_TOKEN_BYTES = 16;

const MIME_TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "application/pdf": "pdf",
  "application/json": "json",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/xml": "xml",
  "application/octet-stream": "bin",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "weba",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

const SAFE_EXTENSION_RE = /^[a-z0-9]{1,10}$/;

function bytesToHex(bytes: Uint8Array, byteLength = bytes.length): string {
  const limit = Math.min(byteLength, bytes.length);
  let out = "";
  for (let i = 0; i < limit; i++) {
    const byte = bytes[i]!;
    out += HEX[byte >> 4]! + HEX[byte & 0x0f]!;
  }
  return out;
}

export function sanitizeMediaFilename(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const base = trimmed.split(/[\\/]/).at(-1) ?? "";
  let cleaned = "";
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || ch === '"' || ch === "'" || ch === ";" || ch === "\\") {
      cleaned += "_";
    } else {
      cleaned += ch;
    }
  }
  const normalized = cleaned.replace(/^\.+/, "").trim().slice(0, 160);
  return normalized.length > 0 ? normalized : undefined;
}

export function extensionForMimeType(mimeType: string, filename?: string): string {
  const normalizedMime = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  const known = MIME_TYPE_EXTENSIONS[normalizedMime];
  if (known !== undefined) return known;
  if (filename !== undefined) {
    const dot = filename.lastIndexOf(".");
    if (dot > 0 && dot < filename.length - 1) {
      const ext = filename.slice(dot + 1).toLowerCase();
      if (SAFE_EXTENSION_RE.test(ext)) return ext;
    }
  }
  return "bin";
}

export async function buildEntryMediaUrl(options: {
  readonly origin: string;
  readonly projectId: string;
  readonly entryId: number;
  readonly index: number;
  readonly mimeType: string;
  readonly filename?: string;
  readonly mediaKey: CryptoKey;
}): Promise<string> {
  const token = await signEntryImageToken(options.mediaKey, options.entryId, options.index);
  const ext = extensionForMimeType(options.mimeType, options.filename);
  const baseOrigin = options.origin.replace(/\/+$/, "");
  return `${baseOrigin}/media/${encodeURIComponent(options.projectId)}/e/${options.entryId}/${options.index}/${token}.${ext}`;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function encodeUtf8ToBase64(text: string): string {
  return encodeBytesToBase64(TEXT_ENCODER.encode(text));
}

export async function importMediaSecretKey(hexSecret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(hexSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signMediaToken(key: CryptoKey, payload: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(payload));
  return bytesToHex(new Uint8Array(signature), MEDIA_TOKEN_BYTES);
}

export function signEntryImageToken(
  key: CryptoKey,
  entryId: number,
  index: number,
): Promise<string> {
  return signMediaToken(key, `e:${entryId}:${index}`);
}

export function signInboxImageToken(
  key: CryptoKey,
  conversationId: number,
  submissionId: number,
  index: number,
): Promise<string> {
  return signMediaToken(key, `i:${conversationId}:${submissionId}:${index}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRawImageBlock(value: unknown): value is RawImageBlock {
  return (
    isRecord(value) &&
    value.type === "image" &&
    typeof value.mimeType === "string" &&
    typeof value.data === "string"
  );
}

function isSavedMediaEntryData(value: unknown): value is SavedMediaEntryData {
  return (
    isRecord(value) &&
    typeof value.mimeType === "string" &&
    value.mimeType.length > 0 &&
    typeof value.data === "string"
  );
}

export function decodeBase64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function estimateBase64ByteLength(base64: string): number {
  const len = base64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

async function stripContentBlocks(
  content: unknown,
  buildRef: (imageIndex: number) => Promise<MediaImageRef | undefined>,
  counter: { value: number },
): Promise<{ readonly changed: boolean; readonly value: unknown }> {
  if (!Array.isArray(content)) {
    return { changed: false, value: content };
  }

  let changed = false;
  let next: unknown[] | null = null;

  for (let i = 0; i < content.length; i++) {
    const block: unknown = content[i];
    if (isRawImageBlock(block)) {
      const imageIndex = counter.value++;
      const ref = await buildRef(imageIndex);
      if (block.data.length > 0 || (ref !== undefined && block.mediaRef === undefined)) {
        if (next === null) {
          next = content.slice(0, i);
        }
        changed = true;
        next.push({
          ...block,
          data: "",
          ...(ref === undefined ? {} : { mediaRef: ref }),
        });
        continue;
      }
    }
    if (next !== null) {
      next.push(block);
    }
  }

  return changed && next !== null
    ? { changed: true, value: next }
    : { changed: false, value: content };
}

/**
 * Copy-on-write projection of a committed EntryRecord for WebSocket delivery.
 * Replaces inline base64 image payloads with signed MediaImageRef metadata.
 */
export async function projectEntryRecord(
  entry: EntryRecord,
  mediaKey: CryptoKey,
): Promise<EntryRecord> {
  if (entry.kind === MEDIA_ENTRY_KIND) {
    const mediaData = entry.data;
    if (isSavedMediaEntryData(mediaData) && mediaData.data.length > 0) {
      return {
        ...entry,
        data: {
          mimeType: mediaData.mimeType,
          data: "",
          ...(mediaData.filename === undefined ? {} : { filename: mediaData.filename }),
          ...(mediaData.bytes === undefined ? {} : { bytes: mediaData.bytes }),
        },
      };
    }
  }

  const model = entry.model;
  if (!Array.isArray(model) || model.length === 0) return entry;

  const counter = { value: 0 };
  let changed = false;
  let nextModel: unknown[] | null = null;

  for (let i = 0; i < model.length; i++) {
    const message: unknown = model[i];
    if (isRecord(message) && Array.isArray(message.content)) {
      const stripped = await stripContentBlocks(
        message.content,
        async (imageIndex) => ({
          kind: "entry",
          entryId: entry.id,
          index: imageIndex,
          token: await signEntryImageToken(mediaKey, entry.id, imageIndex),
        }),
        counter,
      );
      if (stripped.changed) {
        if (nextModel === null) {
          nextModel = model.slice(0, i);
        }
        changed = true;
        nextModel.push({ ...message, content: stripped.value });
        continue;
      }
    }
    if (nextModel !== null) {
      nextModel.push(message);
    }
  }

  if (!changed || nextModel === null) return entry;
  return {
    ...entry,
    model: nextModel as NonNullable<EntryRecord["model"]>,
  };
}

function isEntryRecordLike(value: unknown): value is EntryRecord {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.conversationId === "number" &&
    typeof value.kind === "string"
  );
}

async function projectInboxItem(
  item: InboxItem,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<InboxItem> {
  if (item.mode === "write") return item;
  const counter = { value: 0 };
  const stripped = await stripContentBlocks(
    item.content,
    async (imageIndex) => ({
      kind: "inbox",
      conversationId,
      submissionId: item.id,
      index: imageIndex,
      token: await signInboxImageToken(mediaKey, conversationId, item.id, imageIndex),
    }),
    counter,
  );
  if (!stripped.changed) return item;
  return {
    ...item,
    content: stripped.value as Extract<InboxItem, { mode: "steer" | "followUp" }>["content"],
  };
}

function isInboxItemLike(value: unknown): value is InboxItem {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    (value.mode === "steer" || value.mode === "followUp" || value.mode === "write")
  );
}

async function projectInboxState(
  inbox: InboxState,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<InboxState> {
  if (!Array.isArray(inbox.items) || inbox.items.length === 0) return inbox;

  let changed = false;
  let nextItems: InboxItem[] | null = null;
  for (let i = 0; i < inbox.items.length; i++) {
    const item = inbox.items[i];
    if (item === undefined) continue;
    const projected = await projectInboxItem(item, conversationId, mediaKey);
    if (projected !== item) {
      if (nextItems === null) nextItems = inbox.items.slice(0, i);
      changed = true;
    }
    if (nextItems !== null) nextItems.push(projected);
  }

  if (!changed || nextItems === null) return inbox;
  return { ...inbox, items: nextItems };
}

function stripStrayInlineImages(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    let changed = false;
    let next: JsonValue[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === undefined) continue;
      const projected = stripStrayInlineImages(item);
      if (projected !== item) {
        if (next === null) next = value.slice(0, i);
        changed = true;
      }
      if (next !== null) next.push(projected);
    }
    return changed && next !== null ? next : value;
  }

  if (isRawImageBlock(value) && value.data.length > 0) {
    return { ...value, data: "" } as JsonValue;
  }

  let changed = false;
  let nextObj: Record<string, JsonValue> | null = null;
  const entries = Object.entries(value);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i];
    if (pair === undefined) continue;
    const [key, child] = pair;
    if (child === undefined) continue;
    const projected = stripStrayInlineImages(child);
    if (projected !== child) {
      if (nextObj === null) {
        nextObj = {};
        for (let j = 0; j < i; j++) {
          const prev = entries[j];
          if (prev !== undefined && prev[1] !== undefined) {
            nextObj[prev[0]] = prev[1];
          }
        }
      }
      changed = true;
    }
    if (nextObj !== null) {
      nextObj[key] = projected;
    }
  }
  return changed && nextObj !== null ? nextObj : value;
}

async function projectDocsRecord(
  docs: ConversationView["docs"],
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<ConversationView["docs"]> {
  let changed = false;
  let nextDocs: Record<string, (typeof docs)[string]> | null = null;
  const keys = Object.keys(docs);

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const docValue = docs[key];
    if (docValue === undefined) continue;

    let projected = docValue;
    if (key === "pi.inbox" && isRecord(docValue) && Array.isArray(docValue.items)) {
      projected = (await projectInboxState(
        docValue as unknown as InboxState,
        conversationId,
        mediaKey,
      )) as unknown as (typeof docs)[string];
    } else {
      projected = stripStrayInlineImages(docValue) as (typeof docs)[string];
    }

    if (projected !== docValue) {
      if (nextDocs === null) {
        nextDocs = {};
        for (let j = 0; j < i; j++) {
          const prevKey = keys[j];
          if (prevKey !== undefined) {
            const prevVal = docs[prevKey];
            if (prevVal !== undefined) nextDocs[prevKey] = prevVal;
          }
        }
      }
      changed = true;
    }
    if (nextDocs !== null) {
      nextDocs[key] = projected;
    }
  }

  return changed && nextDocs !== null ? nextDocs : docs;
}

/**
 * Pure copy-on-write projection of a ConversationView for outbound WebSocket delivery.
 */
export async function projectConversationView(
  view: ConversationView,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<ConversationView> {
  let entriesChanged = false;
  let nextEntries: EntryRecord[] | null = null;

  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i];
    if (entry === undefined) continue;
    const projected = await projectEntryRecord(entry, mediaKey);
    if (projected !== entry) {
      if (nextEntries === null) nextEntries = view.entries.slice(0, i);
      entriesChanged = true;
    }
    if (nextEntries !== null) nextEntries.push(projected);
  }

  const nextDocs = await projectDocsRecord(view.docs, conversationId, mediaKey);
  if (!entriesChanged && nextDocs === view.docs) return view;

  return {
    ...view,
    ...(entriesChanged && nextEntries !== null ? { entries: nextEntries } : {}),
    ...(nextDocs !== view.docs ? { docs: nextDocs } : {}),
  };
}

async function projectSetValue(
  path: readonly (string | number)[],
  value: JsonValue,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<JsonValue> {
  if (path[0] === "entries") {
    if (path.length === 1 && Array.isArray(value)) {
      let changed = false;
      const mapped = await Promise.all(
        value.map(async (item) => {
          if (!isEntryRecordLike(item)) return stripStrayInlineImages(item);
          const projected = await projectEntryRecord(item, mediaKey);
          if (projected !== item) changed = true;
          return projected as unknown as JsonValue;
        }),
      );
      return changed ? mapped : value;
    }
    if (path.length === 2 && isEntryRecordLike(value)) {
      return (await projectEntryRecord(value, mediaKey)) as unknown as JsonValue;
    }
    return stripStrayInlineImages(value);
  }

  if (path[0] === "docs") {
    if (path.length === 1 && isRecord(value)) {
      return (await projectDocsRecord(
        value as unknown as ConversationView["docs"],
        conversationId,
        mediaKey,
      )) as unknown as JsonValue;
    }
    if (
      path.length === 2 &&
      path[1] === "pi.inbox" &&
      isRecord(value) &&
      Array.isArray(value.items)
    ) {
      return (await projectInboxState(
        value as unknown as InboxState,
        conversationId,
        mediaKey,
      )) as unknown as JsonValue;
    }
    if (path[1] === "pi.inbox" && path[2] === "items") {
      if (path.length === 3 && Array.isArray(value)) {
        let changed = false;
        const mapped = await Promise.all(
          value.map(async (item) => {
            if (!isInboxItemLike(item)) return stripStrayInlineImages(item);
            const projected = await projectInboxItem(item, conversationId, mediaKey);
            if (projected !== item) changed = true;
            return projected as unknown as JsonValue;
          }),
        );
        return changed ? mapped : value;
      }
      if (path.length === 4 && isInboxItemLike(value)) {
        return (await projectInboxItem(value, conversationId, mediaKey)) as unknown as JsonValue;
      }
    }
  }

  return stripStrayInlineImages(value);
}

/**
 * Pure copy-on-write projection of a Chord Delta Op batch before sending over WebSocket.
 */
export async function projectOps(
  ops: readonly Op[],
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<readonly Op[]> {
  let changed = false;
  let nextOps: Op[] | null = null;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op === undefined) continue;

    let projected: Op = op;
    switch (op[0]) {
      case "r": {
        const value = op[1];
        if (isRecord(value) && Array.isArray(value.entries) && isRecord(value.docs)) {
          const nextView = await projectConversationView(
            value as unknown as ConversationView,
            conversationId,
            mediaKey,
          );
          if (nextView !== (value as unknown)) {
            projected = ["r", nextView as unknown as JsonValue];
          }
        } else {
          const nextVal = stripStrayInlineImages(value);
          if (nextVal !== value) projected = ["r", nextVal];
        }
        break;
      }
      case "s": {
        const nextVal = await projectSetValue(op[1], op[2], conversationId, mediaKey);
        if (nextVal !== op[2]) {
          projected = ["s", op[1], nextVal];
        }
        break;
      }
      case "p": {
        const path = op[1];
        const items = op[4];
        if (items.length > 0) {
          let itemsChanged = false;
          let nextItems: JsonValue[] | null = null;
          const isEntriesSplice = path.length === 1 && path[0] === "entries";
          const isInboxSplice =
            path.length === 3 &&
            path[0] === "docs" &&
            path[1] === "pi.inbox" &&
            path[2] === "items";

          for (let j = 0; j < items.length; j++) {
            const item = items[j];
            if (item === undefined) continue;
            let nextItem: JsonValue = item;
            if (isEntriesSplice && isEntryRecordLike(item)) {
              nextItem = (await projectEntryRecord(item, mediaKey)) as unknown as JsonValue;
            } else if (isInboxSplice && isInboxItemLike(item)) {
              nextItem = (await projectInboxItem(
                item,
                conversationId,
                mediaKey,
              )) as unknown as JsonValue;
            } else {
              nextItem = stripStrayInlineImages(item);
            }
            if (nextItem !== item) {
              if (nextItems === null) nextItems = items.slice(0, j);
              itemsChanged = true;
            }
            if (nextItems !== null) nextItems.push(nextItem);
          }

          if (itemsChanged && nextItems !== null) {
            projected = ["p", path, op[2], op[3], nextItems];
          }
        }
        break;
      }
      case "d":
      case "a":
      case "t":
      case "m":
        break;
    }

    if (projected !== op) {
      if (nextOps === null) nextOps = ops.slice(0, i);
      changed = true;
    }
    if (nextOps !== null) nextOps.push(projected);
  }

  return changed && nextOps !== null ? nextOps : ops;
}

/**
 * Lists all media blocks (inline images in model messages or saved app.media payloads) inside an EntryRecord.
 */
export function listEntryMediaBlocks(entry: EntryRecord): readonly EntryMediaBlock[] {
  if (entry.kind === MEDIA_ENTRY_KIND && isSavedMediaEntryData(entry.data)) {
    if (entry.data.data.length === 0) return [];
    const filename = sanitizeMediaFilename(entry.data.filename);
    const bytes =
      typeof entry.data.bytes === "number" && Number.isFinite(entry.data.bytes)
        ? entry.data.bytes
        : estimateBase64ByteLength(entry.data.data);
    return [
      {
        index: 0,
        mimeType: entry.data.mimeType,
        data: entry.data.data,
        ...(filename === undefined ? {} : { filename }),
        bytes,
      },
    ];
  }

  const model = entry.model;
  if (!Array.isArray(model)) return [];

  const blocks: EntryMediaBlock[] = [];
  let currentIndex = 0;
  for (const message of model) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRawImageBlock(block)) continue;
      const idx = currentIndex++;
      if (block.data.length === 0) continue;
      blocks.push({
        index: idx,
        mimeType: block.mimeType,
        data: block.data,
        bytes: estimateBase64ByteLength(block.data),
      });
    }
  }
  return blocks;
}

/**
 * Extracts raw binary bytes for the Nth media block inside an EntryRecord (either an inline model image or an app.media entry).
 */
export function extractEntryImage(
  entry: EntryRecord,
  targetIndex: number,
): ExtractedImageBinary | null {
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) return null;

  if (entry.kind === MEDIA_ENTRY_KIND) {
    if (targetIndex !== 0 || !isSavedMediaEntryData(entry.data) || entry.data.data.length === 0) {
      return null;
    }
    const bytes = decodeBase64ToBytes(entry.data.data);
    if (bytes === null) return null;
    const filename = sanitizeMediaFilename(entry.data.filename);
    return {
      mimeType: entry.data.mimeType,
      bytes,
      ...(filename === undefined ? {} : { filename }),
    };
  }

  const model = entry.model;
  if (!Array.isArray(model)) return null;

  let currentIndex = 0;
  for (const message of model) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRawImageBlock(block)) continue;
      if (currentIndex === targetIndex) {
        if (block.data.length === 0) return null;
        const bytes = decodeBase64ToBytes(block.data);
        if (bytes === null) return null;
        return { mimeType: block.mimeType, bytes };
      }
      currentIndex++;
    }
  }
  return null;
}

/**
 * Extracts raw binary image bytes for the Nth image block inside a queued UserInput content array.
 */
export function extractUserInputImage(
  content: unknown,
  targetIndex: number,
): ExtractedImageBinary | null {
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) return null;
  if (!Array.isArray(content)) return null;

  let currentIndex = 0;
  for (const block of content) {
    if (!isRawImageBlock(block)) continue;
    if (currentIndex === targetIndex) {
      if (block.data.length === 0) return null;
      const bytes = decodeBase64ToBytes(block.data);
      if (bytes === null) return null;
      return { mimeType: block.mimeType, bytes };
    }
    currentIndex++;
  }
  return null;
}
