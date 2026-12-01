/** Pure TypeScript JML -> SMT-LIB2 translator for contract, invariant, and guard refinement obligations. */

import type { JmlMathMode, JmlSpecCase } from '../jml';

export interface SmtSymbolContext {
  readonly arithmetic: JmlMathMode;
  readonly paramTypes?: Readonly<Record<string, string>>;
  readonly fieldTypes?: Readonly<Record<string, string>>;
  readonly returnType?: string;
  readonly enums?: Readonly<Record<string, readonly string[]>>;
  readonly pureMethods?: readonly string[];
}

export type SmtTranslationResult =
  | {
      readonly ok: true;
      readonly smtlib: string;
      readonly assumptions: readonly string[];
      readonly symbols: readonly string[];
    }
  | {
      readonly ok: false;
      readonly unsupported: string;
    };

type TokKind = 'ident' | 'special' | 'num' | 'op' | 'punct';
interface Tok {
  readonly kind: TokKind;
  readonly text: string;
}

const UNSUPPORTED_SPECIALS = new Set([
  '\\fresh', '\\reach', '\\typeof', '\\type', '\\elemtype', '\\lockset', '\\max', '\\sum', '\\product', '\\num_of', '\\min', '\\not_modified', '\\not_assigned', '\\only_accessed', '\\only_assigned', '\\only_called', '\\invariant_for', '\\space', '\\working_space', '\\duration',
]);

