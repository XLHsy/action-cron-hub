/**
 * Zero-dependency linear-time Thompson NFA matcher for user-configured `extractRegex`.
 *
 * Operates on UTF-16 code units with ECMA-262 non-Unicode `/i` canonicalization so
 * supported syntax matches native `new RegExp(pattern, "i")` while guaranteeing
 * bounded O(states * inputLength) execution with strict compile-time and runtime
 * step budgets (including character-class comparisons).
 */

export const MAX_EXTRACT_REGEX_LENGTH = 256;
export const MAX_QUANTIFIER_REPEAT = 32;
export const MAX_NFA_STATES = 512;
export const MAX_GROUP_DEPTH = 16;
export const DEFAULT_REGEX_STEP_BUDGET = 600_000;

export interface RegexStepBudget {
  remaining: number;
}

export function createRegexStepBudget(maxSteps = DEFAULT_REGEX_STEP_BUDGET): RegexStepBudget {
  return { remaining: Number.isNaN(maxSteps) ? 0 : Math.max(0, Math.floor(maxSteps)) };
}

export type SafeRegexValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

export interface SafeRegexMatchResult {
  matched: boolean;
  budgetExceeded: boolean;
}

export interface SafeRegexFilterResult {
  matched: string[];
  budgetExceeded: boolean;
}

export interface SafeExtractRegex {
  readonly pattern: string;
  readonly stateCount: number;
  test(line: string, maxSteps?: number): SafeRegexMatchResult;
  filterLines(lines: readonly string[], maxSteps?: number): SafeRegexFilterResult;
}

export type SafeRegexCompileResult =
  | { ok: true; regex: SafeExtractRegex }
  | { ok: false; reason: string; budgetExceeded?: true };

const REGEX_STEP_BUDGET_ERROR = "extractRegex step budget exceeded";

class SafeRegexError extends Error {
  constructor(message: string, readonly budgetExceeded = false) {
    super(message);
    this.name = "SafeRegexError";
  }
}

type CharMatcher = (cu: number, budget: RegexStepBudget) => boolean;

type AssertKind = "start" | "end" | "word_boundary" | "non_word_boundary";

type AstNode =
  | { kind: "empty" }
  | { kind: "char"; matcher: CharMatcher }
  | { kind: "assert"; assertKind: AssertKind }
  | { kind: "seq"; items: AstNode[] }
  | { kind: "alt"; branches: AstNode[] }
  | { kind: "quant"; child: AstNode; min: number; max: number | null };

interface NfaState {
  kind: "split" | "char" | "assert" | "match";
  out1: number;
  out2: number;
  matcher?: CharMatcher;
  assertKind?: AssertKind;
}

interface CanonData {
  /** Maps every UTF-16 code unit (0..0xFFFF) to its ECMA-262 non-`u` `/i` canonical value. */
  table: Uint16Array;
  /** Sorted non-ASCII code units (>= 128) where `table[c] !== c`. */
  foldSrc: Uint16Array;
  /** Canonical target `table[foldSrc[i]]` for each entry in `foldSrc`. */
  foldDst: Uint16Array;
}

let cachedCanonData: CanonData | null = null;

/**
 * Lazily computes the exact ECMA-262 non-Unicode `/i` `Canonicalize` mapping over
 * all 65,536 UTF-16 code units once per isolate. Skips unchanged 256-code-unit pages
 * in a single `toUpperCase()` call so initialization stays fast (~1–2 ms once).
 */
function getCanonData(): CanonData {
  if (cachedCanonData) return cachedCanonData;

  const table = new Uint16Array(65_536);
  for (let i = 0; i < 65_536; i++) {
    table[i] = i;
  }
  for (let c = 97; c <= 122; c++) {
    table[c] = c - 32;
  }

  const foldSrcList: number[] = [];
  const foldDstList: number[] = [];

  const scanBlock = (start: number, len: number): void => {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i++) {
      codes[i] = start + i;
    }
    const raw = String.fromCharCode(...codes);
    const upper = raw.toUpperCase();
    if (upper === raw) return;

    if (upper.length === len) {
      for (let i = 0; i < len; i++) {
        const c = start + i;
        const u = upper.charCodeAt(i);
        if (u !== c && u >= 128) {
          table[c] = u;
          foldSrcList.push(c);
          foldDstList.push(u);
        }
      }
      return;
    }

    for (let i = 0; i < len; i++) {
      const c = start + i;
      const uStr = String.fromCharCode(c).toUpperCase();
      if (uStr.length === 1) {
        const u = uStr.charCodeAt(0);
        if (u !== c && u >= 128) {
          table[c] = u;
          foldSrcList.push(c);
          foldDstList.push(u);
        }
      }
    }
  };

  scanBlock(128, 128);
  for (let base = 256; base < 65_536; base += 256) {
    scanBlock(base, 256);
  }

  cachedCanonData = {
    table,
    foldSrc: Uint16Array.from(foldSrcList),
    foldDst: Uint16Array.from(foldDstList),
  };
  return cachedCanonData;
}

