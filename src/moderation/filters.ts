import type { FilterAction, FilterRule, FilterType } from "@prisma/client";

export type FilterReason = "link" | "phone" | "word" | "regex";

export interface FilterResult {
  blocked: boolean;
  filtered: boolean;
  text: string;
  reasons: FilterReason[];
}

export interface CompiledRuleInput {
  type: FilterType;
  pattern: string;
  action: FilterAction;
  enabled: boolean;
}

interface CompiledRule {
  type: FilterType;
  action: FilterAction;
  regex: RegExp;
  replacement: string;
  reason: FilterReason;
}

const MAX_REGEX_PATTERN_LENGTH = 200;

// Basic ReDoS guard: reject nested quantifier groups like (a+)+, (a*)*, (a+)*, (.*a){20}
const UNSAFE_NESTED_QUANTIFIER = /\([^()]*[+*][^()]*\)[+*{]|\{\d{2,},?\d*\}/;

// Bengali digit map (০-৯ -> 0-9) for obfuscated BD phone detection
const BENGALI_DIGITS: Record<string, string> = {
  "০": "0",
  "১": "1",
  "২": "2",
  "৩": "3",
  "৪": "4",
  "৫": "5",
  "৬": "6",
  "৭": "7",
  "৮": "8",
  "৯": "9",
};

const ZERO_WIDTH_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * Strips invisible zero-width chars for scanning and maps Bengali digits (০-৯) -> ASCII (0-9).
 * Keeps an index map back to the original string so replacements never drift.
 */
function normalizeForPhoneScan(input: string): { normalized: string; origIndices: number[] } {
  let normalized = "";
  const origIndices: number[] = [];

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ZERO_WIDTH_CHARS.test(ch)) {
      ZERO_WIDTH_CHARS.lastIndex = 0;
      continue;
    }
    const mapped = BENGALI_DIGITS[ch] ?? ch;
    normalized += mapped;
    origIndices.push(i);
  }

  return { normalized, origIndices };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSafeRegex(pattern: string, flags: string): RegExp | null {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LENGTH) return null;
  if (UNSAFE_NESTED_QUANTIFIER.test(pattern)) return null;

  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

/**
 * Compiles a DB-backed `FilterRule` into a safe RegExp.
 * Returns `null` if disabled, invalid, or potentially unsafe (ReDoS).
 */
