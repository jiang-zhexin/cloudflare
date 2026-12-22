import type { HighlighterCore, LanguageRegistration, ThemedTokenWithVariants } from "shiki/core";

import { updateWithBottomFollow } from "@/client/chat-layout.ts";

const LIGHT_THEME = "vitesse-light";
const DARK_THEME = "vitesse-dark";

const MAX_CACHE_ENTRIES = 200;

type LangLoader = () => Promise<{ default: LanguageRegistration[] }>;

const LANG_LOADERS: Readonly<Record<string, LangLoader>> = {
  astro: () => import("shiki/langs/astro.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  http: () => import("shiki/langs/http.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  makefile: () => import("shiki/langs/makefile.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  regex: () => import("shiki/langs/regex.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  typst: () => import("shiki/langs/typst.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
};

const LANG_ALIASES: Readonly<Record<string, string>> = {
  "c++": "cpp",
  "c#": "csharp",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  dockerfile: "docker",
  golang: "go",
  gql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "html",
  js: "javascript",
  json5: "jsonc",
  kt: "kotlin",
  kts: "kotlin",
  make: "makefile",
  md: "markdown",
  mjs: "javascript",
  mts: "typescript",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  rb: "ruby",
  regexp: "regex",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  svg: "xml",
  tex: "latex",
  ts: "typescript",
  typ: "typst",
  yml: "yaml",
  zsh: "bash",
};

const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;
const FONT_STYLE_STRIKETHROUGH = 8;

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();
const pendingLangLoads = new Map<string, Promise<boolean>>();
const tokenCache = new Map<string, readonly (readonly ThemedTokenWithVariants[])[]>();

export function normalizeLang(rawLang: string | undefined): string {
  if (!rawLang) return "";
  const firstToken = rawLang.trim().split(/[\s{]/, 1)[0] ?? "";
  const cleaned = firstToken.toLowerCase();
  if (!cleaned) return "";
  return LANG_ALIASES[cleaned] ?? cleaned;
}

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("shiki/themes/vitesse-light.mjs"),
    import("shiki/themes/vitesse-dark.mjs"),
  ]).then(([core, jsEngine, lightTheme, darkTheme]) =>
    core.createHighlighterCore({
      themes: [lightTheme.default, darkTheme.default],
      langs: [],
      engine: jsEngine.createJavaScriptRegexEngine({ forgiving: true }),
    }),
  );
  return highlighterPromise;
}

async function ensureLanguageLoaded(highlighter: HighlighterCore, lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  const loader = LANG_LOADERS[lang];
  if (!loader) return false;

  const existing = pendingLangLoads.get(lang);
  if (existing) return existing;

  const promise = loader()
    .then(async (mod) => {
      await highlighter.loadLanguage(mod.default);
      loadedLangs.add(lang);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      pendingLangLoads.delete(lang);
    });

  pendingLangLoads.set(lang, promise);
  return promise;
}

function cacheSet(key: string, lines: readonly (readonly ThemedTokenWithVariants[])[]): void {
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, lines);
}

function renderTokensToCode(
  codeEl: HTMLElement,
  lines: readonly (readonly ThemedTokenWithVariants[])[],
): void {
  const frag = document.createDocumentFragment();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (line) {
      for (const token of line) {
        const light = token.variants.light;
        const dark = token.variants.dark;
        const lightColor = light?.color;
        const darkColor = dark?.color;
        const fontStyle = (light?.fontStyle ?? dark?.fontStyle ?? 0) & ~1;

        if (!lightColor && !darkColor && fontStyle === 0) {
          frag.appendChild(document.createTextNode(token.content));
          continue;
        }

        const span = document.createElement("span");
        span.className = "md-tok";
        span.textContent = token.content;
        if (lightColor) span.style.setProperty("--shiki-light", lightColor);
        if (darkColor) span.style.setProperty("--shiki-dark", darkColor);
        if ((fontStyle & FONT_STYLE_BOLD) !== 0) span.style.fontWeight = "600";
        const decorations: string[] = [];
        if ((fontStyle & FONT_STYLE_UNDERLINE) !== 0) decorations.push("underline");
        if ((fontStyle & FONT_STYLE_STRIKETHROUGH) !== 0) decorations.push("line-through");
        if (decorations.length > 0) span.style.textDecoration = decorations.join(" ");
        frag.appendChild(span);
      }
    }

    if (lineIdx < lines.length - 1) {
      frag.appendChild(document.createTextNode("\n"));
    }
  }

  codeEl.replaceChildren(frag);
  codeEl.dataset.highlighted = "true";
}

/**
 * Asynchronously highlights `codeEl` using Shiki's JS engine and dual light/dark themes.
 * Uses token-to-DOM construction (zero innerHTML) and stale-check guards for streaming safety.
 */
export function highlightCodeElement(
  codeEl: HTMLElement,
  code: string,
  rawLang: string,
  scrollContainer?: HTMLElement,
): void {
  const lang = normalizeLang(rawLang);
  const sig = `${lang}\0${code}`;
  if (codeEl.dataset.highlightSig === sig && codeEl.dataset.highlighted === "true") {
    return;
  }

  codeEl.dataset.highlightSig = sig;
  codeEl.dataset.highlighted = "false";

  const cached = tokenCache.get(sig);
  if (cached) {
    updateWithBottomFollow(scrollContainer, () => renderTokensToCode(codeEl, cached));
    return;
  }

  // Keep plain code visible until Shiki finishes loading & tokenizing.
  if (codeEl.textContent !== code) {
    updateWithBottomFollow(scrollContainer, () => {
      codeEl.textContent = code;
    });
  }
  if (!lang || !LANG_LOADERS[lang] || code.length === 0) return;

  void getHighlighter()
    .then(async (highlighter) => {
      if (!codeEl.isConnected || codeEl.dataset.highlightSig !== sig) return;
      const ready = await ensureLanguageLoaded(highlighter, lang);
      if (!ready || !codeEl.isConnected || codeEl.dataset.highlightSig !== sig) return;

      const lines = highlighter.codeToTokensWithThemes(code, {
        lang,
        themes: { light: LIGHT_THEME, dark: DARK_THEME },
      });
      cacheSet(sig, lines);
      updateWithBottomFollow(scrollContainer, () => renderTokensToCode(codeEl, lines));
    })
    .catch(() => {
      // Gracefully keep plain text code on highlight error.
    });
}