function consumeStep(budget: RegexStepBudget): boolean {
  if (budget.remaining <= 0) {
    budget.remaining = -1;
    return false;
  }
  budget.remaining -= 1;
  return true;
}

function isDigit(cu: number): boolean {
  return cu >= 48 && cu <= 57;
}

function isWordChar(cu: number): boolean {
  return (
    (cu >= 48 && cu <= 57) ||
    (cu >= 65 && cu <= 90) ||
    (cu >= 97 && cu <= 122) ||
    cu === 95
  );
}

function isSpaceChar(cu: number): boolean {
  if (cu === 0x20 || (cu >= 0x09 && cu <= 0x0d)) return true;
  if (cu < 128) return false;
  return (
    cu === 0x00a0 ||
    cu === 0x1680 ||
    (cu >= 0x2000 && cu <= 0x200a) ||
    cu === 0x2028 ||
    cu === 0x2029 ||
    cu === 0x202f ||
    cu === 0x205f ||
    cu === 0x3000 ||
    cu === 0xfeff
  );
}

const NON_ASCII_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00a0, 0x00a0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];

const NON_ASCII_NON_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0080, 0x009f],
  [0x00a1, 0x167f],
  [0x1681, 0x1fff],
  [0x200b, 0x2027],
  [0x202a, 0x202e],
  [0x2030, 0x205e],
  [0x2060, 0x2fff],
  [0x3001, 0xfefe],
  [0xff00, 0xffff],
];

function isLineTerminator(cu: number): boolean {
  return cu === 0x0a || cu === 0x0d || cu === 0x2028 || cu === 0x2029;
}

function isHexDigit(cu: number): boolean {
  return (
    (cu >= 48 && cu <= 57) ||
    (cu >= 65 && cu <= 70) ||
    (cu >= 97 && cu <= 102)
  );
}

function isAsciiLetter(cu: number): boolean {
  return (cu >= 65 && cu <= 90) || (cu >= 97 && cu <= 122);
}

function makeLiteralMatcher(literalCu: number): CharMatcher {
  if (literalCu < 128) {
    const lower = literalCu >= 65 && literalCu <= 90 ? literalCu + 32 : literalCu;
    if (lower >= 97 && lower <= 122) {
      const upper = lower - 32;
      return (cu, budget) => {
        if (!consumeStep(budget)) return false;
        return cu === lower || cu === upper;
      };
    }
    return (cu, budget) => {
      if (!consumeStep(budget)) return false;
      return cu === literalCu;
    };
  }

  const { table } = getCanonData();
  const target = table[literalCu]!;
  return (cu, budget) => {
    if (!consumeStep(budget)) return false;
    return cu >= 128 && table[cu] === target;
  };
}

function makeDotMatcher(): CharMatcher {
  return (cu, budget) => {
    if (!consumeStep(budget)) return false;
    return !isLineTerminator(cu);
  };
}

type ShorthandKind = "d" | "D" | "w" | "W" | "s" | "S";

function matchShorthand(kind: ShorthandKind, cu: number): boolean {
  switch (kind) {
    case "d":
      return isDigit(cu);
    case "D":
      return !isDigit(cu);
    case "w":
      return isWordChar(cu);
    case "W":
      return !isWordChar(cu);
    case "s":
      return isSpaceChar(cu);
    case "S":
      return !isSpaceChar(cu);
  }
}

function makeShorthandMatcher(kind: ShorthandKind): CharMatcher {
  return (cu, budget) => {
    if (!consumeStep(budget)) return false;
    return matchShorthand(kind, cu);
  };
}

function setAsciiMask(mask: Uint32Array, cu: number): void {
  const idx = cu >>> 5;
  mask[idx] = (mask[idx] ?? 0) | (1 << (cu & 31));
}

