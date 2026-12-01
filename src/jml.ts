export interface JmlClause { readonly keyword: string; readonly expression: string }
export interface JmlToken { readonly text: string; readonly style: 'keyword' | 'special' | 'operator' | 'number' | 'string' | 'plain' }

export type JmlBehaviorKind = 'normal_behavior' | 'exceptional_behavior' | 'behavior' | 'default';
export type JmlMathMode = 'java' | 'safe' | 'bigint';

export interface JmlSpecCase {
  readonly behavior: JmlBehaviorKind;
  readonly visibility: string | null;
  readonly requires: readonly string[];      // normalized conjuncts
  readonly ensures: readonly string[];       // normalized conjuncts
  readonly assignable: readonly string[];    // normalized locations (empty => default)
  readonly accessible: readonly string[];
  readonly signals: readonly string[];
  readonly signalsOnly: readonly string[];
  readonly diverges: readonly string[];
  readonly measuredBy: readonly string[];
  readonly when: readonly string[];
  readonly rawClauses: readonly JmlClause[];
}

export interface JmlStructuredContract {
  readonly cases: readonly JmlSpecCase[];
  readonly modifiers: readonly string[];
  readonly mathMode?: JmlMathMode;
  readonly classClauses: {
    readonly invariants: readonly string[];
    readonly constraints: readonly string[];
    readonly initially: readonly string[];
    readonly represents: readonly string[];
    readonly axioms: readonly string[];
    readonly modelGhost: readonly string[];
  };
  readonly loopClauses: {
    readonly loopInvariants: readonly string[];
    readonly decreases: readonly string[];
    readonly loopWrites: readonly string[];
  };
  readonly statements: {
    readonly asserts: readonly string[];
    readonly assumes: readonly string[];
    readonly sets: readonly string[];
  };
  readonly pure: boolean;
  readonly skipEsc: boolean;
}

export const JML_KEYWORDS = new Set(`requires pre ensures post assignable assigns modifies writes signals signals_only diverges when accessible reads callable captures measured_by duration working_space invariant constraint initially represents axiom in maps hence_by assert assume unreachable set loop_invariant maintaining loop_writes loop_assignable loop_assigns loop_modifies decreases decreasing loop_decreases also behavior normal_behavior exceptional_behavior feasible_behavior normal_example exceptional_example example model ghost pure spec_pure strictly_pure helper nullable non_null nullable_by_default non_null_by_default spec_public spec_protected instance monitored readable_if writable_if secret query old forall public protected private static final abstract code_safe_math spec_safe_math code_java_math spec_java_math code_bigint_math spec_bigint_math nowarn skipesc`.split(/\s+/));
const CASE_PREFIX = /^(also|(?:(?:public|protected|private|static)\s+)*(?:normal_behavior|exceptional_behavior|behavior|normal_example|exceptional_example|example))\b\s*/;

/** Split top-level clauses, preserving quantifier semicolons, strings, model bodies, and unknown syntax. */
export function jmlClauses(body: string): JmlClause[] {
  const clauses: JmlClause[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let lineComment = false;
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (lineComment) { if (char === '\n') lineComment = false; else continue; }
    if (quote) { if (char === '\\') i++; else if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '/' && body[i + 1] === '/') { lineComment = true; continue; }
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    if (char === ';' && depth === 0) { appendClauses(body.slice(start, i + 1), clauses); start = i + 1; }
  }
  appendClauses(body.slice(start), clauses);
  return clauses;
}

/** Behavior headers and also markers are separate from the following semicolon-terminated clause. */
function appendClauses(source: string, clauses: JmlClause[]): void {
  let rest = source.trim();
  for (let i = 0; i < source.length; i++) {
    const prefix = CASE_PREFIX.exec(rest);
    if (!prefix) break;
    clauses.push({ keyword: prefix[1], expression: '' });
    rest = rest.slice(prefix[0].length).trimStart();
  }
  if (!rest) return;
  const match = /^(?:(?:public|protected|private|static)\s+)*([a-z_]+)\b\s*/.exec(rest);
  if (match && JML_KEYWORDS.has(match[1])) clauses.push({ keyword: rest.slice(0, match[0].length).trim(), expression: rest.slice(match[0].length) });
  else clauses.push({ keyword: '', expression: rest });
}

/** Tokenize specification text as data. Backslash expressions and implication operators are distinct. */
export function jmlTokens(source: string): JmlToken[] {
  const tokens: JmlToken[] = [];
  const pattern = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\[A-Za-z_][\w]*|<==>|<=!=>|==>|<==|->|<-|\.\.|&&|\|\||[=!<>]=?|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][\w]*\b/g;
  let from = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index > from) tokens.push({ text: source.slice(from, match.index), style: 'plain' });
    const text = match[0];
    const style = text.startsWith('\\') ? 'special' : text.startsWith('"') || text.startsWith("'") ? 'string' : /^\d/.test(text) ? 'number' : JML_KEYWORDS.has(text) ? 'keyword' : /^[<>=!&|.\-]/.test(text) ? 'operator' : 'plain';
    tokens.push({ text, style });
    from = match.index + text.length;
  }
  if (from < source.length) tokens.push({ text: source.slice(from), style: 'plain' });
  return tokens;
}

