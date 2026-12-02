/**
 * @file src/dashboard/ansi.ts
 * @description Client-side ANSI parser & React renderer for Terminal Emulator.
 */

import React from "react";
import { rewriteBrokenDeskUrl } from "./links.ts";
import { tint } from "./style_primitives.ts";

export interface AnsiSegment {
  readonly text: string;
  readonly color?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strikethrough?: boolean | undefined;
  readonly linkUrl?: string | undefined;
}

const ANSI_COLOR_MAP: Record<number, string> = {
  30: "var(--sd-palette-slate-500)",
  31: "var(--sd-palette-red-400)",
  32: "var(--sd-state-ok)",
  33: "var(--sd-palette-amber-400)",
  34: "var(--sd-palette-blue-400)",
  35: "var(--sd-palette-purple-400)",
  36: "var(--sd-state-accent)",
  37: "var(--sd-palette-slate-50)",
  90: "var(--sd-text-muted)",
  91: "var(--sd-palette-red-500)",
  92: "var(--sd-palette-green-500)",
  93: "var(--sd-state-warn)",
  94: "var(--sd-palette-blue-500)",
  95: "var(--sd-palette-purple-500)",
  96: "var(--sd-palette-cyan-500)",
  97: "var(--sd-palette-white)",
};

const ANSI_BG_MAP: Record<number, string> = {
  40: "var(--sd-palette-slate-900)",
  41: tint("--sd-palette-red-500", 20),
  42: tint("--sd-palette-green-500", 20),
  43: tint("--sd-state-warn", 20),
  44: tint("--sd-palette-blue-500", 20),
  45: tint("--sd-palette-purple-500", 20),
  46: tint("--sd-palette-cyan-500", 20),
  47: "var(--sd-palette-slate-200)",
  100: "var(--sd-palette-slate-800)",
};

/**
 * Convert an xterm-256 palette index (0..255) emitted by `Bun.markdown.ansi`
 * (e.g. `38;5;215` / `48;5;236` for dark inline code or `38;5;124` / `48;5;254`
 * for `AnsiTheme.light: true`) into a CSS color string.
 */
