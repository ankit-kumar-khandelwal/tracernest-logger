/**
 * SafeRegex: Prevents Regular Expression Denial of Service (ReDoS - CWE-1333)
 * and Regular Expression Injection (CWE-730 / CWE-185).
 *
 * Enforces strict pattern length bounds, candidate string truncation,
 * rejection of catastrophic backtracking constructs, and compiles patterns into
 * a linear-time Thompson NFA matcher without ever invoking `new RegExp(pattern)`.
 */

export interface SafePatternMatcher {
  test(input: string): boolean;
}

type CharMatcher = (ch: string) => boolean;

interface NfaState {
  matcher?: CharMatcher;
  out1?: number;
  out2?: number;
  isAccept?: boolean;
  anchorStart?: boolean;
  anchorEnd?: boolean;
}

interface NfaFragment {
  start: number;
  accept: number;
}

function makeCharMatcher(ch: string, ignoreCase: boolean): CharMatcher {
  if (!ignoreCase) return (c) => c === ch;
  const lower = ch.toLowerCase();
  return (c) => c.toLowerCase() === lower;
}

function makeEscapeMatcher(esc: string, ignoreCase: boolean): CharMatcher {
  switch (esc) {
    case 'd': return (c) => c >= '0' && c <= '9';
    case 'D': return (c) => c < '0' || c > '9';
    case 'w': return (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_';
    case 'W': return (c) => !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_');
    case 's': return (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
    case 'S': return (c) => !(c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v');
    case 'n': return (c) => c === '\n';
    case 'r': return (c) => c === '\r';
    case 't': return (c) => c === '\t';
    default: return makeCharMatcher(esc, ignoreCase);
  }
}

const MAX_NFA_STATES = 1024;

class NfaCompiler {
  private pos = 0;
  public readonly states: NfaState[] = [];

  constructor(
    private readonly pattern: string,
    private readonly ignoreCase: boolean,
    private readonly maxStates: number = MAX_NFA_STATES
  ) {}

  private addState(state: NfaState): number {
    if (this.states.length >= this.maxStates) {
      throw new Error('Regex state complexity limit exceeded');
    }
    this.states.push(state);
    return this.states.length - 1;
  }

  public compile(): NfaFragment {
    const frag = this.parseAlternation();
    if (this.pos < this.pattern.length) {
      throw new Error('Unexpected character in pattern');
    }
    this.states[frag.accept].isAccept = true;
    return frag;
  }

  private parseAlternation(): NfaFragment {
    let left = this.parseConcat();
    while (this.pos < this.pattern.length && this.pattern[this.pos] === '|') {
      this.pos++;
      const right = this.parseConcat();
      const start = this.addState({ out1: left.start, out2: right.start });
      const accept = this.addState({});
      this.states[left.accept].out1 = accept;
      this.states[right.accept].out1 = accept;
      left = { start, accept };
    }
    return left;
  }

  private parseConcat(): NfaFragment {
    const items: NfaFragment[] = [];
    while (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos];
      if (ch === '|' || ch === ')') break;
      items.push(this.parseQuantified());
    }
    if (items.length === 0) {
      const s = this.addState({});
      return { start: s, accept: s };
    }
    let combined = items[0];
    for (let i = 1; i < items.length; i++) {
      this.states[combined.accept].out1 = items[i].start;
      combined = { start: combined.start, accept: items[i].accept };
    }
    return combined;
  }

  private parseQuantified(): NfaFragment {
    const atomStartPos = this.pos;
    let frag = this.parseAtom();
    if (this.pos < this.pattern.length) {
      const q = this.pattern[this.pos];
      if (q === '*') {
        this.pos++;
        if (this.pattern[this.pos] === '?') this.pos++;
        const start = this.addState({ out1: frag.start });
        const accept = this.addState({});
        this.states[start].out2 = accept;
        this.states[frag.accept].out1 = frag.start;
        this.states[frag.accept].out2 = accept;
        frag = { start, accept };
      } else if (q === '+') {
        this.pos++;
        if (this.pattern[this.pos] === '?') this.pos++;
        const accept = this.addState({});
        this.states[frag.accept].out1 = frag.start;
        this.states[frag.accept].out2 = accept;
        frag = { start: frag.start, accept };
      } else if (q === '?') {
        this.pos++;
        if (this.pattern[this.pos] === '?') this.pos++;
        const start = this.addState({ out1: frag.start });
        const accept = this.addState({});
        this.states[start].out2 = accept;
        this.states[frag.accept].out1 = accept;
        frag = { start, accept };
      } else if (q === '{') {
        const braceEnd = this.pattern.indexOf('}', this.pos + 1);
        if (braceEnd !== -1) {
          const spec = this.pattern.slice(this.pos + 1, braceEnd);
          const commaIdx = spec.indexOf(',');
          const minStr = commaIdx === -1 ? spec : spec.slice(0, commaIdx);
          const maxStr = commaIdx === -1 ? spec : spec.slice(commaIdx + 1);
          if (/^\d+$/.test(minStr) && (maxStr === '' || /^\d+$/.test(maxStr))) {
            const min = Math.min(parseInt(minStr, 10), 32);
            const max = maxStr === '' ? Infinity : Math.min(parseInt(maxStr, 10), 32);
            if (max < min) throw new Error('Invalid quantifier range');
            const atomSrcEnd = this.pos;
            this.pos = braceEnd + 1;
            if (this.pattern[this.pos] === '?') this.pos++;

            const atomPattern = this.pattern.slice(atomStartPos, atomSrcEnd);
            const parts: NfaFragment[] = [];
            for (let i = 0; i < min; i++) {
              parts.push(i === 0 ? frag : this.cloneAtom(atomPattern));
            }
            if (max === Infinity) {
              const starAtom = min === 0 ? frag : this.cloneAtom(atomPattern);
              const s = this.addState({ out1: starAtom.start });
              const a = this.addState({});
              this.states[s].out2 = a;
              this.states[starAtom.accept].out1 = starAtom.start;
              this.states[starAtom.accept].out2 = a;
              parts.push({ start: s, accept: a });
            } else {
              for (let i = min; i < max; i++) {
                const optAtom = i === 0 ? frag : this.cloneAtom(atomPattern);
                const s = this.addState({ out1: optAtom.start });
                const a = this.addState({});
                this.states[s].out2 = a;
                this.states[optAtom.accept].out1 = a;
                parts.push({ start: s, accept: a });
              }
            }
            if (parts.length === 0) {
              const s = this.addState({});
              frag = { start: s, accept: s };
            } else {
              let combined = parts[0];
              for (let i = 1; i < parts.length; i++) {
                this.states[combined.accept].out1 = parts[i].start;
                combined = { start: combined.start, accept: parts[i].accept };
              }
              frag = combined;
            }
          }
        }
      }
    }
    return frag;
  }

  private cloneAtom(atomPattern: string): NfaFragment {
    const remainingBudget = this.maxStates - this.states.length;
    if (remainingBudget <= 0) {
      throw new Error('Regex state complexity limit exceeded');
    }
    const saved = this.pos;
    const sub = new NfaCompiler(atomPattern, this.ignoreCase, remainingBudget);
    const offset = this.states.length;
    const subFrag = sub.parseAtom();
    for (const st of sub.states) {
      this.addState({
        ...st,
        out1: st.out1 !== undefined ? st.out1 + offset : undefined,
        out2: st.out2 !== undefined ? st.out2 + offset : undefined
      });
    }
    this.pos = saved;
    return { start: subFrag.start + offset, accept: subFrag.accept + offset };
  }

  private parseAtom(): NfaFragment {
    const ch = this.pattern[this.pos];
    if (ch === '(') {
      this.pos++;
      if (this.pattern[this.pos] === '?' && this.pattern[this.pos + 1] === ':') {
        this.pos += 2;
      }
      const inner = this.parseAlternation();
      if (this.pattern[this.pos] !== ')') {
        throw new Error('Unclosed group');
      }
      this.pos++;
      return inner;
    }
    if (ch === '[') {
      return this.parseCharClass();
    }
    if (ch === '^') {
      this.pos++;
      const s = this.addState({ anchorStart: true });
      const a = this.addState({});
      this.states[s].out1 = a;
      return { start: s, accept: a };
    }
    if (ch === '$') {
      this.pos++;
      const s = this.addState({ anchorEnd: true });
      const a = this.addState({});
      this.states[s].out1 = a;
      return { start: s, accept: a };
    }
    if (ch === '.') {
      this.pos++;
      const s = this.addState({ matcher: (c) => c !== '\n' && c !== '\r' });
      const a = this.addState({});
      this.states[s].out1 = a;
      return { start: s, accept: a };
    }
    if (ch === '\\') {
      this.pos++;
      if (this.pos >= this.pattern.length) throw new Error('Trailing backslash');
      const esc = this.pattern[this.pos++];
      const s = this.addState({ matcher: makeEscapeMatcher(esc, this.ignoreCase) });
      const a = this.addState({});
      this.states[s].out1 = a;
      return { start: s, accept: a };
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === ')') {
      throw new Error(`Unexpected token '${ch}'`);
    }
    this.pos++;
    const s = this.addState({ matcher: makeCharMatcher(ch, this.ignoreCase) });
    const a = this.addState({});
    this.states[s].out1 = a;
    return { start: s, accept: a };
  }

  private parseCharClass(): NfaFragment {
    this.pos++; // skip '['
    let negated = false;
    if (this.pattern[this.pos] === '^') {
      negated = true;
      this.pos++;
    }
    const matchers: CharMatcher[] = [];
    while (this.pos < this.pattern.length && this.pattern[this.pos] !== ']') {
      let c1: string;
      if (this.pattern[this.pos] === '\\') {
        this.pos++;
        if (this.pos >= this.pattern.length) throw new Error('Unclosed character class');
        const esc = this.pattern[this.pos++];
        if (esc === 'd' || esc === 'D' || esc === 'w' || esc === 'W' || esc === 's' || esc === 'S') {
          matchers.push(makeEscapeMatcher(esc, this.ignoreCase));
          continue;
        }
        c1 = esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
      } else {
        c1 = this.pattern[this.pos++];
      }
      if (this.pattern[this.pos] === '-' && this.pos + 1 < this.pattern.length && this.pattern[this.pos + 1] !== ']') {
        this.pos++; // skip '-'
        let c2 = this.pattern[this.pos++];
        if (c2 === '\\' && this.pos < this.pattern.length) {
          c2 = this.pattern[this.pos++];
        }
        const lo = c1.charCodeAt(0);
        const hi = c2.charCodeAt(0);
        if (hi < lo) throw new Error('Invalid character range');
        const ignoreCase = this.ignoreCase;
        matchers.push((c) => {
          const code = c.charCodeAt(0);
          if (code >= lo && code <= hi) return true;
          if (!ignoreCase) return false;
          const lc = c.toLowerCase().charCodeAt(0);
          const uc = c.toUpperCase().charCodeAt(0);
          return (lc >= lo && lc <= hi) || (uc >= lo && uc <= hi);
        });
      } else {
        matchers.push(makeCharMatcher(c1, this.ignoreCase));
      }
    }
    if (this.pattern[this.pos] !== ']') {
      throw new Error('Unclosed character class');
    }
    this.pos++;
    const matcher: CharMatcher = (c) => {
      const hit = matchers.some((m) => m(c));
      return negated ? !hit : hit;
    };
    const s = this.addState({ matcher });
    const a = this.addState({});
    this.states[s].out1 = a;
    return { start: s, accept: a };
  }
}

class LinearPatternMatcher implements SafePatternMatcher {
  private readonly states: NfaState[];
  private readonly startState: number;

  constructor(pattern: string, flags: string) {
    const ignoreCase = flags.includes('i');
    const compiler = new NfaCompiler(pattern, ignoreCase);
    const frag = compiler.compile();
    this.states = compiler.states;
    this.startState = frag.start;
  }

  private expandEpsilon(initial: Set<number>, atStart: boolean, atEnd: boolean): Set<number> {
    const visited = new Set<number>(initial);
    const stack = Array.from(initial);
    while (stack.length > 0) {
      const idx = stack.pop()!;
      const st = this.states[idx];
      if (st.matcher) continue;
      if (st.anchorStart && !atStart) continue;
      if (st.anchorEnd && !atEnd) continue;
      if (st.out1 !== undefined && !visited.has(st.out1)) {
        visited.add(st.out1);
        stack.push(st.out1);
      }
      if (st.out2 !== undefined && !visited.has(st.out2)) {
        visited.add(st.out2);
        stack.push(st.out2);
      }
    }
    return visited;
  }

  public test(input: string): boolean {
    const len = input.length;
    for (let startIdx = 0; startIdx <= len; startIdx++) {
      let current = this.expandEpsilon(new Set([this.startState]), startIdx === 0, startIdx === len);
      for (const s of current) {
        if (this.states[s].isAccept) return true;
      }
      for (let i = startIdx; i < len && current.size > 0; i++) {
        const ch = input[i];
        const nextSeeds = new Set<number>();
        for (const s of current) {
          const st = this.states[s];
          if (st.matcher && st.matcher(ch) && st.out1 !== undefined) {
            nextSeeds.add(st.out1);
          }
        }
        if (nextSeeds.size === 0) break;
        current = this.expandEpsilon(nextSeeds, false, i + 1 === len);
        for (const s of current) {
          if (this.states[s].isAccept) return true;
        }
      }
    }
    return false;
  }
}

export class SafeRegex {
  /** Maximum permitted pattern length to mitigate complexity attacks */
  public static readonly MAX_PATTERN_LENGTH = 128;

  /** Maximum candidate string length evaluated against regex to protect event loop */
  public static readonly MAX_TEST_STRING_LENGTH = 4096;

  /**
   * Detects nested quantifiers e.g. (a+)+, (a*)*, (a+)*, (a*)+, (\w+)+, (a{1,5})+
   */
  private static readonly NESTED_QUANTIFIERS =
    /\((?:\?:)?[^()]*[*+]\)[*+]|\((?:\?:)?[^()]*\{[0-9]+,[0-9]*\}\)[*+]|\((?:\?:)?[^()]*[*+]\)\{[0-9]+,[0-9]*\}/;

  /**
   * Detects consecutive or possessive/backtracking quantifier stacking e.g. a++, a**
   */
  private static readonly CONSECUTIVE_QUANTIFIERS = /[*+?]{2,}/;

  /**
   * Detects repeated alternations that cause exponential branching e.g. (a|a)+, (a|b|c)+
   */
  private static readonly REPEATED_ALTERNATION = /\((?:\?:)?(?:[^|()]*\|)+[^|()]*\)[*+]/;

  /**
   * Validates if a regex pattern string is structurally safe against ReDoS.
   */
  public static isSafe(pattern: string): boolean {
    if (!pattern || typeof pattern !== 'string') return false;
    const trimmed = pattern.trim();
    if (trimmed.length === 0 || trimmed.length > this.MAX_PATTERN_LENGTH) {
      return false;
    }

    if (this.NESTED_QUANTIFIERS.test(trimmed)) {
      return false;
    }

    if (this.CONSECUTIVE_QUANTIFIERS.test(trimmed)) {
      return false;
    }

    if (this.REPEATED_ALTERNATION.test(trimmed)) {
      return false;
    }

    return true;
  }

  /**
   * Safely compiles a pattern into a linear-time Thompson NFA matcher.
   * Returns null if the pattern is unsafe, exceeds length bounds, or has invalid syntax.
   */
  public static safeCompile(pattern: string, flags: string = 'i'): SafePatternMatcher | null {
    if (!this.isSafe(pattern)) {
      return null;
    }

    try {
      return new LinearPatternMatcher(pattern, flags);
    } catch {
      return null;
    }
  }

  /**
   * Evaluates a regex safely against a candidate string, truncating overly long candidates.
   */
  public static test(regex: SafePatternMatcher, candidate: string): boolean {
    if (!regex || typeof candidate !== 'string') return false;
    const bounded =
      candidate.length > this.MAX_TEST_STRING_LENGTH
        ? candidate.slice(0, this.MAX_TEST_STRING_LENGTH)
        : candidate;
    return regex.test(bounded);
  }
}