/** Normalize JML expression whitespace and strip trailing semicolon and outer redundant parens. */
export function normalizeJmlExpression(expr: string): string {
  const cleaned = expr
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/;\s*$/, '')
    .trim();
  if (!cleaned) return '';
  // Normalize spacing between tokens while keeping operators and identifiers distinct
  const tokens = jmlTokens(cleaned)
    .map((t) => t.text.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  let normalized = tokens.join(' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .replace(/\s*\[\s*/g, '[')
    .replace(/\s*\]\s*/g, ']')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip balanced redundant outer parens
  while (normalized.startsWith('(') && normalized.endsWith(')')) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < normalized.length - 1; i++) {
      if (normalized[i] === '(') depth++;
      else if (normalized[i] === ')') { depth--; if (depth === 0) { balanced = false; break; } }
    }
    if (!balanced) break;
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
}

/** Split top-level `&&` conjunctions (respecting parentheses, brackets, and string literals). */
export function splitJmlConjuncts(expression: string): string[] {
  const cleaned = expression.replace(/;\s*$/, '').trim();
  if (!cleaned) return [];
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '&' && cleaned[i + 1] === '&') {
      const piece = normalizeJmlExpression(cleaned.slice(start, i));
      if (piece) parts.push(piece);
      i++;
      start = i + 1;
    }
  }
  const tail = normalizeJmlExpression(cleaned.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

/** Split comma-separated JML assignable/accessible location lists. */
function splitLocationList(expression: string): string[] {
  const cleaned = expression.replace(/;\s*$/, '').trim();
  if (!cleaned) return [];
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const part = normalizeJmlExpression(cleaned.slice(start, i));
      if (part) items.push(part);
      start = i + 1;
    }
  }
  const tail = normalizeJmlExpression(cleaned.slice(start));
  if (tail) items.push(tail);
  return items;
}

const MODIFIER_WORDS = new Set([
  'pure', 'spec_pure', 'strictly_pure', 'helper', 'spec_public', 'spec_protected',
  'nullable', 'non_null', 'nullable_by_default', 'non_null_by_default', 'skipesc',
  'code_safe_math', 'spec_safe_math', 'code_java_math', 'spec_java_math', 'code_bigint_math', 'spec_bigint_math',
]);

interface MutableCase {
  behavior: JmlBehaviorKind;
  visibility: string | null;
  requires: string[];
  ensures: string[];
  assignable: string[];
  accessible: string[];
  signals: string[];
  signalsOnly: string[];
  diverges: string[];
  measuredBy: string[];
  when: string[];
  rawClauses: JmlClause[];
  hasClauses: boolean;
}

function emptyCase(behavior: JmlBehaviorKind = 'default', visibility: string | null = null): MutableCase {
  return {
    behavior, visibility,
    requires: [], ensures: [], assignable: [], accessible: [],
    signals: [], signalsOnly: [], diverges: [], measuredBy: [], when: [],
    rawClauses: [], hasClauses: false,
  };
}

