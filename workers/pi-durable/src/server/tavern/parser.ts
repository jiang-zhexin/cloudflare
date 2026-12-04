import { MAX_TAVERN_TOTAL_PROMPT_CHARACTERS } from "../../shared/tavern.ts";

export interface NormalizedLorebookEntry {
  readonly title: string;
  readonly content: string;
  readonly constant: boolean;
  readonly order: number;
}

export interface NormalizedLorebook {
  readonly name: string;
  readonly entries: readonly NormalizedLorebookEntry[];
}

export interface NormalizedTavernCard {
  readonly name: string;
  readonly description: string;
  readonly personality: string;
  readonly scenario: string;
  readonly firstMes: string;
  readonly alternateGreetings: readonly string[];
  readonly mesExample: string;
  readonly systemPrompt: string;
  readonly postHistoryInstructions: string;
  readonly embeddedLorebook?: NormalizedLorebook;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function readStringArray(obj: Record<string, unknown>, ...keys: readonly string[]): string[] {
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value)) {
      return value.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );
    }
  }
  return [];
}

function readOrder(obj: Record<string, unknown>): number {
  const candidates = [obj.order, obj.insertion_order, obj.priority];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 100;
}

function isEntryEnabled(obj: Record<string, unknown>): boolean {
  if (obj.disable === true) return false;
  if (obj.enabled === false) return false;
  return true;
}

function normalizeLorebookEntries(rawEntries: unknown): NormalizedLorebookEntry[] {
  const list: unknown[] = Array.isArray(rawEntries)
    ? rawEntries
    : isRecord(rawEntries)
      ? Object.values(rawEntries)
      : [];

  const seenContent = new Set<string>();
  const normalized: { readonly entry: NormalizedLorebookEntry; readonly index: number }[] = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!isRecord(raw)) continue;
    if (!isEntryEnabled(raw)) continue;
    const content = readString(raw, "content").trim();
    const fingerprint = content.replace(/\s+/g, " ");
    if (fingerprint.length === 0 || seenContent.has(fingerprint)) continue;
    seenContent.add(fingerprint);

    const title = readString(raw, "comment", "name").trim();
    const constant = raw.constant === true;
    const order = readOrder(raw);
    normalized.push({
      entry: { title, content, constant, order },
      index: i,
    });
  }

  normalized.sort((a, b) => {
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    if (a.entry.order !== b.entry.order) return a.entry.order - b.entry.order;
    return a.index - b.index;
  });

  return normalized.map((item) => item.entry);
}

export function parseCharacterCardJson(rawJson: string): NormalizedTavernCard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("角色卡 JSON 数据损坏，无法解析。");
  }

  if (!isRecord(parsed)) {
    throw new Error("角色卡格式无效。");
  }

  const data = isRecord(parsed.data) ? parsed.data : parsed;
  const name = readString(data, "name").trim();
  if (name.length === 0) {
    throw new Error("角色卡缺少角色名称（name）。");
  }

  const description = readString(data, "description").trim();
  const personality = readString(data, "personality").trim();
  const scenario = readString(data, "scenario").trim();
  const firstMes = readString(data, "first_mes", "firstMes").trim();
  const alternateGreetings = readStringArray(data, "alternate_greetings", "alternateGreetings").map(
    (item) => item.trim(),
  );
  const mesExample = readString(data, "mes_example", "mesExample").trim();
  const systemPrompt = readString(data, "system_prompt", "systemPrompt").trim();
  const postHistoryInstructions = readString(
    data,
    "post_history_instructions",
    "postHistoryInstructions",
  ).trim();

  let embeddedLorebook: NormalizedLorebook | undefined;
  if (isRecord(data.character_book) && data.character_book.entries !== undefined) {
    const entries = normalizeLorebookEntries(data.character_book.entries);
    if (entries.length > 0) {
      const bookName = readString(data.character_book, "name").trim() || `${name} Lorebook`;
      embeddedLorebook = { name: bookName, entries };
    }
  }

  return {
    name,
    description,
    personality,
    scenario,
    firstMes,
    alternateGreetings,
    mesExample,
    systemPrompt,
    postHistoryInstructions,
    ...(embeddedLorebook === undefined ? {} : { embeddedLorebook }),
  };
}

function isPrimarilyCjk(text: string): boolean {
  const cjkMatches = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g);
  if (!cjkMatches) return false;
  return cjkMatches.length >= 6 && cjkMatches.length * 4 >= text.length;
}

export function replaceCharMacro(text: string, charName: string): string {
  return text.replace(/\{\{\s*char\s*\}\}/gi, charName);
}