export function ansi256ToCss(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 8) return ANSI_COLOR_MAP[30 + index];
  if (index < 16) return ANSI_COLOR_MAP[90 + (index - 8)];
  if (index < 232) {
    const cube = index - 16;
    const rIdx = Math.floor(cube / 36);
    const gIdx = Math.floor((cube % 36) / 6);
    const bIdx = cube % 6;
    const chan = (v: number): number => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${chan(rIdx)}, ${chan(gIdx)}, ${chan(bIdx)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/* eslint-disable no-control-regex */
export function parseAnsiTokens(raw: string): AnsiSegment[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "");
  const segments: AnsiSegment[] = [];
  // eslint-disable-next-line no-control-regex -- ANSI and OSC 8 sequences require control characters
  const tokenRegex =
    /\x1b]8;[^\x1b\x07;]*;([^\x1b\x07]*)(?:\x1b\\|\x07)|\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-ln-z]|\x1b\][^\x1b\x07]*(?:\x1b\\|\x07)/g;

  let lastIndex = 0;
  let currentColor: string | undefined;
  let currentBg: string | undefined;
  let currentBold = false;
  let currentDim = false;
  let currentItalic = false;
  let currentUnderline = false;
  let currentStrikethrough = false;
  let currentLinkUrl: string | undefined;

  const pushText = (text: string): void => {
    if (text.length === 0) return;
    segments.push({
      text,
      color: currentLinkUrl
        ? (currentColor ?? "var(--sd-state-accent)")
        : currentColor,
      bg: currentBg,
      bold: currentBold,
      dim: currentDim,
      ...(currentItalic ? { italic: true } : {}),
      underline: currentLinkUrl ? true : currentUnderline,
      ...(currentStrikethrough ? { strikethrough: true } : {}),
      ...(currentLinkUrl ? { linkUrl: currentLinkUrl } : {}),
    });
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushText(normalized.slice(lastIndex, match.index));
    }

    if (match[1] !== undefined) {
      currentLinkUrl = match[1].length > 0 ? match[1] : undefined;
    } else if (match[2] !== undefined) {
      const paramStr = match[2];
      const codes =
        paramStr === ""
          ? [0]
          : paramStr
              .split(";")
              .filter((c, idx, arr) => !(idx === arr.length - 1 && c === ""))
              .map((c) => (c === "" ? 0 : Number.parseInt(c, 10)));
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (code === 0) {
          currentColor = undefined;
          currentBg = undefined;
          currentBold = false;
          currentDim = false;
          currentItalic = false;
          currentUnderline = false;
          currentStrikethrough = false;
        } else if (code === 39) {
          currentColor = undefined;
        } else if (code === 49) {
          currentBg = undefined;
        } else if (code === 1) {
          currentBold = true;
        } else if (code === 2) {
          currentDim = true;
        } else if (code === 3) {
          currentItalic = true;
        } else if (code === 4) {
          currentUnderline = true;
        } else if (code === 9) {
          currentStrikethrough = true;
        } else if (code === 22) {
          currentBold = false;
          currentDim = false;
        } else if (code === 23) {
          currentItalic = false;
        } else if (code === 24) {
          currentUnderline = false;
        } else if (code === 29) {
          currentStrikethrough = false;
        } else if (
          code === 38 &&
          codes[i + 1] === 5 &&
          codes[i + 2] !== undefined
        ) {
          currentColor = ansi256ToCss(codes[i + 2]!);
          i += 2;
        } else if (
          code === 48 &&
          codes[i + 1] === 5 &&
          codes[i + 2] !== undefined
        ) {
          currentBg = ansi256ToCss(codes[i + 2]!);
          i += 2;
        } else if (
          code === 38 &&
          codes[i + 1] === 2 &&
          codes[i + 4] !== undefined
        ) {
          // ANSI 24-bit TrueColor foreground: 38;2;r;g;b
          const r = codes[i + 2]!;
          const g = codes[i + 3]!;
          const b = codes[i + 4]!;
          currentColor = `rgb(${r}, ${g}, ${b})`;
          i += 4;
        } else if (
          code === 48 &&
          codes[i + 1] === 2 &&
          codes[i + 4] !== undefined
        ) {
          // ANSI 24-bit TrueColor background: 48;2;r;g;b
          const r = codes[i + 2]!;
          const g = codes[i + 3]!;
          const b = codes[i + 4]!;
          currentBg = `rgb(${r}, ${g}, ${b})`;
          i += 4;
        } else if (code >= 30 && code <= 37) {
          currentColor = ANSI_COLOR_MAP[code];
        } else if (code >= 40 && code <= 47) {
          currentBg = ANSI_BG_MAP[code];
        } else if (code >= 90 && code <= 97) {
          currentColor = ANSI_COLOR_MAP[code];
        } else if (code >= 100 && code <= 107) {
          currentBg = ANSI_BG_MAP[code];
        }
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < normalized.length) {
    pushText(normalized.slice(lastIndex));
  }

  return segments;
}

export function renderAnsiReact(raw: string): React.ReactNode[] {
  const segments = parseAnsiTokens(raw);
  return segments.map((seg, i) => {
    const style: React.CSSProperties = {};
    if (seg.color) style.color = seg.color;
    if (seg.bg) {
      style.backgroundColor = seg.bg;
      style.borderRadius = "2px";
    }
    if (seg.bold) style.fontWeight = 700;
    if (seg.dim) style.opacity = 0.75;
    if (seg.italic) style.fontStyle = "italic";
    if (seg.underline && seg.strikethrough) {
      style.textDecoration = "underline line-through";
    } else if (seg.underline) {
      style.textDecoration = "underline";
    } else if (seg.strikethrough) {
      style.textDecoration = "line-through";
    }

    if (seg.linkUrl) {
      const safeHref = rewriteBrokenDeskUrl(seg.linkUrl);
      const isAllowedHref =
        safeHref.startsWith("https://") ||
        safeHref.startsWith("http://") ||
        safeHref.startsWith("/") ||
        safeHref.startsWith("#");
      if (isAllowedHref) {
        return (
          <a
            key={i}
            href={safeHref}
            target="_blank"
            rel="noreferrer"
            style={{ ...style, cursor: "pointer" }}
          >
            {seg.text}
          </a>
        );
      }
    }

    return (
      <span key={i} style={style}>
        {seg.text}
      </span>
    );
  });
}