/** Parse one or more JML comment bodies attached to a declaration into a structured contract model. */
export function parseJmlContract(bodies: readonly string[], inlineModifiers: readonly string[] = []): JmlStructuredContract {
  const cases: MutableCase[] = [];
  let current = emptyCase();
  const modifiers = new Set<string>(inlineModifiers.map((m) => m.trim().toLowerCase()).filter(Boolean));
  const invariants: string[] = [];
  const constraints: string[] = [];
  const initially: string[] = [];
  const represents: string[] = [];
  const axioms: string[] = [];
  const modelGhost: string[] = [];
  const loopInvariants: string[] = [];
  const decreases: string[] = [];
  const loopWrites: string[] = [];
  const asserts: string[] = [];
  const assumes: string[] = [];
  const sets: string[] = [];

  const flushCase = (): void => {
    if (current.hasClauses || current.behavior !== 'default') {
      cases.push(current);
      current = emptyCase();
    }
  };

  for (const body of bodies) {
    // Capture standalone inline modifiers (e.g. /*@ pure @*/, /*@ spec_public @*/, /*@ skipesc @*/)
    const words = body.trim().replace(/;\s*$/, '').split(/\s+/).filter(Boolean);
    if (words.length > 0 && words.every((w) => MODIFIER_WORDS.has(w))) {
      for (const w of words) modifiers.add(w);
      continue;
    }

    for (const clause of jmlClauses(body)) {
      const kwParts = clause.keyword.trim().split(/\s+/).filter(Boolean);
      const baseKw = kwParts[kwParts.length - 1] ?? '';
      const vis = kwParts.find((p) => p === 'public' || p === 'protected' || p === 'private') ?? null;

      if (baseKw === 'also') {
        flushCase();
        continue;
      }
      if (baseKw === 'normal_behavior' || baseKw === 'exceptional_behavior' || baseKw === 'behavior') {
        if (current.hasClauses || current.behavior !== 'default') flushCase();
        current.behavior = baseKw;
        current.visibility = vis;
        continue;
      }

      // Check for modifiers embedded as keywords
      if (MODIFIER_WORDS.has(baseKw) && !clause.expression.trim()) {
        modifiers.add(baseKw);
        continue;
      }
      for (const part of kwParts) {
        if (MODIFIER_WORDS.has(part)) modifiers.add(part);
      }

      if (baseKw === 'requires' || baseKw === 'pre') {
        current.requires.push(...splitJmlConjuncts(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'ensures' || baseKw === 'post') {
        current.ensures.push(...splitJmlConjuncts(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'assignable' || baseKw === 'assigns' || baseKw === 'modifies' || baseKw === 'writes') {
        current.assignable.push(...splitLocationList(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'accessible' || baseKw === 'reads') {
        current.accessible.push(...splitLocationList(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'signals') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) current.signals.push(norm);
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'signals_only') {
        current.signalsOnly.push(...splitLocationList(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'diverges') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) current.diverges.push(norm);
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'measured_by') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) current.measuredBy.push(norm);
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'when') {
        current.when.push(...splitJmlConjuncts(clause.expression));
        current.rawClauses.push(clause);
        current.hasClauses = true;
      } else if (baseKw === 'invariant') {
        invariants.push(...splitJmlConjuncts(clause.expression));
      } else if (baseKw === 'constraint') {
        constraints.push(...splitJmlConjuncts(clause.expression));
      } else if (baseKw === 'initially') {
        initially.push(...splitJmlConjuncts(clause.expression));
      } else if (baseKw === 'represents') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) represents.push(norm);
      } else if (baseKw === 'axiom') {
        axioms.push(...splitJmlConjuncts(clause.expression));
      } else if (baseKw === 'model' || baseKw === 'ghost' || kwParts.includes('model') || kwParts.includes('ghost')) {
        const norm = normalizeJmlExpression(`${clause.keyword} ${clause.expression}`);
        if (norm) modelGhost.push(norm);
      } else if (baseKw === 'loop_invariant' || baseKw === 'maintaining') {
        loopInvariants.push(...splitJmlConjuncts(clause.expression));
      } else if (baseKw === 'decreases' || baseKw === 'decreasing' || baseKw === 'loop_decreases') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) decreases.push(norm);
      } else if (baseKw === 'loop_writes' || baseKw === 'loop_assignable' || baseKw === 'loop_assigns' || baseKw === 'loop_modifies') {
        loopWrites.push(...splitLocationList(clause.expression));
      } else if (baseKw === 'assert') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) asserts.push(norm);
      } else if (baseKw === 'assume') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) assumes.push(norm);
      } else if (baseKw === 'set') {
        const norm = normalizeJmlExpression(clause.expression);
        if (norm) sets.push(norm);
      }
    }
  }
  flushCase();

  const pure = modifiers.has('pure') || modifiers.has('spec_pure') || modifiers.has('strictly_pure');
  const skipEsc = modifiers.has('skipesc');
  let mathMode: JmlMathMode | undefined;
  if (modifiers.has('spec_bigint_math') || modifiers.has('code_bigint_math')) mathMode = 'bigint';
  else if (modifiers.has('spec_safe_math') || modifiers.has('code_safe_math')) mathMode = 'safe';
  else if (modifiers.has('spec_java_math') || modifiers.has('code_java_math')) mathMode = 'java';

  // Make JML defaults explicit on specification cases
  const finalizedCases: JmlSpecCase[] = cases.map((c) => ({
    behavior: c.behavior,
    visibility: c.visibility,
    requires: c.requires.length ? c.requires : ['true'],
    ensures: c.ensures,
    assignable: c.assignable.length ? c.assignable : [pure ? '\\nothing' : '\\everything'],
    accessible: c.accessible,
    signals: c.signals,
    signalsOnly: c.signalsOnly,
    diverges: c.diverges,
    measuredBy: c.measuredBy,
    when: c.when,
    rawClauses: c.rawClauses,
  }));

  return {
    cases: finalizedCases,
    modifiers: Array.from(modifiers).sort(),
    ...(mathMode ? { mathMode } : {}),
    classClauses: { invariants, constraints, initially, represents, axioms, modelGhost },
    loopClauses: { loopInvariants, decreases, loopWrites },
    statements: { asserts, assumes, sets },
    pure,
    skipEsc,
  };
}