export function compileFilterRule(rule: CompiledRuleInput): CompiledRule | null {
  if (!rule.enabled) return null;

  const trimmed = rule.pattern.trim();
  if (!trimmed) return null;

  if (rule.type === "WORD") {
    const escaped = escapeRegExp(trimmed);
    // Unicode-aware boundaries work cleanly for both English/Banglish and Bengali script
    const isAsciiWord = /^[\w\s'-]+$/.test(trimmed);
    const regex = isAsciiWord
      ? compileSafeRegex(`\\b${escaped}\\b`, "gi")
      : compileSafeRegex(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu");
    if (!regex) return null;
    return {
      type: rule.type,
      action: rule.action,
      regex,
      replacement: "***",
      reason: "word",
    };
  }

  const regex = compileSafeRegex(trimmed, "gi");
  if (!regex) return null;

  const isLink = rule.type === "LINK";
  return {
    type: rule.type,
    action: rule.action,
    regex,
    replacement: isLink ? "[link removed]" : "***",
    reason: isLink ? "link" : "regex",
  };
}

// Built-in defense-in-depth URL / invite link detector
const BUILTIN_LINK_REGEX =
  /\b(?:https?:\/\/|www\.)\S+|\b(?:t\.me|wa\.me|bit\.ly|tinyurl\.com|discord\.gg|discord\.com\/invite)\/\S+|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|me|bd|xyz|info|biz|co|ly|gg|link|app|shop)(?:\/\S*)?\b/gi;

// Built-in BD phone number detector: 013-019 + 8 digits
// - Allows optional +88 / 88 prefix, spaces, dashes, dots, underscores, parens
// - Also catches concatenated numbers (e.g. "0171234567801712345678" or Bengali equivalent)
// - Also catches letter o/O used instead of leading 0
const BUILTIN_BD_PHONE_REGEX =
  /(?:\+?88[\s._-]*)?(?:\([0oO]1[3-9]\)|[0oO]1[3-9])[\s._-]*(?:\d[\s._-]*){8}/g;

/**
 * Masks Bangladesh phone numbers written in ASCII, Bengali numerals (০-৯),
 * glued back-to-back, or padded with zero-width characters / separators.
 */
function maskBdPhoneNumbers(text: string): { text: string; matched: boolean } {
  const { normalized, origIndices } = normalizeForPhoneScan(text);
  BUILTIN_BD_PHONE_REGEX.lastIndex = 0;

  let matched = false;
  let result = "";
  let lastOrigEnd = 0;
  let match: RegExpExecArray | null;

  while ((match = BUILTIN_BD_PHONE_REGEX.exec(normalized)) !== null) {
    matched = true;
    const normStart = match.index;
    const normEnd = normStart + match[0].length - 1;
    const origStart = origIndices[normStart] ?? 0;
    const origEnd = (origIndices[normEnd] ?? text.length - 1) + 1;

    result += text.slice(lastOrigEnd, origStart) + "[number removed]";
    lastOrigEnd = origEnd;
  }

  if (!matched) {
    return { text, matched: false };
  }

  result += text.slice(lastOrigEnd);
  return { text: result, matched: true };
}

export interface FilterRuleStore {
  filterRule: {
    findMany(args: { where: { enabled: true } }): Promise<
      Array<Pick<FilterRule, "type" | "pattern" | "action" | "enabled">>
    >;
  };
}

export class FilterEngine {
  private compiledRules: CompiledRule[] = [];
  private lastLoadedAt = 0;
  private readonly cacheTtlMs: number;
  private readonly nowFn: () => number;

  constructor(options?: { cacheTtlMs?: number; nowFn?: () => number }) {
    this.cacheTtlMs = options?.cacheTtlMs ?? 60_000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  setRules(rules: CompiledRuleInput[]): void {
    const compiled: CompiledRule[] = [];
    for (const rule of rules) {
      const entry = compileFilterRule(rule);
      if (entry) compiled.push(entry);
    }
    this.compiledRules = compiled;
    this.lastLoadedAt = this.nowFn();
  }

  invalidateCache(): void {
    this.lastLoadedAt = 0;
  }

  getRuleCount(): number {
    return this.compiledRules.length;
  }

  /**
   * Loads enabled filter rules from PostgreSQL with TTL caching.
   * Built-in link & BD phone filters remain active even if the DB is unavailable.
   */
  async loadFromDb(store: FilterRuleStore, force = false): Promise<void> {
    const now = this.nowFn();
    if (!force && this.lastLoadedAt > 0 && now - this.lastLoadedAt < this.cacheTtlMs) {
      return;
    }

    const rows = await store.filterRule.findMany({ where: { enabled: true } });
    this.setRules(rows);
  }

  evaluate(rawText: string): FilterResult {
    let text = rawText;
    let filtered = false;
    const reasons = new Set<FilterReason>();

    // 1. Evaluate DB-backed rules first (so BLOCK rules stop immediately before masking)
    for (const rule of this.compiledRules) {
      rule.regex.lastIndex = 0;
      if (!rule.regex.test(text)) continue;

      reasons.add(rule.reason);
      if (rule.action === "BLOCK") {
        return {
          blocked: true,
          filtered: true,
          text: "",
          reasons: Array.from(reasons),
        };
      }

      rule.regex.lastIndex = 0;
      text = text.replace(rule.regex, rule.replacement);
      filtered = true;
    }

    // 2. Built-in URL / invite link mask (defense in depth)
    BUILTIN_LINK_REGEX.lastIndex = 0;
    if (BUILTIN_LINK_REGEX.test(text)) {
      reasons.add("link");
      BUILTIN_LINK_REGEX.lastIndex = 0;
      text = text.replace(BUILTIN_LINK_REGEX, "[link removed]");
      filtered = true;
    }

    // 3. Built-in BD phone number mask (ASCII + Bengali numerals + obfuscated separators)
    const phoneCheck = maskBdPhoneNumbers(text);
    if (phoneCheck.matched) {
      reasons.add("phone");
      text = phoneCheck.text;
      filtered = true;
    }

    return {
      blocked: false,
      filtered,
      text,
      reasons: Array.from(reasons),
    };
  }
}
