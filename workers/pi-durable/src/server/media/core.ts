import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationView,
  EntryRecord,
  InboxItem,
  InboxState,
} from "@earendil-works/pi-durable";
import { env } from "cloudflare:workers";

import { UserBashEntry } from "@/shared/entries.ts";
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
  // Context edits and system sections belong to the model, not the chat feed.
  const { edits: _edits, ...shown } = entry;
  if (entry.edits !== undefined) entry = shown;
  const model = entry.model;
  if (!model?.length) return entry;

  const counter = { value: 0 };
  let changed = false;
  let nextModel: unknown[] | null = null;

  for (let i = 0; i < model.length; i++) {
    const message = model[i]!;
    if (message.role === "system") {
      nextModel ??= model.slice(0, i);
      nextModel.push({ role: "system", content: "", timestamp: message.timestamp });
      changed = true;
      continue;
    }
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

async function projectInboxItem(
  item: InboxItem,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<InboxItem> {
  // A queued write can itself carry arbitrary model messages. The UI only shows user Bash.
  if (item.mode === "write")
    return {
      id: item.id,
      mode: item.mode,
      entry:
        item.entry.kind === UserBashEntry.kind
          ? { kind: item.entry.kind, data: item.entry.data ?? null }
          : {},
    };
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

/** One mapper per watch. Revisions from Durable share unchanged records and docs.
 * Only diff the projected values, so a splice, reconnect and a history page agree. */
export function createViewProjector(conversationId: number, mediaKey: CryptoKey) {
  const cache = new WeakMap<EntryRecord, Promise<EntryRecord>>();
  let raw: ConversationView | undefined;
  let previous: ConversationView | undefined;
  return async (view: ConversationView): Promise<ConversationView> => {
    const entries =
      previous && raw?.entries === view.entries
        ? previous.entries
        : await Promise.all(
            view.entries.map((entry) => {
              let result = cache.get(entry);
              if (!result) {
                result = projectEntryRecord(entry, mediaKey);
                cache.set(entry, result);
              }
              return result;
            }),
          );
    const docs: Record<string, ConversationView["docs"][string]> = {};
    for (const key of ["pi.live", "pi.usage", "pi.agent", "pi.inbox"]) {
      const value = view.docs[key];
      if (!value) continue;
      if (previous && raw?.docs[key] === value) docs[key] = previous.docs[key]!;
      else if (key === "pi.inbox")
        docs[key] = await projectInboxState(value as InboxState, conversationId, mediaKey);
      else if (key === "pi.agent") {
        const { model, thinkingLevel } = value;
        docs[key] = {
          ...(model === undefined ? {} : { model }),
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        };
      } else docs[key] = stripStrayInlineImages(value) as typeof value;
    }
    raw = view;
    previous = { ...view, entries, docs };
    return previous;
  };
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
