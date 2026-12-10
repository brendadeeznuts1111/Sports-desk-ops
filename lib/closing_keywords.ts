/**
 * @file lib/closing_keywords.ts
 * @description Detects accidental GitHub auto-closing keywords paired with issue/PR references
 * outside a standalone closing line.
 */

const CLOSING_KEYWORD =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[\s:]*(?:[\w.-]+\/[\w.-]+)?(?:#\d+|GH-\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/gi;

export interface ClosingKeywordHit {
  readonly line: number;
  readonly text: string;
}

export class ClosingKeywords {
  /**
   * GitHub closes an issue on any keyword+reference, including inside backticks or a sentence
   * that says it is *not* closing it. A deliberate close is one line holding only the keyword and
   * the reference; every other pairing is reported.
   */
  static accidental(message: string): ClosingKeywordHit[] {
    const hits: ClosingKeywordHit[] = [];
    const lines = message.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i] ?? "";
      if (raw.startsWith("#") && !/^#\d/.test(raw)) continue;
      const line = raw.trim();
      for (const m of line.matchAll(CLOSING_KEYWORD)) {
        const deliberate = m.index === 0 && m[0].length === line.length;
        if (!deliberate) hits.push({ line: i + 1, text: line.slice(0, 160) });
      }
    }
    return hits;
  }
}