function tokenizeJml(input: string): { ok: true; tokens: Tok[] } | { ok: false; unsupported: string } {
  const tokens: Tok[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") return { ok: false, unsupported: 'string or char literal' };
    if (c === '\\') {
      const m = /^\\[A-Za-z_][\w]*/.exec(input.slice(i));
      if (!m) return { ok: false, unsupported: `backslash construct at ${input.slice(i, i + 12)}` };
      if (UNSUPPORTED_SPECIALS.has(m[0])) return { ok: false, unsupported: m[0] };
      tokens.push({ kind: 'special', text: m[0] });
      i += m[0].length;
      continue;
    }
    const op4 = input.slice(i, i + 4);
    if (op4 === '<==>' || op4 === '<=!=>') { tokens.push({ kind: 'op', text: op4 }); i += 4; continue; }
    const op3 = input.slice(i, i + 3);
    if (op3 === '==>' || op3 === '<==' || op3 === '>>>') {
      if (op3 === '>>>') return { ok: false, unsupported: 'unsigned shift >>>' };
      tokens.push({ kind: 'op', text: op3 });
      i += 3;
      continue;
    }
    const op2 = input.slice(i, i + 2);
    if (['&&', '||', '==', '!=', '<=', '>=', '<<', '>>'].includes(op2)) {
      if (op2 === '<<' || op2 === '>>') return { ok: false, unsupported: `bit shift ${op2}` };
      tokens.push({ kind: 'op', text: op2 });
      i += 2;
      continue;
    }
    if ('+-*/%!<>?:'.includes(c)) { tokens.push({ kind: 'op', text: c }); i++; continue; }
    if ('()[],.;'.includes(c)) { tokens.push({ kind: 'punct', text: c }); i++; continue; }
    const num = /^\d+(?:\.\d+)?[LlFfDd]?/.exec(input.slice(i));
    if (num) {
      if (/[.FfDd]/.test(num[0])) return { ok: false, unsupported: `floating-point literal ${num[0]}` };
      tokens.push({ kind: 'num', text: num[0].replace(/[Ll]$/, '') });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(input.slice(i));
    if (id) {
      if (id[0] === 'instanceof') return { ok: false, unsupported: 'instanceof' };
      if (id[0] === 'new') return { ok: false, unsupported: 'object allocation (new)' };
      tokens.push({ kind: 'ident', text: id[0] });
      i += id[0].length;
      continue;
    }
    return { ok: false, unsupported: `token '${c}'` };
  }
  return { ok: true, tokens };
}

type SmtSort = 'Bool' | 'Int' | 'BV32' | 'BV64' | 'Ref' | `Enum:${string}` | 'Array';

interface TranslatedExpr {
  readonly smt: string;
  readonly sort: SmtSort;
}

class UnsupportedError extends Error {
  constructor(readonly construct: string) {
    super(`unsupported: ${construct}`);
  }
}

class ExprTranslator {
  private pos = 0;
  readonly constDecls = new Map<string, string>();
  readonly funDecls = new Map<string, string>();
  readonly enumDecls = new Map<string, readonly string[]>();
  readonly assumptions = new Set<string>();
  readonly usedSymbols = new Set<string>();
  private needsRef = false;
  private needsNull = false;
  private needsArrayLen = false;
  private needsArrayElem = false;
  private inOld = false;
  private boundVars = new Map<string, SmtSort>();

  constructor(
    private readonly tokens: readonly Tok[],
    private readonly ctx: SmtSymbolContext,
  ) {
    if (ctx.enums) {
      for (const [name, vals] of Object.entries(ctx.enums)) this.enumDecls.set(name, vals);
    }
  }

  private get intSort(): SmtSort {
    return this.ctx.arithmetic === 'bigint' ? 'Int' : 'BV32';
  }

  private smtSortName(s: SmtSort): string {
    if (s === 'Bool') return 'Bool';
    if (s === 'Int') return 'Int';
    if (s === 'BV32') return '(_ BitVec 32)';
    if (s === 'BV64') return '(_ BitVec 64)';
    if (s === 'Ref') { this.needsRef = true; return 'Ref'; }
    if (s === 'Array') { this.needsRef = true; return 'Ref'; }
    if (s.startsWith('Enum:')) return s.slice(5);
    return 'Int';
  }

  private javaTypeToSort(javaType: string | undefined): SmtSort {
    if (!javaType) return this.intSort;
    const t = javaType.trim();
    if (t === 'boolean' || t === 'Boolean') return 'Bool';
    if (t === 'long' || t === 'Long') return this.ctx.arithmetic === 'bigint' ? 'Int' : 'BV64';
    if (t === 'int' || t === 'short' || t === 'byte' || t === 'char' || t === 'Integer') return this.intSort;
    if (t.endsWith('[]')) return 'Array';
    if (this.enumDecls.has(t)) return `Enum:${t}`;
    return 'Ref';
  }

  private intLiteral(n: string, sort: SmtSort = this.intSort): string {
    const val = BigInt(n);
    if (sort === 'Int') return val < 0n ? `(- ${-val})` : val.toString();
    const width = sort === 'BV64' ? 64 : 32;
    const mask = (1n << BigInt(width)) - 1n;
    const wrapped = val & mask;
    return `(_ bv${wrapped.toString()} ${width})`;
  }

  private coerceNumeric(a: TranslatedExpr, b: TranslatedExpr): [TranslatedExpr, TranslatedExpr] {
    if (a.sort === b.sort) return [a, b];
    if (a.sort === 'BV32' && b.sort === 'BV64') return [{ smt: `((_ sign_extend 32) ${a.smt})`, sort: 'BV64' }, b];
    if (a.sort === 'BV64' && b.sort === 'BV32') return [a, { smt: `((_ sign_extend 32) ${b.smt})`, sort: 'BV64' }];
    return [a, b];
  }

  private peek(offset = 0): Tok | undefined { return this.tokens[this.pos + offset]; }
  private consume(): Tok { return this.tokens[this.pos++]; }
  private match(text: string): boolean { if (this.peek()?.text === text) { this.pos++; return true; } return false; }

  parseRoot(): TranslatedExpr {
    const expr = this.parseEquiv();
    if (this.pos < this.tokens.length) throw new UnsupportedError(`unexpected trailing token '${this.tokens[this.pos].text}'`);
    return expr;
  }

  private parseEquiv(): TranslatedExpr {
    let left = this.parseImplies();
    while (this.peek()?.text === '<==>' || this.peek()?.text === '<=!=>') {
      const op = this.consume().text;
      const right = this.parseImplies();
      left = op === '<==>'
        ? { smt: `(= ${left.smt} ${right.smt})`, sort: 'Bool' }
        : { smt: `(distinct ${left.smt} ${right.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseImplies(): TranslatedExpr {
    const left = this.parseTernary();
    if (this.match('==>')) {
      const right = this.parseImplies();
      return { smt: `(=> ${left.smt} ${right.smt})`, sort: 'Bool' };
    }
    if (this.match('<==')) {
      const right = this.parseImplies();
      return { smt: `(=> ${right.smt} ${left.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseTernary(): TranslatedExpr {
    const cond = this.parseOr();
    if (this.match('?')) {
      const thenBranch = this.parseEquiv();
      if (!this.match(':')) throw new UnsupportedError('malformed ternary operator');
      const elseBranch = this.parseTernary();
      const [t, e] = this.coerceNumeric(thenBranch, elseBranch);
      return { smt: `(ite ${cond.smt} ${t.smt} ${e.smt})`, sort: t.sort };
    }
    return cond;
  }

  private parseOr(): TranslatedExpr {
    let left = this.parseAnd();
    while (this.match('||')) {
      const right = this.parseAnd();
      left = { smt: `(or ${left.smt} ${right.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseAnd(): TranslatedExpr {
    let left = this.parseEquality();
    while (this.match('&&')) {
      const right = this.parseEquality();
      left = { smt: `(and ${left.smt} ${right.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseEquality(): TranslatedExpr {
    let left = this.parseRel();
    while (this.peek()?.text === '==' || this.peek()?.text === '!=') {
      const op = this.consume().text;
      const right = this.parseRel();
      const [l, r] = this.coerceNumeric(left, right);
      left = op === '=='
        ? { smt: `(= ${l.smt} ${r.smt})`, sort: 'Bool' }
        : { smt: `(distinct ${l.smt} ${r.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseRel(): TranslatedExpr {
    let left = this.parseAdd();
    while (['<', '<=', '>', '>='].includes(this.peek()?.text ?? '')) {
      const op = this.consume().text;
      const right = this.parseAdd();
      const [l, r] = this.coerceNumeric(left, right);
      const smtOp = l.sort === 'Int'
        ? op
        : op === '<' ? 'bvslt' : op === '<=' ? 'bvsle' : op === '>' ? 'bvsgt' : 'bvsge';
      left = { smt: `(${smtOp} ${l.smt} ${r.smt})`, sort: 'Bool' };
    }
    return left;
  }

  private parseAdd(): TranslatedExpr {
    let left = this.parseMul();
    while (this.peek()?.text === '+' || this.peek()?.text === '-') {
      const op = this.consume().text;
      const right = this.parseMul();
      const [l, r] = this.coerceNumeric(left, right);
      const smtOp = l.sort === 'Int' ? op : op === '+' ? 'bvadd' : 'bvsub';
      left = { smt: `(${smtOp} ${l.smt} ${r.smt})`, sort: l.sort };
    }
    return left;
  }

  private parseMul(): TranslatedExpr {
    let left = this.parseUnary();
    while (['*', '/', '%'].includes(this.peek()?.text ?? '')) {
      const op = this.consume().text;
      const right = this.parseUnary();
      const [l, r] = this.coerceNumeric(left, right);
      const smtOp = l.sort === 'Int'
        ? (op === '*' ? '*' : op === '/' ? 'div' : 'mod')
        : (op === '*' ? 'bvmul' : op === '/' ? 'bvsdiv' : 'bvsrem');
      left = { smt: `(${smtOp} ${l.smt} ${r.smt})`, sort: l.sort };
    }
    return left;
  }

  private parseUnary(): TranslatedExpr {
    if (this.match('!')) {
      const inner = this.parseUnary();
      return { smt: `(not ${inner.smt})`, sort: 'Bool' };
    }
    if (this.match('-')) {
      const inner = this.parseUnary();
      const op = inner.sort === 'Int' ? '-' : 'bvneg';
      return { smt: `(${op} ${inner.smt})`, sort: inner.sort };
    }
    if (this.match('+')) return this.parseUnary();
    return this.parsePostfix();
  }

  private parsePostfix(): TranslatedExpr {
    let expr = this.parsePrimary();
    while (true) {
      if (this.match('[')) {
        const idx = this.parseEquiv();
        if (!this.match(']')) throw new UnsupportedError('unclosed array index');
        this.needsArrayElem = true;
        this.needsRef = true;
        const idxSmt = idx.sort === this.intSort ? idx.smt : idx.smt;
        expr = { smt: `(select (array_elem ${expr.smt}) ${idxSmt})`, sort: this.intSort };
      } else if (this.match('.')) {
        const member = this.consume();
        if (!member || member.kind !== 'ident') throw new UnsupportedError('member access');
        if (member.text === 'length' && this.peek()?.text !== '(') {
          this.needsArrayLen = true;
          this.needsRef = true;
          expr = { smt: `(array_length ${expr.smt})`, sort: this.intSort };
        } else if (this.match('(')) {
          const args = this.parseArgList();
          const fnName = `pure_${member.text}_${args.length + 1}`;
          this.assumptions.add('pure method calls modeled as deterministic uninterpreted functions');
          const argSorts = [expr.sort, ...args.map((a) => a.sort)].map((s) => this.smtSortName(s)).join(' ');
          this.funDecls.set(fnName, `(declare-fun ${fnName} (${argSorts}) ${this.smtSortName(this.intSort)})`);
          expr = { smt: `(${fnName} ${expr.smt} ${args.map((a) => a.smt).join(' ')})`.replace(/\s+\)/, ')'), sort: this.intSort };
        } else {
          // Field access `obj.field` (or `EnumType.CONST`)
          if (this.enumDecls.has(expr.smt) && this.enumDecls.get(expr.smt)!.includes(member.text)) {
            expr = { smt: member.text, sort: `Enum:${expr.smt}` };
          } else {
            const fname = `${this.inOld ? 'old_' : ''}field_${member.text}`;
            const fieldSort = this.javaTypeToSort(this.ctx.fieldTypes?.[member.text]);
            this.needsRef = true;
            this.funDecls.set(fname, `(declare-fun ${fname} (Ref) ${this.smtSortName(fieldSort)})`);
            this.usedSymbols.add(fname);
            expr = { smt: `(${fname} ${expr.smt})`, sort: fieldSort };
          }
        }
      } else {
        break;
      }
    }
    return expr;
  }

  private parseArgList(): TranslatedExpr[] {
    const args: TranslatedExpr[] = [];
    if (this.match(')')) return args;
    do {
      args.push(this.parseEquiv());
    } while (this.match(','));
    if (!this.match(')')) throw new UnsupportedError('unclosed call arguments');
    return args;
  }

  private parseQuantifier(quant: '\\forall' | '\\exists'): TranslatedExpr {
    const typeTok = this.consume();
    if (!typeTok || typeTok.kind !== 'ident') throw new UnsupportedError('quantifier variable type');
    const varTok = this.consume();
    if (!varTok || varTok.kind !== 'ident') throw new UnsupportedError('quantifier variable name');
    if (!this.match(';')) throw new UnsupportedError('quantifier semicolon');
    const varSort = this.javaTypeToSort(typeTok.text);
    const prev = this.boundVars.get(varTok.text);
    this.boundVars.set(varTok.text, varSort);
    try {
      const first = this.parseEquiv();
      let body: TranslatedExpr;
      if (this.match(';')) {
        const second = this.parseEquiv();
        body = quant === '\\forall'
          ? { smt: `(=> ${first.smt} ${second.smt})`, sort: 'Bool' }
          : { smt: `(and ${first.smt} ${second.smt})`, sort: 'Bool' };
      } else {
        body = first;
      }
      if (!this.match(')')) throw new UnsupportedError('unclosed quantifier');
      const qWord = quant === '\\forall' ? 'forall' : 'exists';
      return { smt: `(${qWord} ((${varTok.text} ${this.smtSortName(varSort)})) ${body.smt})`, sort: 'Bool' };
    } finally {
      if (prev === undefined) this.boundVars.delete(varTok.text);
      else this.boundVars.set(varTok.text, prev);
    }
  }

  private parsePrimary(): TranslatedExpr {
    const tok = this.peek();
    if (!tok) throw new UnsupportedError('unexpected end of expression');

    if (tok.text === '(') {
      this.consume();
      const next = this.peek();
      if (next?.kind === 'special' && (next.text === '\\forall' || next.text === '\\exists')) {
        this.consume();
        return this.parseQuantifier(next.text as '\\forall' | '\\exists');
      }
      const inner = this.parseEquiv();
      if (!this.match(')')) throw new UnsupportedError('unclosed parenthesis');
      return inner;
    }

    if (tok.kind === 'special') {
      this.consume();
      if (tok.text === '\\result') {
        const sort = this.javaTypeToSort(this.ctx.returnType);
        this.constDecls.set('jml_result', `(declare-const jml_result ${this.smtSortName(sort)})`);
        this.usedSymbols.add('jml_result');
        return { smt: 'jml_result', sort };
      }
      if (tok.text === '\\old') {
        if (!this.match('(')) throw new UnsupportedError('\\old without parens');
        const prevOld = this.inOld;
        this.inOld = true;
        try {
          const inner = this.parseEquiv();
          if (!this.match(')')) throw new UnsupportedError('unclosed \\old');
          return inner;
        } finally {
          this.inOld = prevOld;
        }
      }
      throw new UnsupportedError(tok.text);
    }

    if (tok.kind === 'num') {
      this.consume();
      return { smt: this.intLiteral(tok.text), sort: this.intSort };
    }

    if (tok.kind === 'ident') {
      this.consume();
      if (tok.text === 'true' || tok.text === 'false') return { smt: tok.text, sort: 'Bool' };
      if (tok.text === 'null') { this.needsRef = true; this.needsNull = true; return { smt: 'null', sort: 'Ref' }; }
      if (tok.text === 'this') {
        this.needsRef = true;
        this.constDecls.set('this_ref', '(declare-const this_ref Ref)');
        return { smt: 'this_ref', sort: 'Ref' };
      }

      // Check EnumType.CONSTANT lookahead
      if (this.peek()?.text === '.' && this.enumDecls.has(tok.text)) {
        return { smt: tok.text, sort: `Enum:${tok.text}` };
      }

      // Bare enum constant lookup
      for (const [enumName, constants] of this.enumDecls) {
        if (constants.includes(tok.text)) return { smt: tok.text, sort: `Enum:${enumName}` };
      }

      // Unqualified pure method call
      if (this.match('(')) {
        const args = this.parseArgList();
        const fnName = `pure_${tok.text}_${args.length}`;
        this.assumptions.add('pure method calls modeled as deterministic uninterpreted functions');
        const argSorts = args.map((a) => this.smtSortName(a.sort)).join(' ');
        this.funDecls.set(fnName, `(declare-fun ${fnName} (${argSorts}) ${this.smtSortName(this.intSort)})`);
        return { smt: args.length ? `(${fnName} ${args.map((a) => a.smt).join(' ')})` : fnName, sort: this.intSort };
      }

      // Bound quantifier variable
      const boundSort = this.boundVars.get(tok.text);
      if (boundSort) return { smt: tok.text, sort: boundSort };

      // Field on `this` vs local/parameter variable
      if (this.ctx.fieldTypes && tok.text in this.ctx.fieldTypes) {
        const sort = this.javaTypeToSort(this.ctx.fieldTypes[tok.text]);
        const name = this.inOld ? `old_${tok.text}` : tok.text;
        this.constDecls.set(name, `(declare-const ${name} ${this.smtSortName(sort)})`);
        this.usedSymbols.add(name);
        return { smt: name, sort };
      }

      const paramSort = this.javaTypeToSort(this.ctx.paramTypes?.[tok.text]);
      const name = this.inOld && !(this.ctx.paramTypes && tok.text in this.ctx.paramTypes) ? `old_${tok.text}` : tok.text;
      this.constDecls.set(name, `(declare-const ${name} ${this.smtSortName(paramSort)})`);
      this.usedSymbols.add(name);
      return { smt: name, sort: paramSort };
    }

    throw new UnsupportedError(`unexpected token '${tok.text}'`);
  }

  buildHeader(): string[] {
    const lines: string[] = [];
    if (this.needsRef) lines.push('(declare-sort Ref 0)');
    if (this.needsNull) lines.push('(declare-const null Ref)');
    for (const [name, vals] of this.enumDecls) {
      if (vals.length > 0) lines.push(`(declare-datatypes ((${name} 0)) ((${vals.map((v) => `(${v})`).join(' ')})))`);
    }
    if (this.needsArrayLen) lines.push(`(declare-fun array_length (Ref) ${this.smtSortName(this.intSort)})`);
    if (this.needsArrayElem) lines.push(`(declare-fun array_elem (Ref) (Array ${this.smtSortName(this.intSort)} ${this.smtSortName(this.intSort)}))`);
    for (const decl of this.funDecls.values()) lines.push(decl);
    for (const decl of this.constDecls.values()) lines.push(decl);
    return lines;
  }
}

/**
 * Translate a single boolean JML implication obligation `antecedent ==> consequent` into an SMT-LIB2 refutation query:
 * asserts `(and antecedent (not consequent))`, checks sat; `unsat` means proved, `sat` yields a counterexample model.
 */
export function translateImplicationToSmt(
  antecedentJml: string,
  consequentJml: string,
  ctx: SmtSymbolContext,
): SmtTranslationResult {
  const combined = `(${antecedentJml}) && !(${consequentJml})`;
  const tokRes = tokenizeJml(combined);
  if (!tokRes.ok) return tokRes;

  const translator = new ExprTranslator(tokRes.tokens, ctx);
  try {
    const parsed = translator.parseRoot();
    if (parsed.sort !== 'Bool') return { ok: false, unsupported: `non-boolean top-level sort ${parsed.sort}` };
    const header = translator.buildHeader();
    const script = [
      '; Generated by OpenSpec Reader SMT-LIB2 translator',
      `(set-option :produce-models true)`,
      ...header,
      `(assert ${parsed.smt})`,
      '(check-sat)',
      '(get-model)',
    ].join('\n');
    const assumptions = [
      `arithmetic: ${ctx.arithmetic === 'bigint' ? 'mathematical Int' : '32/64-bit bit-vectors'}`,
      ...Array.from(translator.assumptions),
    ];
    return { ok: true, smtlib: script, assumptions, symbols: Array.from(translator.usedSymbols) };
  } catch (err) {
    if (err instanceof UnsupportedError) return { ok: false, unsupported: err.construct };
    return { ok: false, unsupported: err instanceof Error ? err.message : String(err) };
  }
}

/** Combine multiple `also` specification cases per JML semantics: pre = ∨ pre_i, post = ∧ (\old(pre_i) ==> post_i). */
export function combineJmlSpecCases(cases: readonly JmlSpecCase[]): { readonly pre: string; readonly post: string } {
  if (cases.length === 0) return { pre: 'true', post: 'true' };
  const preParts = cases.map((c) => (c.requires.length ? `(${c.requires.join(' && ')})` : 'true'));
  const postParts = cases.map((c) => {
    const p = c.requires.length ? c.requires.join(' && ') : 'true';
    const q = c.ensures.length ? c.ensures.join(' && ') : 'true';
    return p === 'true' ? `(${q})` : `(\\old(${p}) ==> (${q}))`;
  });
  return {
    pre: preParts.length === 1 ? preParts[0] : `(${preParts.join(' || ')})`,
    post: postParts.length === 1 ? postParts[0] : `(${postParts.join(' && ')})`,
  };
}

/** Build the standard refinement obligations for a method contract pair (pre + post, both directions). */
export function buildContractSmtObligations(
  baseCases: readonly JmlSpecCase[],
  targetCases: readonly JmlSpecCase[],
  ctx: SmtSymbolContext,
): {
  readonly preForward: SmtTranslationResult;  // pre_b ==> pre_t
  readonly preReverse: SmtTranslationResult;  // pre_t ==> pre_b
  readonly postForward: SmtTranslationResult; // pre_b && post_t ==> post_b
  readonly postReverse: SmtTranslationResult; // pre_t && post_b ==> post_t
} {
  const b = combineJmlSpecCases(baseCases);
  const t = combineJmlSpecCases(targetCases);
  return {
    preForward: translateImplicationToSmt(b.pre, t.pre, ctx),
    preReverse: translateImplicationToSmt(t.pre, b.pre, ctx),
    postForward: translateImplicationToSmt(`(${b.pre}) && (${t.post})`, b.post, ctx),
    postReverse: translateImplicationToSmt(`(${t.pre}) && (${b.post})`, t.post, ctx),
  };
}

/** Build refinement obligations for a guarded state-machine transition (`g_t ==> g_b` and `g_b ==> g_t`). */
export function buildGuardSmtObligations(
  baseGuard: string,
  targetGuard: string,
  ctx: SmtSymbolContext,
): {
  readonly noNewBehavior: SmtTranslationResult;  // g_t ==> g_b
  readonly noLostBehavior: SmtTranslationResult; // g_b ==> g_t
} {
  return {
    noNewBehavior: translateImplicationToSmt(targetGuard || 'true', baseGuard || 'true', ctx),
    noLostBehavior: translateImplicationToSmt(baseGuard || 'true', targetGuard || 'true', ctx),
  };
}