export function formatTavernGreeting(text: string, charName: string): string {
  const withChar = replaceCharMacro(text, charName);
  const userReplacement = isPrimarilyCjk(withChar) ? "你" : "you";
  return withChar.replace(/\{\{\s*user\s*\}\}/gi, userReplacement).trim();
}

export function listCardGreetings(card: NormalizedTavernCard): readonly string[] {
  const greetings: string[] = [];
  if (card.firstMes.length > 0) {
    greetings.push(card.firstMes);
  }
  for (const alt of card.alternateGreetings) {
    if (alt.length > 0) greetings.push(alt);
  }
  return greetings;
}

export function resolveCardGreeting(card: NormalizedTavernCard, greetingIndex = 0): string {
  const greetings = listCardGreetings(card);
  if (greetings.length === 0) return "";
  const clamped = Math.max(0, Math.min(greetingIndex, greetings.length - 1));
  const raw = greetings[clamped] ?? "";
  return raw.length > 0 ? formatTavernGreeting(raw, card.name) : "";
}

const MULTIPLAYER_TAVERN_PREAMBLE = [
  "You are participating in a collaborative, multi-player roleplay session.",
  "Stay fully in character and advance the scene naturally with vivid, grounded responses.",
  "User messages begin with a participant display name in brackets like [Alice]; treat it as the speaker or acting participant.",
  'Any reference to "{{user}}" in the character card or world lore refers to the participating player(s) interacting with the character.',
  "Do not write dialogue, decisions, or internal thoughts on behalf of the players.",
  "Always respond in the same language as the player's latest message (for example, Simplified Chinese when the player writes in Chinese), even if the character card, world lorebook, or opening greeting is written in English or another language.",
].join("\n");

const LANGUAGE_MATCH_FOOTER = [
  "<response_guidelines>",
  "Language rule: Always write ALL narration, actions, and dialogue in the exact language of the player's latest message (e.g., natural Simplified Chinese when the player writes in Chinese), overriding the language of the character card, world lorebook, and opening greeting.",
  "Adapt character names, proper nouns, and expressions naturally into that language while staying completely true to the character's voice and setting.",
  "</response_guidelines>",
].join("\n");

export function renderTavernSystemPrompt(card: NormalizedTavernCard): string {
  const charName = card.name;
  const macro = (text: string): string => replaceCharMacro(text, charName).trim();

  const sections: string[] = [];
  sections.push(MULTIPLAYER_TAVERN_PREAMBLE);

  if (card.systemPrompt.length > 0) {
    sections.push(
      `<character_system_prompt>\n${macro(card.systemPrompt)}\n</character_system_prompt>`,
    );
  }

  const cardBlocks: string[] = [`Name: ${charName}`];
  if (card.description.length > 0) {
    cardBlocks.push(`Description:\n${macro(card.description)}`);
  }
  if (card.personality.length > 0) {
    cardBlocks.push(`Personality:\n${macro(card.personality)}`);
  }
  if (card.scenario.length > 0) {
    cardBlocks.push(`Scenario:\n${macro(card.scenario)}`);
  }
  if (card.mesExample.length > 0) {
    cardBlocks.push(`Example Dialogue:\n${macro(card.mesExample)}`);
  }
  sections.push(`<character_card>\n${cardBlocks.join("\n\n")}\n</character_card>`);

  const loreEntries = card.embeddedLorebook?.entries ?? [];
  if (loreEntries.length > 0) {
    const renderedEntries = loreEntries.map((entry) => {
      const heading = entry.title.length > 0 ? `[${macro(entry.title)}]\n` : "";
      return `${heading}${macro(entry.content)}`;
    });
    sections.push(`<world_lorebook>\n${renderedEntries.join("\n\n---\n\n")}\n</world_lorebook>`);
  }

  if (card.postHistoryInstructions.length > 0) {
    sections.push(
      `<author_instructions>\n${macro(card.postHistoryInstructions)}\n</author_instructions>`,
    );
  }

  sections.push(LANGUAGE_MATCH_FOOTER);

  const fullPrompt = sections.join("\n\n");
  if (fullPrompt.length > MAX_TAVERN_TOTAL_PROMPT_CHARACTERS) {
    throw new Error(
      `角色卡总长度（${fullPrompt.length.toLocaleString()} 字符）超出上限（${MAX_TAVERN_TOTAL_PROMPT_CHARACTERS.toLocaleString()} 字符）。`,
    );
  }
  return fullPrompt;
}
