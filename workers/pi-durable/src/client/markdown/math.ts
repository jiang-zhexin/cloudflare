import type { TokenizerExtension } from "marked";

export interface MathToken {
  type: "mathBlock" | "mathInline";
  raw: string;
  text: string;
  displayMode: boolean;
}

type KatexModule = (typeof import("katex"))["default"];

let katexLoaded: KatexModule | null = null;
let katexPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (katexLoaded) return Promise.resolve(katexLoaded);
  katexPromise ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(
    ([mod]) => {
      katexLoaded = mod.default;
      return mod.default;
    },
  );
  return katexPromise;
}

function applyKatex(
  katex: KatexModule,
  target: HTMLElement,
  latex: string,
  displayMode: boolean,
): void {
  katex.render(latex, target, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    trust: false,
    maxExpand: 1000,
    output: "htmlAndMathml",
  });
  target.dataset.mathRendered = "true";
}

/**
 * Renders a LaTeX math expression into `target`.
 * Lazily loads KaTeX + its stylesheet on first math encounter, then renders synchronously thereafter.
 */
export function renderMathInto(target: HTMLElement, latex: string, displayMode: boolean): void {
  const trimmed = latex.trim();
  const signature = `${displayMode ? "D" : "I"}\0${trimmed}`;
  if (target.dataset.mathSignature === signature && target.dataset.mathRendered === "true") {
    return;
  }

  target.dataset.mathSignature = signature;
  target.dataset.mathRendered = "false";

  if (!trimmed) {
    target.replaceChildren();
    return;
  }

  if (katexLoaded) {
    applyKatex(katexLoaded, target, trimmed, displayMode);
    return;
  }

  // Show plain source placeholder while KaTeX loads lazily.
  const fallback = document.createElement("code");
  fallback.className = "md-math-source";
  fallback.textContent = trimmed;
  target.replaceChildren(fallback);

  void loadKatex()
    .then((katex) => {
      if (!target.isConnected || target.dataset.mathSignature !== signature) return;
      applyKatex(katex, target, trimmed, displayMode);
    })
    .catch(() => {
      // Keep source fallback on network/load error.
    });
}

/**
 * Finds the next unescaped occurrence of `closing` starting at `fromIndex`.
 */
function findUnescaped(src: string, closing: string, fromIndex: number): number {
  let idx = fromIndex;
  while (idx < src.length) {
    const found = src.indexOf(closing, idx);
    if (found === -1) return -1;
    let backslashes = 0;
    for (let i = found - 1; i >= fromIndex && src[i] === "\\"; i -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return found;
    idx = found + 1;
  }
  return -1;
}

const blockMathExtension: TokenizerExtension = {
  name: "mathBlock",
  level: "block",
  start(src: string) {
    const dollar = src.indexOf("$$");
    const bracket = src.indexOf("\\[");
    if (dollar === -1) return bracket;
    if (bracket === -1) return dollar;
    return Math.min(dollar, bracket);
  },
  tokenizer(src: string) {
    // 1. $$ ... $$
    const dollarStart = /^[ \t]{0,3}\$\$[ \t]*(?:\n|$)/.exec(src);
    if (dollarStart) {
      const bodyStart = dollarStart[0].length;
      const closeMatch = /\n[ \t]{0,3}\$\$[ \t]*(?:\n|$)/.exec(src.slice(bodyStart));
      if (closeMatch) {
        const bodyEnd = bodyStart + closeMatch.index;
        const rawEnd = bodyEnd + closeMatch[0].length;
        const text = src.slice(bodyStart, bodyEnd).trim();
        return {
          type: "mathBlock",
          raw: src.slice(0, rawEnd),
          text,
          displayMode: true,
        } satisfies MathToken;
      }
    }

    // Single-line $$ ... $$ block on its own line
    const singleDollar = /^[ \t]{0,3}\$\$([^\n]+?)\$\$[ \t]*(?:\n|$)/.exec(src);
    if (singleDollar) {
      const text = (singleDollar[1] ?? "").trim();
      if (text.length > 0) {
        return {
          type: "mathBlock",
          raw: singleDollar[0],
          text,
          displayMode: true,
        } satisfies MathToken;
      }
    }

    // 2. \[ ... \]
    const bracketStart = /^[ \t]{0,3}\\\[[ \t]*\n?/.exec(src);
    if (bracketStart) {
      const bodyStart = bracketStart[0].length;
      const closeIndex = findUnescaped(src, "\\]", bodyStart);
      if (closeIndex !== -1) {
        let rawEnd = closeIndex + 2;
        const trailing = /^[ \t]*(?:\n|$)/.exec(src.slice(rawEnd));
        if (trailing) rawEnd += trailing[0].length;
        const text = src.slice(bodyStart, closeIndex).trim();
        if (text.length > 0) {
          return {
            type: "mathBlock",
            raw: src.slice(0, rawEnd),
            text,
            displayMode: true,
          } satisfies MathToken;
        }
      }
    }

    return undefined;
  },
};

const inlineMathExtension: TokenizerExtension = {
  name: "mathInline",
  level: "inline",
  start(src: string) {
    const dollar = src.indexOf("$");
    const paren = src.indexOf("\\(");
    if (dollar === -1) return paren;
    if (paren === -1) return dollar;
    return Math.min(dollar, paren);
  },
  tokenizer(src: string) {
    // 1. \( ... \)
    if (src.startsWith("\\(")) {
      const closeIndex = findUnescaped(src, "\\)", 2);
      if (closeIndex !== -1) {
        const text = src.slice(2, closeIndex).trim();
        if (text.length > 0 && !text.includes("\n\n")) {
          return {
            type: "mathInline",
            raw: src.slice(0, closeIndex + 2),
            text,
            displayMode: false,
          } satisfies MathToken;
        }
      }
    }

    // 2. $ ... $ (avoid currency false positives like "$10 and $20")
    if (src.startsWith("$") && !src.startsWith("$$")) {
      const nextChar = src[1];
      if (!nextChar || /\s/.test(nextChar)) return undefined;

      const closeIndex = findUnescaped(src, "$", 1);
      if (closeIndex === -1) return undefined;

      // Reject double $$ closing or multiline inline math
      if (src[closeIndex + 1] === "$") return undefined;
      const inner = src.slice(1, closeIndex);
      if (!inner || inner.includes("\n") || /\s$/.test(inner)) return undefined;

      // Reject currency pattern like "$5 and $10" where closing $ is followed by a digit
      const afterClose = src[closeIndex + 1];
      if (afterClose && /\d/.test(afterClose)) return undefined;

      return {
        type: "mathInline",
        raw: src.slice(0, closeIndex + 1),
        text: inner,
        displayMode: false,
      } satisfies MathToken;
    }

    return undefined;
  },
};

export const mathExtensions: TokenizerExtension[] = [blockMathExtension, inlineMathExtension];
