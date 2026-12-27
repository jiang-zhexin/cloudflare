import type {
  ConversationView,
  EntryRecord,
  InboxItem,
  InboxState,
} from "@earendil-works/pi-durable";
import { env } from "cloudflare:workers";

import { AppUserEntry, UserBashEntry } from "@/shared/entries.ts";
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
}

export interface EntryMediaBlock {
  readonly index: number;
  readonly mimeType: string;
  readonly data: string;
  readonly bytes: number;
}

// Existing shared-file transport budgets, also used for remote attachment reads and writes.
export const SHARED_FILE_STREAM_CHUNK_BYTES = 512 * 1024;
export const SHARED_FILE_OPEN_TIMEOUT_MS = 30_000;

interface RawImageBlock {
  readonly type: "image";
  readonly mimeType: string;
  readonly data: string;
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
  const { read } = TEXT_ENCODER.encodeInto(value, new Uint8Array(maxBytes));
  return value.slice(0, read);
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
  // Clamp the final stored name in UTF-8 bytes, not UTF-16 code units (which can split a surrogate pair).
  const normalized = cleaned.replace(/^\.+/, "").trim().toWellFormed();
  return normalized.length > 0 ? normalized : undefined;
}

export function extensionForMimeType(mimeType: string): string {
  const normalized = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  return MIME_TYPE_EXTENSIONS[normalized] ?? "bin";
}

export async function buildEntryMediaUrl(options: {
  readonly projectId: string;
  readonly entryId: number;
  readonly index: number;
  readonly mimeType: string;
  readonly mediaKey: CryptoKey;
}): Promise<string> {
  const token = await signEntryImageToken(options.mediaKey, options.entryId, options.index);
  const ext = extensionForMimeType(options.mimeType);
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

export async function signMediaToken(key: CryptoKey, payload: string): Promise<string> {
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

// Only nonempty, top-level content images are addressable. Keep the same ordering for
// projection, read_conversation and the signed inbox/entry routes.
function* contentImages(content: unknown): Generator<RawImageBlock> {
  if (!Array.isArray(content)) return;
  for (const block of content) if (isRawImageBlock(block) && block.data) yield block;
}

function* entryImages(entry: EntryRecord): Generator<RawImageBlock> {
  for (const message of entry.model ?? [])
    if (message.role === "user" || message.role === "toolResult")
      yield* contentImages(message.content);
}

async function projectContent<T>(
  content: T,
  buildRef: () => Promise<MediaImageRef | undefined>,
  appInput = false,
): Promise<T> {
  // Attribution and inline file text are model-only; retain the block position for userMessage.
  if (appInput && Array.isArray(content) && content[0]?.type === "text")
    content = [{ type: "text", text: "" }, ...content.slice(1)] as T;
  if (!Array.isArray(content) || !content.some(isRawImageBlock)) return content;
  return (await Promise.all(
    content.map((block: unknown) => {
      if (!isRawImageBlock(block)) return block;
      const image = { type: "image", mimeType: block.mimeType, data: "" };
      return block.data
        ? buildRef().then((mediaRef) => (mediaRef ? { ...image, mediaRef } : image))
        : image;
    }),
  )) as T;
}

/** Copy only changed records. Tool details, arguments and diagnostics can contain
 * nested image blocks too, but those are not addressable content. */
export async function projectEntryRecord(
  entry: EntryRecord,
  mediaKey: CryptoKey,
): Promise<EntryRecord> {
  if (entry.edits !== undefined) {
    const { edits: _edits, ...shown } = entry;
    entry = shown;
  }
  let index = 0;
  const ref = async (publish: boolean): Promise<MediaImageRef | undefined> => {
    const i = index++;
    if (!publish) return;
    return {
      kind: "entry",
      entryId: entry.id,
      index: i,
      token: await signEntryImageToken(mediaKey, entry.id, i),
    };
  };
  let model: NonNullable<EntryRecord["model"]>[number][] | undefined;
  for (const [i, message] of (entry.model ?? []).entries()) {
    if (message.role === "system") {
      model ??= entry.model!.slice();
      model[i] = { role: "system", content: "", timestamp: message.timestamp };
    } else if (message.role === "user" || message.role === "toolResult") {
      // Codemode image() is model-only. Publishing it requires an explicit share_file.
      const publish = message.role === "user" || message.toolName !== "codemode";
      const content = await projectContent(
        message.content,
        () => ref(publish),
        entry.kind === AppUserEntry.kind,
      );
      if (content !== message.content) {
        model ??= entry.model!.slice();
        model[i] = { ...message, content } as typeof message;
      }
    }
  }
  return stripStrayInlineImages(model ? { ...entry, model } : entry);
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
  let index = 0;
  const content = await projectContent(
    item.content,
    async () => {
      const i = index++;
      return {
        kind: "inbox",
        conversationId,
        submissionId: item.id,
        index: i,
        token: await signInboxImageToken(mediaKey, conversationId, item.id, i),
      };
    },
    item.entry?.kind === AppUserEntry.kind,
  );
  return content === item.content ? item : { ...item, content };
}

async function projectInboxState(
  inbox: InboxState,
  conversationId: number,
  mediaKey: CryptoKey,
): Promise<InboxState> {
  const items = await Promise.all(
    inbox.items.map((item) => projectInboxItem(item, conversationId, mediaKey)),
  );
  return stripStrayInlineImages(
    items.some((item, i) => item !== inbox.items[i]) ? { ...inbox, items } : inbox,
  );
}

function stripStrayInlineImages<T>(value: T): T {
  if (Array.isArray(value)) {
    let next: unknown[] | undefined;
    for (const [i, child] of value.entries()) {
      const projected = stripStrayInlineImages(child);
      if (child !== projected) (next ??= value.slice())[i] = projected;
    }
    return (next ?? value) as T;
  }
  if (!isRecord(value)) return value;
  let next: Record<string, unknown> | undefined;
  if (isRawImageBlock(value) && value.data) next = { ...value, data: "" };
  for (const [key, child] of Object.entries(value)) {
    const projected = stripStrayInlineImages(child);
    if (child !== projected) (next ??= { ...value })[key] = projected;
  }
  return (next ?? value) as T;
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
      } else docs[key] = stripStrayInlineImages(value);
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
  return Array.from(entryImages(entry), ({ mimeType, data }, index) => ({
    index,
    mimeType,
    data,
    bytes: estimateBase64ByteLength(data),
  }));
}

function extractImage(images: Iterable<RawImageBlock>, index: number): ExtractedImageBinary | null {
  if (!Number.isSafeInteger(index) || index < 0) return null;
  for (const { data, mimeType } of images) {
    if (index-- !== 0) continue;
    const bytes = decodeBase64ToBytes(data);
    return bytes ? { mimeType, bytes } : null;
  }
  return null;
}

export function extractEntryImage(entry: EntryRecord, index: number) {
  return extractImage(entryImages(entry), index);
}

export function extractUserInputImage(content: unknown, index: number) {
  return extractImage(contentImages(content), index);
}
