import { MAX_TAVERN_CARD_JSON_CHARACTERS } from "@/shared/tavern.ts";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const latin1Decoder = new TextDecoder("latin1");
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export interface ParsedTavernCardFile {
  readonly fileName: string;
  readonly rawJson: string;
  readonly name: string;
  readonly descriptionLength: number;
  readonly embeddedLorebookCount: number;
  readonly greetings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64ToUtf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return utf8Decoder.decode(bytes);
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function extractCardJsonFromPngBytes(bytes: Uint8Array): string {
  if (!isPng(bytes)) {
    throw new Error("所选文件不是有效的 PNG 角色卡。");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let ccv3Payload: string | undefined;
  let charaPayload: string | undefined;

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = latin1Decoder.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "tEXt") {
      const chunkData = bytes.subarray(dataStart, dataEnd);
      const nulIndex = chunkData.indexOf(0);
      if (nulIndex > 0) {
        const keyword = latin1Decoder.decode(chunkData.subarray(0, nulIndex)).toLowerCase();
        if (keyword === "ccv3" || keyword === "chara") {
          const text = latin1Decoder.decode(chunkData.subarray(nulIndex + 1));
          if (keyword === "ccv3") ccv3Payload = text;
          else charaPayload = text;
        }
      }
    } else if (type === "iTXt") {
      const chunkData = bytes.subarray(dataStart, dataEnd);
      const nulIndex = chunkData.indexOf(0);
      if (nulIndex > 0 && nulIndex + 2 < chunkData.byteLength) {
        const keyword = latin1Decoder.decode(chunkData.subarray(0, nulIndex)).toLowerCase();
        const compressionFlag = chunkData[nulIndex + 1];
        if ((keyword === "ccv3" || keyword === "chara") && compressionFlag === 0) {
          let cursor = nulIndex + 3;
          const langEnd = chunkData.indexOf(0, cursor);
          if (langEnd !== -1) {
            cursor = langEnd + 1;
            const transEnd = chunkData.indexOf(0, cursor);
            if (transEnd !== -1) {
              const text = utf8Decoder.decode(chunkData.subarray(transEnd + 1));
              if (keyword === "ccv3") ccv3Payload = text;
              else charaPayload = text;
            }
          }
        }
      }
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  const chosen = ccv3Payload ?? charaPayload;
  if (chosen === undefined || chosen.trim().length === 0) {
    throw new Error("该 PNG 图片中未找到角色卡元数据（chara / ccv3）。");
  }

  let rawJson: string;
  try {
    rawJson = decodeBase64ToUtf8(chosen);
  } catch {
    throw new Error("PNG 中的角色卡数据无法进行 Base64 解码。");
  }

  if (rawJson.length > MAX_TAVERN_CARD_JSON_CHARACTERS) {
    throw new Error("角色卡元数据体积过大，超出限制。");
  }
  return rawJson;
}

function countEnabledEntries(rawEntries: unknown): number {
  const list: unknown[] = Array.isArray(rawEntries)
    ? rawEntries
    : isRecord(rawEntries)
      ? Object.values(rawEntries)
      : [];
  let enabled = 0;
  for (const item of list) {
    if (!isRecord(item)) continue;
    if (item.disable === true || item.enabled === false) continue;
    if (typeof item.content !== "string" || item.content.trim().length === 0) continue;
    enabled++;
  }
  return enabled;
}

function previewGreetingText(raw: string, charName: string): string {
  const replaced = raw.replace(/\{\{\s*char\s*\}\}/gi, charName).trim();
  const singleLine = replaced.replace(/\s+/g, " ");
  return singleLine.length > 96 ? `${singleLine.slice(0, 95)}…` : singleLine;
}

/**
 * Extracts character card JSON from a PNG file and discards all pixel data immediately.
 */
export async function parseTavernCardPng(file: File): Promise<ParsedTavernCardFile> {
  const buffer = await file.arrayBuffer();
  const rawJson = extractCardJsonFromPngBytes(new Uint8Array(buffer));

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("PNG 中提取的角色卡 JSON 格式无效。");
  }

  if (!isRecord(parsed)) {
    throw new Error("角色卡内容格式无效。");
  }

  const data = isRecord(parsed.data) ? parsed.data : parsed;
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (name.length === 0) {
    throw new Error("角色卡缺少角色名称（name）。");
  }

  const description = typeof data.description === "string" ? data.description.trim() : "";
  const firstMes =
    typeof data.first_mes === "string"
      ? data.first_mes.trim()
      : typeof data.firstMes === "string"
        ? data.firstMes.trim()
        : "";
  const rawAlts = Array.isArray(data.alternate_greetings)
    ? data.alternate_greetings
    : Array.isArray(data.alternateGreetings)
      ? data.alternateGreetings
      : [];

  const greetings: string[] = [];
  if (firstMes.length > 0) {
    greetings.push(previewGreetingText(firstMes, name));
  }
  for (const alt of rawAlts) {
    if (typeof alt === "string" && alt.trim().length > 0) {
      greetings.push(previewGreetingText(alt, name));
    }
  }

  let embeddedLorebookCount = 0;
  if (isRecord(data.character_book) && data.character_book.entries !== undefined) {
    embeddedLorebookCount = countEnabledEntries(data.character_book.entries);
  }

  return {
    fileName: file.name,
    rawJson,
    name,
    descriptionLength: description.length,
    embeddedLorebookCount,
    greetings,
  };
}
