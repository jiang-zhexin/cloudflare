import type { Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationView,
  EntryRecord,
  InboxItem,
  InboxState,
} from "@earendil-works/pi-durable";
import { env } from "cloudflare:workers";

import { BUILTIN_SANDBOX_ENV_ID, type MediaImageRef } from "@/shared/protocol.ts";

export const SHARE_HASH_HEX_LENGTH = 16;
export const SHARE_SANDBOX_ENV_SLUG = "sandbox";
export const SHARE_DIR_SEGMENTS = [".pi", "share"] as const;

export const INLINE_SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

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
const UUID_LOWERCASE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/** Reserve room for `<16-char hash>-` prefix within the 255-byte NAME_MAX filesystem limit. */
const MAX_SHARE_FILENAME_BYTES = 255 - (SHARE_HASH_HEX_LENGTH + 1);

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  json: "application/json",
  jsonl: "application/x-ndjson",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  xml: "application/xml",
  wasm: "application/wasm",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  epub: "application/epub+zip",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "text/plain; charset=utf-8",
  sql: "text/plain; charset=utf-8",
  typ: "text/plain; charset=utf-8",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  weba: "audio/webm",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

export function bytesToHex(bytes: Uint8Array, byteLength = bytes.length): string {
  const limit = Math.min(byteLength, bytes.length);
  let out = "";
  for (let i = 0; i < limit; i++) {
    const byte = bytes[i]!;
    out += HEX[byte >> 4]! + HEX[byte & 0x0f]!;
  }
  return out;
}

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

function clampUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function getLowercaseExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot >= filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

export function mimeTypeForFilename(filename: string): string {
  return EXTENSION_MIME_TYPES[getLowercaseExtension(filename)] ?? "application/octet-stream";
}

export function envSlugForGrantId(grantId: string): string {
  return grantId === BUILTIN_SANDBOX_ENV_ID ? SHARE_SANDBOX_ENV_SLUG : grantId;
}

export function grantIdForEnvSlug(slug: string): string | null {
  if (slug === SHARE_SANDBOX_ENV_SLUG) return BUILTIN_SANDBOX_ENV_ID;
  if (UUID_LOWERCASE_RE.test(slug)) return slug;
  return null;
}

export function sanitizeShareFilename(raw: string | undefined): string | undefined {
  const cleaned = sanitizeMediaFilename(raw);
  if (cleaned === undefined) return undefined;
  let safe = cleaned.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
  if (safe.length === 0 || safe === "." || safe === "..") return undefined;

  const dot = safe.lastIndexOf(".");
  const rawStem = dot > 0 ? safe.slice(0, dot) : safe;
  const rawExt = dot > 0 ? safe.slice(dot) : "";
  const stem = WINDOWS_RESERVED_FILENAME_RE.test(rawStem) ? `_${rawStem}` : rawStem;
  safe = `${stem}${rawExt}`;

  if (utf8ByteLength(safe) > MAX_SHARE_FILENAME_BYTES) {
    const extBytes = utf8ByteLength(rawExt);
    if (extBytes > 0 && extBytes < MAX_SHARE_FILENAME_BYTES - 1) {
      const clampedStem = clampUtf8(stem, MAX_SHARE_FILENAME_BYTES - extBytes);
      safe = `${clampedStem || "file"}${rawExt}`;
    } else {
      safe = clampUtf8(safe, MAX_SHARE_FILENAME_BYTES);
    }
  }
  return safe.length > 0 && isValidShareFilename(safe) ? safe : undefined;
}

export function isValidShareFilename(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") return false;
  if (utf8ByteLength(name) > MAX_SHARE_FILENAME_BYTES) return false;
  if (name.startsWith(".") || name.endsWith(".") || name.endsWith(" ")) return false;
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      ch === "/" ||
      ch === "\\" ||
      ch === '"' ||
      ch === "'" ||
      ch === ";" ||
      ch === "<" ||
      ch === ">" ||
      ch === ":" ||
      ch === "|" ||
      ch === "?" ||
      ch === "*"
    ) {
      return false;
    }
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (WINDOWS_RESERVED_FILENAME_RE.test(stem)) return false;
  return true;
}

export function buildSharedFileStoredName(hash: string, filename: string): string {
  return `${hash}-${filename}`;
}

export function signSharedFileToken(
  key: CryptoKey,
  grantId: string,
  hash: string,
  filename: string,
): Promise<string> {
  return signMediaToken(key, `f:${grantId}:${hash}:${filename}`);
}

export async function buildSharedFileUrl(options: {
  readonly projectId: string;
  readonly grantId: string;
  readonly hash: string;
  readonly filename: string;
  readonly mediaKey: CryptoKey;
}): Promise<string> {
  const token = await signSharedFileToken(
    options.mediaKey,
    options.grantId,
    options.hash,
    options.filename,
  );
  const envSlug = envSlugForGrantId(options.grantId);
  return `${env.PI_ORIGIN}/media/${encodeURIComponent(options.projectId)}/f/${encodeURIComponent(envSlug)}/${options.hash}/${token}/${encodeURIComponent(options.filename)}`;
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
  readonly projectId: string;
  readonly entryId: number;
  readonly index: number;
  readonly mimeType: string;
  readonly filename?: string;
  readonly mediaKey: CryptoKey;
}): Promise<string> {
  const token = await signEntryImageToken(options.mediaKey, options.entryId, options.index);
  const ext = extensionForMimeType(options.mimeType, options.filename);
  return `${env.PI_ORIGIN}/media/${encodeURIComponent(options.projectId)}/e/${options.entryId}/${options.index}/${token}.${ext}`;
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
 * Lists all inline image blocks inside an EntryRecord.
 */
export function listEntryMediaBlocks(entry: EntryRecord): readonly EntryMediaBlock[] {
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
 * Extracts raw binary bytes for the Nth inline image block inside an EntryRecord.
 */
export function extractEntryImage(
  entry: EntryRecord,
  targetIndex: number,
): ExtractedImageBinary | null {
  if (!Number.isSafeInteger(targetIndex) || targetIndex < 0) return null;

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