function mergeRanges(raw: Array<[number, number]>): Array<[number, number]> {
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1] + 1) {
      if (cur[1] > last[1]) {
        last[1] = cur[1];
      }
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

function lowerBound(arr: Uint16Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function buildCharClassMatcher(
  negated: boolean,
  literals: number[],
  ranges: Array<[number, number]>,
  shorthands: ShorthandKind[],
): CharMatcher {
  const asciiMask = new Uint32Array(4);
  const rawNonAscii: Array<[number, number]> = [];

  for (const lit of literals) {
    if (lit < 128) {
      const lower = lit >= 65 && lit <= 90 ? lit + 32 : lit;
      setAsciiMask(asciiMask, lower);
      if (lower >= 97 && lower <= 122) {
        setAsciiMask(asciiMask, lower - 32);
      }
    } else {
      rawNonAscii.push([lit, lit]);
    }
  }

  for (const [lo, hi] of ranges) {
    if (lo < 128) {
      const asciiHi = Math.min(hi, 127);
      for (let c = lo; c <= asciiHi; c++) {
        setAsciiMask(asciiMask, c);
        if (c >= 65 && c <= 90) setAsciiMask(asciiMask, c + 32);
        else if (c >= 97 && c <= 122) setAsciiMask(asciiMask, c - 32);
      }
    }
    if (hi >= 128) {
      rawNonAscii.push([Math.max(lo, 128), hi]);
    }
  }

  for (const sh of shorthands) {
    for (let c = 0; c < 128; c++) {
      if (matchShorthand(sh, c)) {
        setAsciiMask(asciiMask, c);
      }
    }
    if (sh === "D" || sh === "W") {
      rawNonAscii.push([0x0080, 0xffff]);
    } else if (sh === "s") {
      for (const [lo, hi] of NON_ASCII_SPACE_RANGES) {
        rawNonAscii.push([lo, hi]);
      }
    } else if (sh === "S") {
      for (const [lo, hi] of NON_ASCII_NON_SPACE_RANGES) {
        rawNonAscii.push([lo, hi]);
      }
    }
  }

  if (rawNonAscii.length === 0) {
    return (cu, budget) => {
      if (!consumeStep(budget)) return false;
      const hit = cu < 128 && (((asciiMask[cu >>> 5] ?? 0) >>> (cu & 31)) & 1) !== 0;
      return negated ? !hit : hit;
    };
  }

  // Merge raw non-ASCII ranges first, then expand exact ECMA-262 canonical targets
  const mergedRaw = mergeRanges(rawNonAscii);
  const { table, foldSrc, foldDst } = getCanonData();
  const canonicalRanges: Array<[number, number]> = [];

  for (const [lo, hi] of mergedRaw) {
    if (lo === hi) {
      const canon = table[lo]!;
      canonicalRanges.push([canon, canon]);
      continue;
    }
    canonicalRanges.push([lo, hi]);
    let idx = lowerBound(foldSrc, lo);
    while (idx < foldSrc.length && foldSrc[idx]! <= hi) {
      const target = foldDst[idx]!;
      if (target < lo || target > hi) {
        canonicalRanges.push([target, target]);
      }
      idx += 1;
    }
  }

  const finalRanges = mergeRanges(canonicalRanges);
  const rangeCount = finalRanges.length;

  if (rangeCount === 1) {
    const rLo = finalRanges[0]![0];
    const rHi = finalRanges[0]![1];
    return (cu, budget) => {
      if (!consumeStep(budget)) return false;
      let hit: boolean;
      if (cu < 128) {
        hit = (((asciiMask[cu >>> 5] ?? 0) >>> (cu & 31)) & 1) !== 0;
      } else {
        const canon = table[cu]!;
        hit = canon >= rLo && canon <= rHi;
      }
      return negated ? !hit : hit;
    };
  }

  const rangeStarts = new Uint16Array(rangeCount);
  const rangeEnds = new Uint16Array(rangeCount);
  for (let i = 0; i < rangeCount; i++) {
    rangeStarts[i] = finalRanges[i]![0];
    rangeEnds[i] = finalRanges[i]![1];
  }

  return (cu, budget) => {
    let rem = budget.remaining;
    if (rem <= 0) {
      budget.remaining = -1;
      return false;
    }
    rem -= 1;

    let hit = false;
    if (cu < 128) {
      hit = (((asciiMask[cu >>> 5] ?? 0) >>> (cu & 31)) & 1) !== 0;
    } else {
      const canon = table[cu]!;
      let lo = 0;
      let hi = rangeCount - 1;
      while (lo <= hi) {
        if (rem <= 0) {
          budget.remaining = -1;
          return false;
        }
        rem -= 1;
        const mid = (lo + hi) >>> 1;
        const start = rangeStarts[mid]!;
        if (canon < start) {
          hi = mid - 1;
        } else if (canon > rangeEnds[mid]!) {
          lo = mid + 1;
        } else {
          hit = true;
          break;
        }
      }
    }
    budget.remaining = rem;
    return negated ? !hit : hit;
  };
}

class RegexParser {
  private readonly pattern: string;
  private pos = 0;
  private groupDepth = 0;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  parse(): AstNode {
    const ast = this.parseExpression();
    if (this.pos < this.pattern.length) {
      throw new SafeRegexError("Unmatched closing parenthesis ')'");
    }
    return ast;
  }

  private peek(offset = 0): number | undefined {
    const idx = this.pos + offset;
    return idx < this.pattern.length ? this.pattern.charCodeAt(idx) : undefined;
  }

  private parseExpression(): AstNode {
    const branches: AstNode[] = [this.parseBranch()];
    while (this.peek() === 0x7c /* '|' */) {
      this.pos += 1;
      branches.push(this.parseBranch());
    }
    return branches.length === 1 ? branches[0]! : { kind: "alt", branches };
  }

  private parseBranch(): AstNode {
    const items: AstNode[] = [];
    while (this.pos < this.pattern.length) {
      const cu = this.peek()!;
      if (cu === 0x7c /* '|' */ || cu === 0x29 /* ')' */) {
        break;
      }
      items.push(this.parsePiece());
    }
    if (items.length === 0) return { kind: "empty" };
    return items.length === 1 ? items[0]! : { kind: "seq", items };
  }

  private parsePiece(): AstNode {
    const atom = this.parseAtom();
    const quant = this.tryParseQuantifier();
    if (!quant) {
      return atom;
    }
    if (atom.kind === "assert" || atom.kind === "empty") {
      throw new SafeRegexError("Quantifier cannot be applied to an anchor or empty assertion");
    }
    // Reject chained quantifiers such as `a++`, `a**`, `a?*`, `a{1,2}+`, `a*??`
    if (this.isQuantifierStart()) {
      throw new SafeRegexError("Chained quantifiers are not supported");
    }
    return { kind: "quant", child: atom, min: quant.min, max: quant.max };
  }

  private isQuantifierStart(): boolean {
    const cu = this.peek();
    if (cu === 0x2a /* '*' */ || cu === 0x2b /* '+' */ || cu === 0x3f /* '?' */) {
      return true;
    }
    if (cu === 0x7b /* '{' */) {
      return this.peekBraceQuantifier() !== null;
    }
    return false;
  }

  private peekBraceQuantifier(): { endPos: number; minStr: string; hasComma: boolean; maxStr: string } | null {
    if (this.peek() !== 0x7b /* '{' */) return null;
    let i = this.pos + 1;
    const minStart = i;
    while (i < this.pattern.length && isDigit(this.pattern.charCodeAt(i))) {
      i += 1;
    }
    if (i === minStart) return null;
    const minStr = this.pattern.slice(minStart, i);

    let hasComma = false;
    let maxStr = "";
    if (i < this.pattern.length && this.pattern.charCodeAt(i) === 0x2c /* ',' */) {
      hasComma = true;
      i += 1;
      const maxStart = i;
      while (i < this.pattern.length && isDigit(this.pattern.charCodeAt(i))) {
        i += 1;
      }
      if (i > maxStart) {
        maxStr = this.pattern.slice(maxStart, i);
      }
    }

    if (i >= this.pattern.length || this.pattern.charCodeAt(i) !== 0x7d /* '}' */) {
      return null;
    }
    return { endPos: i + 1, minStr, hasComma, maxStr };
  }

  private tryParseQuantifier(): { min: number; max: number | null } | null {
    const cu = this.peek();
    if (cu === undefined) return null;

    let min: number;
    let max: number | null;

    if (cu === 0x2a /* '*' */) {
      this.pos += 1;
      min = 0;
      max = null;
    } else if (cu === 0x2b /* '+' */) {
      this.pos += 1;
      min = 1;
      max = null;
    } else if (cu === 0x3f /* '?' */) {
      this.pos += 1;
      min = 0;
      max = 1;
    } else if (cu === 0x7b /* '{' */) {
      const brace = this.peekBraceQuantifier();
      if (!brace) return null;
      this.pos = brace.endPos;
      min = Number(brace.minStr);
      if (!Number.isSafeInteger(min) || min > MAX_QUANTIFIER_REPEAT) {
        throw new SafeRegexError(
          `Quantifier repetition exceeds maximum limit (${MAX_QUANTIFIER_REPEAT})`,
        );
      }
      if (!brace.hasComma) {
        max = min;
      } else if (brace.maxStr === "") {
        max = null;
      } else {
        max = Number(brace.maxStr);
        if (!Number.isSafeInteger(max) || max > MAX_QUANTIFIER_REPEAT) {
          throw new SafeRegexError(
            `Quantifier repetition exceeds maximum limit (${MAX_QUANTIFIER_REPEAT})`,
          );
        }
        if (max < min) {
          throw new SafeRegexError("Quantifier range out of order");
        }
      }
    } else {
      return null;
    }

    // Consume single optional lazy suffix `?` (does not alter boolean match existence)
    if (this.peek() === 0x3f /* '?' */) {
      this.pos += 1;
    }

    return { min, max };
  }

  private parseAtom(): AstNode {
    const cu = this.peek();
    if (cu === undefined) {
      throw new SafeRegexError("Unexpected end of pattern");
    }

    if (cu === 0x5e /* '^' */) {
      this.pos += 1;
      return { kind: "assert", assertKind: "start" };
    }
    if (cu === 0x24 /* '$' */) {
      this.pos += 1;
      return { kind: "assert", assertKind: "end" };
    }
    if (cu === 0x2e /* '.' */) {
      this.pos += 1;
      return { kind: "char", matcher: makeDotMatcher() };
    }
    if (cu === 0x2a /* '*' */ || cu === 0x2b /* '+' */ || cu === 0x3f /* '?' */) {
      throw new SafeRegexError("Nothing to repeat");
    }
    if (cu === 0x7b /* '{' */ && this.peekBraceQuantifier() !== null) {
      throw new SafeRegexError("Nothing to repeat");
    }
    if (cu === 0x5c /* '\\' */) {
      return this.parseEscapeAtom();
    }
    if (cu === 0x5b /* '[' */) {
      return this.parseCharClass();
    }
    if (cu === 0x28 /* '(' */) {
      return this.parseGroup();
    }

    this.pos += 1;
    return { kind: "char", matcher: makeLiteralMatcher(cu) };
  }

  private parseGroup(): AstNode {
    this.pos += 1; // consume '('
    this.groupDepth += 1;
    if (this.groupDepth > MAX_GROUP_DEPTH) {
      throw new SafeRegexError(`Group nesting exceeds maximum depth (${MAX_GROUP_DEPTH})`);
    }

    if (this.peek() === 0x3f /* '?' */) {
      if (this.peek(1) === 0x3a /* ':' */) {
        this.pos += 2;
      } else {
        throw new SafeRegexError("Lookaround and extended group syntax (?...) are not supported");
      }
    }

    const inner = this.parseExpression();
    if (this.peek() !== 0x29 /* ')' */) {
      throw new SafeRegexError("Unclosed group '('");
    }
    this.pos += 1;
    this.groupDepth -= 1;
    return inner;
  }

  private parseHexEscape(digits: number): number {
    if (this.pos + digits > this.pattern.length) {
      throw new SafeRegexError("Incomplete hexadecimal escape sequence");
    }
    let value = 0;
    for (let i = 0; i < digits; i++) {
      const ch = this.pattern.charCodeAt(this.pos + i);
      if (!isHexDigit(ch)) {
        throw new SafeRegexError("Invalid hexadecimal escape sequence");
      }
      const nibble =
        ch >= 48 && ch <= 57 ? ch - 48 : ch >= 65 && ch <= 70 ? ch - 55 : ch - 87;
      value = (value << 4) | nibble;
    }
    this.pos += digits;
    return value;
  }

  private parseEscapeAtom(): AstNode {
    this.pos += 1; // consume '\'
    const cu = this.peek();
    if (cu === undefined) {
      throw new SafeRegexError("Trailing backslash at end of pattern");
    }
    this.pos += 1;

    switch (cu) {
      case 0x64 /* 'd' */:
        return { kind: "char", matcher: makeShorthandMatcher("d") };
      case 0x44 /* 'D' */:
        return { kind: "char", matcher: makeShorthandMatcher("D") };
      case 0x77 /* 'w' */:
        return { kind: "char", matcher: makeShorthandMatcher("w") };
      case 0x57 /* 'W' */:
        return { kind: "char", matcher: makeShorthandMatcher("W") };
      case 0x73 /* 's' */:
        return { kind: "char", matcher: makeShorthandMatcher("s") };
      case 0x53 /* 'S' */:
        return { kind: "char", matcher: makeShorthandMatcher("S") };
      case 0x62 /* 'b' */:
        return { kind: "assert", assertKind: "word_boundary" };
      case 0x42 /* 'B' */:
        return { kind: "assert", assertKind: "non_word_boundary" };
      case 0x6e /* 'n' */:
        return { kind: "char", matcher: makeLiteralMatcher(0x0a) };
      case 0x72 /* 'r' */:
        return { kind: "char", matcher: makeLiteralMatcher(0x0d) };
      case 0x74 /* 't' */:
        return { kind: "char", matcher: makeLiteralMatcher(0x09) };
      case 0x66 /* 'f' */:
        return { kind: "char", matcher: makeLiteralMatcher(0x0c) };
      case 0x76 /* 'v' */:
        return { kind: "char", matcher: makeLiteralMatcher(0x0b) };
      case 0x30 /* '0' */: {
        const next = this.peek();
        if (next !== undefined && isDigit(next)) {
          throw new SafeRegexError("Octal escapes are not supported");
        }
        return { kind: "char", matcher: makeLiteralMatcher(0x00) };
      }
      case 0x78 /* 'x' */:
        return { kind: "char", matcher: makeLiteralMatcher(this.parseHexEscape(2)) };
      case 0x75 /* 'u' */:
        return { kind: "char", matcher: makeLiteralMatcher(this.parseHexEscape(4)) };
      default: {
        if (cu >= 0x31 && cu <= 0x39) {
          throw new SafeRegexError("Backreferences (\\1-\\9) are not supported");
        }
        if (isAsciiLetter(cu)) {
          throw new SafeRegexError(`Unsupported escape sequence \\${String.fromCharCode(cu)}`);
        }
        return { kind: "char", matcher: makeLiteralMatcher(cu) };
      }
    }
  }

  private parseCharClassItem():
    | { kind: "char"; cu: number }
    | { kind: "shorthand"; shorthand: ShorthandKind } {
    const cu = this.peek();
    if (cu === undefined) {
      throw new SafeRegexError("Unclosed character class '['");
    }
    this.pos += 1;

    if (cu !== 0x5c /* '\\' */) {
      return { kind: "char", cu };
    }

    const esc = this.peek();
    if (esc === undefined) {
      throw new SafeRegexError("Unclosed character class '['");
    }
    this.pos += 1;

    switch (esc) {
      case 0x64 /* 'd' */:
        return { kind: "shorthand", shorthand: "d" };
      case 0x44 /* 'D' */:
        return { kind: "shorthand", shorthand: "D" };
      case 0x77 /* 'w' */:
        return { kind: "shorthand", shorthand: "w" };
      case 0x57 /* 'W' */:
        return { kind: "shorthand", shorthand: "W" };
      case 0x73 /* 's' */:
        return { kind: "shorthand", shorthand: "s" };
      case 0x53 /* 'S' */:
        return { kind: "shorthand", shorthand: "S" };
      case 0x62 /* 'b' */:
        return { kind: "char", cu: 0x08 };
      case 0x6e /* 'n' */:
        return { kind: "char", cu: 0x0a };
      case 0x72 /* 'r' */:
        return { kind: "char", cu: 0x0d };
      case 0x74 /* 't' */:
        return { kind: "char", cu: 0x09 };
      case 0x66 /* 'f' */:
        return { kind: "char", cu: 0x0c };
      case 0x76 /* 'v' */:
        return { kind: "char", cu: 0x0b };
      case 0x30 /* '0' */: {
        const next = this.peek();
        if (next !== undefined && isDigit(next)) {
          throw new SafeRegexError("Octal escapes are not supported");
        }
        return { kind: "char", cu: 0x00 };
      }
      case 0x78 /* 'x' */:
        return { kind: "char", cu: this.parseHexEscape(2) };
      case 0x75 /* 'u' */:
        return { kind: "char", cu: this.parseHexEscape(4) };
      default: {
        if (esc >= 0x31 && esc <= 0x39) {
          throw new SafeRegexError("Backreferences (\\1-\\9) are not supported");
        }
        if (isAsciiLetter(esc)) {
          throw new SafeRegexError(
            `Unsupported escape sequence \\${String.fromCharCode(esc)} in character class`,
          );
        }
        return { kind: "char", cu: esc };
      }
    }
  }

  private parseCharClass(): AstNode {
    this.pos += 1; // consume '['
    let negated = false;
    if (this.peek() === 0x5e /* '^' */) {
      negated = true;
      this.pos += 1;
    }

    const literals: number[] = [];
    const ranges: Array<[number, number]> = [];
    const shorthands: ShorthandKind[] = [];

    while (this.pos < this.pattern.length && this.peek() !== 0x5d /* ']' */) {
      const first = this.parseCharClassItem();
      if (this.peek() === 0x2d /* '-' */ && this.peek(1) !== 0x5d /* ']' */ && this.peek(1) !== undefined) {
        this.pos += 1; // consume '-'
        const second = this.parseCharClassItem();
        if (first.kind !== "char" || second.kind !== "char") {
          throw new SafeRegexError("Invalid range endpoint in character class");
        }
        if (first.cu > second.cu) {
          throw new SafeRegexError("Range out of order in character class");
        }
        ranges.push([first.cu, second.cu]);
      } else if (first.kind === "char") {
        literals.push(first.cu);
      } else {
        shorthands.push(first.shorthand);
      }
    }

    if (this.peek() !== 0x5d /* ']' */) {
      throw new SafeRegexError("Unclosed character class '['");
    }
    this.pos += 1; // consume ']'

    return {
      kind: "char",
      matcher: buildCharClassMatcher(negated, literals, ranges, shorthands),
    };
  }
}

type OutPatch = { state: number; slot: 1 | 2 };

interface NfaFragment {
  start: number;
  outs: OutPatch[];
}

class NfaCompiler {
  readonly states: NfaState[] = [];

  constructor(private readonly budget?: RegexStepBudget) {}

  private addState(state: NfaState): number {
    if (this.states.length >= MAX_NFA_STATES) {
      throw new SafeRegexError(`Pattern exceeds maximum NFA state limit (${MAX_NFA_STATES})`);
    }
    if (this.budget && !consumeStep(this.budget)) {
      throw new SafeRegexError(REGEX_STEP_BUDGET_ERROR, true);
    }
    const id = this.states.length;
    this.states.push(state);
    return id;
  }

  private patch(outs: OutPatch[], target: number): void {
    for (const p of outs) {
      const st = this.states[p.state]!;
      if (p.slot === 1) st.out1 = target;
      else st.out2 = target;
    }
  }

  compile(node: AstNode): { start: number; states: NfaState[] } {
    const frag = this.compileNode(node);
    const matchId = this.addState({ kind: "match", out1: -1, out2: -1 });
    this.patch(frag.outs, matchId);
    return { start: frag.start, states: this.states };
  }

  private compileNode(node: AstNode): NfaFragment {
    switch (node.kind) {
      case "empty": {
        const s = this.addState({ kind: "split", out1: -1, out2: -1 });
        return { start: s, outs: [{ state: s, slot: 1 }] };
      }
      case "char": {
        const s = this.addState({ kind: "char", out1: -1, out2: -1, matcher: node.matcher });
        return { start: s, outs: [{ state: s, slot: 1 }] };
      }
      case "assert": {
        const s = this.addState({
          kind: "assert",
          out1: -1,
          out2: -1,
          assertKind: node.assertKind,
        });
        return { start: s, outs: [{ state: s, slot: 1 }] };
      }
      case "seq": {
        let combined = this.compileNode(node.items[0]!);
        for (let i = 1; i < node.items.length; i++) {
          const next = this.compileNode(node.items[i]!);
          this.patch(combined.outs, next.start);
          combined = { start: combined.start, outs: next.outs };
        }
        return combined;
      }
      case "alt": {
        let current = this.compileNode(node.branches[0]!);
        for (let i = 1; i < node.branches.length; i++) {
          const rhs = this.compileNode(node.branches[i]!);
          const s = this.addState({ kind: "split", out1: current.start, out2: rhs.start });
          current = { start: s, outs: [...current.outs, ...rhs.outs] };
        }
        return current;
      }
      case "quant":
        return this.compileQuant(node.child, node.min, node.max);
    }
  }

  private compileQuant(child: AstNode, min: number, max: number | null): NfaFragment {
    if (max === 0) {
      const s = this.addState({ kind: "split", out1: -1, out2: -1 });
      return { start: s, outs: [{ state: s, slot: 1 }] };
    }

    const parts: NfaFragment[] = [];

    if (max === null) {
      if (min === 0) {
        const c = this.compileNode(child);
        const s = this.addState({ kind: "split", out1: c.start, out2: -1 });
        this.patch(c.outs, s);
        return { start: s, outs: [{ state: s, slot: 2 }] };
      }
      // min >= 1: emit (min - 1) required copies followed by 1 `+` copy
      for (let i = 0; i < min - 1; i++) {
        parts.push(this.compileNode(child));
      }
      const last = this.compileNode(child);
      const loopSplit = this.addState({ kind: "split", out1: last.start, out2: -1 });
      this.patch(last.outs, loopSplit);
      parts.push({ start: last.start, outs: [{ state: loopSplit, slot: 2 }] });
    } else {
      for (let i = 0; i < min; i++) {
        parts.push(this.compileNode(child));
      }
      for (let i = min; i < max; i++) {
        const opt = this.compileNode(child);
        const skip = this.addState({ kind: "split", out1: opt.start, out2: -1 });
        parts.push({ start: skip, outs: [...opt.outs, { state: skip, slot: 2 }] });
      }
    }

    let combined = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      const next = parts[i]!;
      this.patch(combined.outs, next.start);
      combined = { start: combined.start, outs: next.outs };
    }
    return combined;
  }
}

function isAstStartAnchored(node: AstNode): boolean {
  switch (node.kind) {
    case "assert":
      return node.assertKind === "start";
    case "seq":
      return node.items.length > 0 && isAstStartAnchored(node.items[0]!);
    case "alt":
      return node.branches.every((b) => isAstStartAnchored(b));
    case "quant":
      return node.min > 0 && isAstStartAnchored(node.child);
    default:
      return false;
  }
}

class CompiledThompsonNfa implements SafeExtractRegex {
  readonly pattern: string;
  readonly stateCount: number;
  private readonly startState: number;
  private readonly states: NfaState[];
  private readonly startAnchored: boolean;
  private readonly visitedGen: Uint32Array;
  private readonly currentList: Int32Array;
  private readonly nextList: Int32Array;
  private readonly epsStack: Int32Array;
  private gen = 0;

  constructor(
    pattern: string,
    startState: number,
    states: NfaState[],
    startAnchored: boolean,
    private readonly sharedBudget?: RegexStepBudget,
  ) {
    this.pattern = pattern;
    this.startState = startState;
    this.states = states;
    this.stateCount = states.length;
    this.startAnchored = startAnchored;
    this.visitedGen = new Uint32Array(this.stateCount);
    this.currentList = new Int32Array(this.stateCount);
    this.nextList = new Int32Array(this.stateCount);
    this.epsStack = new Int32Array(this.stateCount);
  }

  test(line: string, maxSteps?: number): SafeRegexMatchResult {
    const budget = this.sharedBudget ?? createRegexStepBudget(maxSteps);
    return this.runWithBudget(line, budget);
  }

  filterLines(lines: readonly string[], maxSteps?: number): SafeRegexFilterResult {
    const budget = this.sharedBudget ?? createRegexStepBudget(maxSteps);
    const matched: string[] = [];

    for (const line of lines) {
      const res = this.runWithBudget(line, budget);
      if (res.budgetExceeded) {
        return { matched: [], budgetExceeded: true };
      }
      if (res.matched) {
        matched.push(line);
      }
    }

    return { matched, budgetExceeded: false };
  }

  private nextGen(): number {
    if (this.gen >= 0xfffffffe) {
      this.visitedGen.fill(0);
      this.gen = 0;
    }
    this.gen += 1;
    return this.gen;
  }

  private assertSatisfied(kind: AssertKind, line: string, pos: number): boolean {
    switch (kind) {
      case "start":
        return pos === 0;
      case "end":
        return pos === line.length;
      case "word_boundary": {
        const prevWord = pos > 0 && isWordChar(line.charCodeAt(pos - 1));
        const nextWord = pos < line.length && isWordChar(line.charCodeAt(pos));
        return prevWord !== nextWord;
      }
      case "non_word_boundary": {
        const prevWord = pos > 0 && isWordChar(line.charCodeAt(pos - 1));
        const nextWord = pos < line.length && isWordChar(line.charCodeAt(pos));
        return prevWord === nextWord;
      }
    }
  }

  private addClosure(
    seedState: number,
    targetList: Int32Array,
    targetLen: number,
    gen: number,
    line: string,
    pos: number,
    budget: RegexStepBudget,
  ): number {
    // Return values: >= 0 new targetLen; -1 match reached; -2 step budget exceeded
    if (seedState < 0) {
      return targetLen;
    }

    const stack = this.epsStack;
    const visited = this.visitedGen;
    const states = this.states;
    let sp = 0;
    stack[sp++] = seedState;
    let outLen = targetLen;
    let rem = budget.remaining;

    while (sp > 0) {
      const sid = stack[--sp]!;
      if (sid < 0 || visited[sid] === gen) {
        continue;
      }
      if (rem <= 0) {
        budget.remaining = -1;
        return -2;
      }
      rem -= 1;
      visited[sid] = gen;

      const st = states[sid]!;
      if (st.kind === "match") {
        budget.remaining = rem;
        return -1;
      }
      if (st.kind === "char") {
        targetList[outLen++] = sid;
        continue;
      }
      if (st.kind === "split") {
        if (st.out2 >= 0) stack[sp++] = st.out2;
        if (st.out1 >= 0) stack[sp++] = st.out1;
        continue;
      }
      // Zero-width assertion
      if (st.assertKind && this.assertSatisfied(st.assertKind, line, pos)) {
        if (st.out1 >= 0) stack[sp++] = st.out1;
      }
    }

    budget.remaining = rem;
    return outLen;
  }

  private runWithBudget(line: string, budget: RegexStepBudget): SafeRegexMatchResult {
    const len = line.length;
    const states = this.states;

    let curr = this.currentList;
    let next = this.nextList;

    const initGen = this.nextGen();
    const initRes = this.addClosure(this.startState, curr, 0, initGen, line, 0, budget);
    if (initRes === -2) return { matched: false, budgetExceeded: true };
    if (initRes === -1) return { matched: true, budgetExceeded: false };
    let currLen = initRes;

    for (let pos = 0; pos < len; pos++) {
      if (currLen === 0 && this.startAnchored) {
        return { matched: false, budgetExceeded: false };
      }
      const cu = line.charCodeAt(pos);
      const stepGen = this.nextGen();
      let nextLen = 0;

      for (let i = 0; i < currLen; i++) {
        const sid = curr[i]!;
        const st = states[sid]!;
        if (st.matcher) {
          const isHit = st.matcher(cu, budget);
          if (budget.remaining < 0) {
            return { matched: false, budgetExceeded: true };
          }
          if (isHit) {
            const stepRes = this.addClosure(st.out1, next, nextLen, stepGen, line, pos + 1, budget);
            if (stepRes === -2) return { matched: false, budgetExceeded: true };
            if (stepRes === -1) return { matched: true, budgetExceeded: false };
            nextLen = stepRes;
          }
        }
      }

      if (!this.startAnchored) {
        const injectRes = this.addClosure(
          this.startState,
          next,
          nextLen,
          stepGen,
          line,
          pos + 1,
          budget,
        );
        if (injectRes === -2) return { matched: false, budgetExceeded: true };
        if (injectRes === -1) return { matched: true, budgetExceeded: false };
        nextLen = injectRes;
      }

      const tmp = curr;
      curr = next;
      next = tmp;
      currLen = nextLen;
    }

    return { matched: false, budgetExceeded: false };
  }
}

/** When supplied, the same budget covers compilation and all matches on the result. */
export function compileSafeExtractRegex(
  pattern: string,
  budget?: RegexStepBudget,
): SafeRegexCompileResult {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, reason: "extractRegex must be a non-empty string" };
  }
  if (pattern.length > MAX_EXTRACT_REGEX_LENGTH) {
    return {
      ok: false,
      reason: `extractRegex exceeds maximum length (${MAX_EXTRACT_REGEX_LENGTH})`,
    };
  }

  if (budget) {
    if (budget.remaining < pattern.length) {
      budget.remaining = 0;
      return { ok: false, reason: REGEX_STEP_BUDGET_ERROR, budgetExceeded: true };
    }
    budget.remaining -= pattern.length;
  }

  try {
    const ast = new RegexParser(pattern).parse();
    const { start, states } = new NfaCompiler(budget).compile(ast);
    const anchored = isAstStartAnchored(ast);
    return {
      ok: true,
      regex: new CompiledThompsonNfa(pattern, start, states, anchored, budget),
    };
  } catch (err) {
    if (err instanceof SafeRegexError && err.budgetExceeded) {
      return { ok: false, reason: err.message, budgetExceeded: true };
    }
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "Invalid extractRegex pattern",
    };
  }
}

export function validateSafeExtractRegex(pattern: string): SafeRegexValidationResult {
  const res = compileSafeExtractRegex(pattern);
  return res.ok ? { ok: true } : { ok: false, reason: res.reason };
}
