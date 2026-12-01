import type { JavaBlock } from '../java-comments';
import type { JavaDefinition, JavaDocument } from '../java-document';
import { parseJmlContract } from '../jml';
import type { JmlSpecCase, JmlStructuredContract } from '../jml';
import type { JavaDeclarationMatch } from './java-diff';
import type {
  Anchor,
  Direction,
  EvidenceFlag,
  Facet,
  Impact,
  SemanticChange,
} from './types';

export interface JmlClauseDiffRow {
  readonly clauseKind: string;
  readonly op: '+' | '-' | '~';
  readonly before?: string;
  readonly after?: string;
  readonly direction: Direction;
  readonly impact: readonly Impact[];
  readonly evidence: readonly EvidenceFlag[];
}

export interface MethodContractVerdict {
  readonly owner: string;
  readonly status: 'refines' | 'breaks-callers' | 'unknown';
  readonly direction: Direction;
  readonly rows: readonly JmlClauseDiffRow[];
  readonly frameWarnings: readonly string[];
}

/** Collect all JML blocks owned by each declaration qualifiedName. */
function blocksByOwner(doc: JavaDocument | null): Map<string, JavaBlock[]> {
  const map = new Map<string, JavaBlock[]>();
  if (!doc) return map;
  for (const block of doc.blocks) {
    if (block.kind !== 'jml') continue;
    const owner = doc.blockOwners.get(block.from);
    const key = owner?.qualifiedName ?? '__file__';
    const list = map.get(key) ?? [];
    list.push(block);
    map.set(key, list);
  }
  return map;
}

/** Extract inline JML modifiers (e.g. `/*@ pure @*\/`, `@SkipEsc`) appearing on a declaration header. */
function inlineModifiersFor(doc: JavaDocument | null, decl: JavaDefinition): { modifiers: string[]; hasSkipEscAnnotation: boolean } {
  if (!doc) return { modifiers: [], hasSkipEscAnnotation: false };
  const slice = doc.codeSource.slice(decl.rangeFrom, Math.min(decl.rangeTo, decl.rangeFrom + 600));
  const modifiers: string[] = [];
  for (const m of slice.matchAll(/\/\*@\s*([a-z_]+(?:\s+[a-z_]+)*)\s*@\*\//gi)) {
    for (const word of m[1].trim().split(/\s+/)) modifiers.push(word.toLowerCase());
  }
  const hasSkipEscAnnotation = /@SkipEsc\b/.test(slice);
  if (hasSkipEscAnnotation) modifiers.push('skipesc');
  return { modifiers, hasSkipEscAnnotation };
}

/**
 * Compare JML `assignable` location frames:
 * `\nothing` ⊂ specific locations ⊂ `\everything`.
 */
export function compareAssignableFrame(baseLocations: readonly string[], targetLocations: readonly string[]): Direction {
  const norm = (locs: readonly string[]): Set<string> => {
    const s = new Set(locs.map((l) => l.trim()).filter(Boolean));
    if (s.size === 0 || s.has('\\everything')) return new Set(['\\everything']);
    if (s.has('\\nothing') && s.size === 1) return new Set(['\\nothing']);
    s.delete('\\nothing');
    return s;
  };
  const b = norm(baseLocations);
  const t = norm(targetLocations);

  const eq = b.size === t.size && Array.from(b).every((x) => t.has(x));
  if (eq) return 'equivalent';
  if (b.has('\\everything')) return 'stronger'; // target narrowed from \everything
  if (t.has('\\everything')) return 'weaker';   // target widened to \everything
  if (t.has('\\nothing')) return 'stronger';    // target narrowed to \nothing
  if (b.has('\\nothing')) return 'weaker';      // target widened from \nothing

  const bSubsetT = Array.from(b).every((x) => t.has(x));
  const tSubsetB = Array.from(t).every((x) => b.has(x));
  if (tSubsetB && !bSubsetT) return 'stronger'; // fewer modified locations = stronger frame guarantee
  if (bSubsetT && !tSubsetB) return 'weaker';   // more modified locations = weaker frame guarantee
  return 'incomparable';
}

/**
 * Compare conjunct sets monotonically:
 * - For `requires` (precondition): adding conjunct => stronger precondition (`breaks-callers`, `property-weakened`);
 *   removing conjunct => weaker precondition (`new-proof-obligation`).
 * - For `ensures` (postcondition): adding conjunct => stronger postcondition (`new-proof-obligation`);
 *   removing conjunct => weaker postcondition (`breaks-callers`, `property-weakened`).
 */
export function diffConjunctLists(
  clauseKind: 'requires' | 'ensures' | 'invariant',
  baseList: readonly string[],
  targetList: readonly string[],
): { readonly rows: JmlClauseDiffRow[]; readonly direction: Direction; readonly impacts: Impact[]; readonly evidence: EvidenceFlag[] } {
  // Treat explicit single `true` as empty conjunct set for monotonicity
  const clean = (list: readonly string[]): string[] =>
    Array.from(new Set(list.map((c) => c.trim()).filter((c) => c && c !== 'true')));
  const b = clean(baseList);
  const t = clean(targetList);
  const bSet = new Set(b);
  const tSet = new Set(t);

  const added = t.filter((c) => !bSet.has(c));
  const removed = b.filter((c) => !tSet.has(c));
  const rows: JmlClauseDiffRow[] = [];
  const impacts = new Set<Impact>();
  const evidence = new Set<EvidenceFlag>();

  if (added.length === 0 && removed.length === 0) {
    return { rows: [], direction: 'equivalent', impacts: [], evidence: [] };
  }

  // Purely added conjuncts (superset)
  if (added.length > 0 && removed.length === 0) {
    for (const c of added) {
      if (clauseKind === 'requires') {
        rows.push({ clauseKind, op: '+', after: c, direction: 'stronger', impact: ['breaks-callers'], evidence: ['property-weakened'] });
        impacts.add('breaks-callers');
        evidence.add('property-weakened');
      } else if (clauseKind === 'ensures') {
        rows.push({ clauseKind, op: '+', after: c, direction: 'stronger', impact: ['new-proof-obligation'], evidence: [] });
        impacts.add('new-proof-obligation');
      } else {
        rows.push({ clauseKind, op: '+', after: c, direction: 'stronger', impact: ['new-proof-obligation'], evidence: [] });
        impacts.add('new-proof-obligation');
      }
    }
    return { rows, direction: 'stronger', impacts: Array.from(impacts), evidence: Array.from(evidence) };
  }

  // Purely removed conjuncts (subset)
  if (removed.length > 0 && added.length === 0) {
    for (const c of removed) {
      if (clauseKind === 'requires') {
        rows.push({ clauseKind, op: '-', before: c, direction: 'weaker', impact: ['new-proof-obligation'], evidence: [] });
        impacts.add('new-proof-obligation');
      } else if (clauseKind === 'ensures') {
        rows.push({ clauseKind, op: '-', before: c, direction: 'weaker', impact: ['breaks-callers'], evidence: ['property-weakened'] });
        impacts.add('breaks-callers');
        evidence.add('property-weakened');
      } else {
        rows.push({ clauseKind, op: '-', before: c, direction: 'weaker', impact: [], evidence: ['property-weakened'] });
        evidence.add('property-weakened');
      }
    }
    return { rows, direction: 'weaker', impacts: Array.from(impacts), evidence: Array.from(evidence) };
  }

  // Both added and removed: conjuncts modified in place -> `unknown` until Phase 8 solver
  const paired = Math.min(removed.length, added.length);
  for (let i = 0; i < paired; i++) {
    rows.push({ clauseKind, op: '~', before: removed[i], after: added[i], direction: 'unknown', impact: [], evidence: [] });
  }
  for (let i = paired; i < removed.length; i++) {
    rows.push({ clauseKind, op: '-', before: removed[i], direction: 'unknown', impact: [], evidence: [] });
  }
  for (let i = paired; i < added.length; i++) {
    rows.push({ clauseKind, op: '+', after: added[i], direction: 'unknown', impact: [], evidence: [] });
  }
  return { rows, direction: 'unknown', impacts: [], evidence: [] };
}

/**
 * Heuristic check: find fields directly assigned in a method body (`f = ...`, `this.f = ...`, `f++`, `f += ...`)
 * that are not covered by the method's `assignable` clause. Does not infer effects through calls.
 */
export function detectUncoveredFieldWrites(
  methodBody: string,
  classFieldNames: ReadonlySet<string>,
  assignableLocations: readonly string[],
): string[] {
  if (!classFieldNames.size) return [];
  if (assignableLocations.includes('\\everything')) return [];
  const covered = new Set<string>();
  for (const loc of assignableLocations) {
    if (loc === '\\nothing') continue;
    const clean = loc.replace(/^this\./, '').replace(/\[.*\]$/, '').trim();
    if (clean === '*' || clean === 'this.*') return [];
    covered.add(clean);
  }
  // Strip comments and strings before scanning direct assignments
  const stripped = methodBody
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const uncovered = new Set<string>();
  const assignRe = /(?:^|[^\w.])(?:this\.)?([A-Za-z_$][\w$]*)\s*(?:(?:\+\+|--)|(?:[+\-*/%&|^]|<<|>>|>>>)?=(?!=))/gm;
  for (const m of stripped.matchAll(assignRe)) {
    const name = m[1];
    if (classFieldNames.has(name) && !covered.has(name)) uncovered.add(name);
  }
  const preIncRe = /(?:\+\+|--)\s*(?:this\.)?([A-Za-z_$][\w$]*)/gm;
  for (const m of stripped.matchAll(preIncRe)) {
    const name = m[1];
    if (classFieldNames.has(name) && !covered.has(name)) uncovered.add(name);
  }
  return Array.from(uncovered).sort();
}

/** Combine precondition, postcondition, and frame directions into a Liskov-Wing refinement verdict. */
function liskovWingVerdict(preDir: Direction, postDir: Direction, frameDir: Direction): 'refines' | 'breaks-callers' | 'unknown' {
  // Breaking conditions: stronger precondition OR weaker postcondition OR weaker frame
  if (preDir === 'stronger' || postDir === 'weaker' || frameDir === 'weaker') return 'breaks-callers';
  if (preDir === 'incomparable' || postDir === 'incomparable' || frameDir === 'incomparable') return 'unknown';
  if (preDir === 'unknown' || postDir === 'unknown' || frameDir === 'unknown') return 'unknown';
  // Refines if pre is weaker/eq AND post is stronger/eq AND frame is stronger/eq
  const preOk = preDir === 'weaker' || preDir === 'equivalent';
  const postOk = postDir === 'stronger' || postDir === 'equivalent';
  const frameOk = frameDir === 'stronger' || frameDir === 'equivalent';
  if (preOk && postOk && frameOk) return 'refines';
  return 'unknown';
}

function diffSpecCase(
  baseCase: JmlSpecCase,
  targetCase: JmlSpecCase,
): {
  readonly rows: JmlClauseDiffRow[];
  readonly preDir: Direction;
  readonly postDir: Direction;
  readonly frameDir: Direction;
  readonly impacts: Impact[];
  readonly evidence: EvidenceFlag[];
} {
  const pre = diffConjunctLists('requires', baseCase.requires, targetCase.requires);
  const post = diffConjunctLists('ensures', baseCase.ensures, targetCase.ensures);
  const frameDir = compareAssignableFrame(baseCase.assignable, targetCase.assignable);
  const rows: JmlClauseDiffRow[] = [...pre.rows, ...post.rows];
  const impacts = new Set<Impact>([...pre.impacts, ...post.impacts]);
  const evidence = new Set<EvidenceFlag>([...pre.evidence, ...post.evidence]);

  if (frameDir !== 'equivalent') {
    const frameImpact: Impact[] = frameDir === 'weaker' ? ['breaks-callers'] : frameDir === 'stronger' ? ['new-proof-obligation'] : [];
    for (const imp of frameImpact) impacts.add(imp);
    rows.push({
      clauseKind: 'assignable',
      op: '~',
      before: baseCase.assignable.join(', '),
      after: targetCase.assignable.join(', '),
      direction: frameDir,
      impact: frameImpact,
      evidence: [],
    });
  }

  // Signals / diverges / accessible changes
  const checkSimpleList = (name: string, bArr: readonly string[], tArr: readonly string[]): void => {
    const bs = bArr.join('; ');
    const ts = tArr.join('; ');
    if (bs !== ts) {
      rows.push({ clauseKind: name, op: !bs ? '+' : !ts ? '-' : '~', before: bs || undefined, after: ts || undefined, direction: 'unknown', impact: [], evidence: [] });
    }
  };
  checkSimpleList('signals', baseCase.signals, targetCase.signals);
  checkSimpleList('signals_only', baseCase.signalsOnly, targetCase.signalsOnly);
  checkSimpleList('accessible', baseCase.accessible, targetCase.accessible);
  checkSimpleList('diverges', baseCase.diverges, targetCase.diverges);

  return { rows, preDir: pre.direction, postDir: post.direction, frameDir, impacts: Array.from(impacts), evidence: Array.from(evidence) };
}

/** Compute JML contract-strength changes across all matched, added, and removed Java declarations. */
export function diffJmlContracts(
  path: string,
  baseDoc: JavaDocument | null,
  targetDoc: JavaDocument | null,
  declMatches: readonly JavaDeclarationMatch[],
): { readonly changes: SemanticChange[]; readonly methodVerdicts: MethodContractVerdict[] } {
  const baseBlocks = blocksByOwner(baseDoc);
  const targetBlocks = blocksByOwner(targetDoc);
  const changes: SemanticChange[] = [];
  const methodVerdicts: MethodContractVerdict[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  // Index class field names in target for frame heuristic
  const fieldsByType = new Map<string, Set<string>>();
  if (targetDoc) {
    for (const d of targetDoc.declarations) {
      if (d.kind === 'field' || d.kind === 'model-field' || d.kind === 'ghost-field') {
        const ownerType = d.qualifiedName.includes('.') ? d.qualifiedName.slice(0, d.qualifiedName.lastIndexOf('.')) : '';
        const set = fieldsByType.get(ownerType) ?? new Set<string>();
        set.add(d.name);
        fieldsByType.set(ownerType, set);
      }
    }
  }

  const compareContractPair = (
    ownerKey: string,
    ownerKind: string,
    baseDecl: JavaDefinition | null,
    targetDecl: JavaDefinition | null,
    bList: readonly JavaBlock[],
    tList: readonly JavaBlock[],
  ): void => {
    const bInline = baseDecl ? inlineModifiersFor(baseDoc, baseDecl) : { modifiers: [], hasSkipEscAnnotation: false };
    const tInline = targetDecl ? inlineModifiersFor(targetDoc, targetDecl) : { modifiers: [], hasSkipEscAnnotation: false };
    if (bList.length === 0 && tList.length === 0 && bInline.modifiers.length === 0 && tInline.modifiers.length === 0) return;

    const bContract: JmlStructuredContract = parseJmlContract(bList.map((b) => b.body), bInline.modifiers);
    const tContract: JmlStructuredContract = parseJmlContract(tList.map((b) => b.body), tInline.modifiers);

    const anchors: Anchor[] = [];
    if (bList[0]) anchors.push({ side: 'base', path, from: bList[0].from, to: bList[bList.length - 1].to, line: bList[0].line });
    else if (baseDecl) anchors.push({ side: 'base', path, from: baseDecl.rangeFrom, to: baseDecl.rangeTo, line: baseDecl.line });
    if (tList[0]) anchors.push({ side: 'target', path, from: tList[0].from, to: tList[tList.length - 1].to, line: tList[0].line });
    else if (targetDecl) anchors.push({ side: 'target', path, from: targetDecl.rangeFrom, to: targetDecl.rangeTo, line: targetDecl.line });

    const rows: JmlClauseDiffRow[] = [];
    const impacts = new Set<Impact>();
    const evidence = new Set<EvidenceFlag>();
    const facets: Facet[] = [];

    // 1. Modifiers: pure, skipesc / @SkipEsc
    if (bContract.pure && !tContract.pure) {
      rows.push({ clauseKind: 'pure', op: '-', before: 'pure', direction: 'weaker', impact: ['breaks-callers'], evidence: ['property-weakened'] });
      impacts.add('breaks-callers');
      evidence.add('property-weakened');
      facets.push({ name: 'modifier', before: 'pure', after: 'impure' });
    } else if (!bContract.pure && tContract.pure) {
      rows.push({ clauseKind: 'pure', op: '+', after: 'pure', direction: 'stronger', impact: ['new-proof-obligation'], evidence: [] });
      impacts.add('new-proof-obligation');
      facets.push({ name: 'modifier', before: 'impure', after: 'pure' });
    }
    if (!bContract.skipEsc && tContract.skipEsc) {
      rows.push({ clauseKind: 'skipesc', op: '+', after: 'skipesc', direction: 'unknown', impact: [], evidence: ['obligation-skipped'] });
      evidence.add('obligation-skipped');
      facets.push({ name: 'skipesc', after: 'added' });
    }

    // 2. Class-level invariants & axioms
    const invDiff = diffConjunctLists('invariant', bContract.classClauses.invariants, tContract.classClauses.invariants);
    rows.push(...invDiff.rows);
    for (const i of invDiff.impacts) impacts.add(i);
    for (const e of invDiff.evidence) evidence.add(e);

    const bAxioms = new Set(bContract.classClauses.axioms);
    for (const ax of tContract.classClauses.axioms) {
      if (!bAxioms.has(ax)) {
        rows.push({ clauseKind: 'axiom', op: '+', after: ax, direction: 'unknown', impact: [], evidence: ['assumption-added'] });
        evidence.add('assumption-added');
        facets.push({ name: 'axiom', after: ax });
      }
    }

    // 3. Statements: assume added -> assumption-added; assert removed -> assertion-removed
    const bAssumes = new Set(bContract.statements.assumes);
    for (const as of tContract.statements.assumes) {
      if (!bAssumes.has(as)) {
        rows.push({ clauseKind: 'assume', op: '+', after: as, direction: 'unknown', impact: [], evidence: ['assumption-added'] });
        evidence.add('assumption-added');
        facets.push({ name: 'assume', after: as });
      }
    }
    const tAsserts = new Set(tContract.statements.asserts);
    for (const as of bContract.statements.asserts) {
      if (!tAsserts.has(as)) {
        rows.push({ clauseKind: 'assert', op: '-', before: as, direction: 'weaker', impact: [], evidence: ['assertion-removed'] });
        evidence.add('assertion-removed');
        facets.push({ name: 'jml-assert', before: as });
      }
    }

    // 4. Loop clauses: loop_invariant / decreases changed -> unknown + new-proof-obligation
    if (bContract.loopClauses.loopInvariants.join('&&') !== tContract.loopClauses.loopInvariants.join('&&')) {
      rows.push({
        clauseKind: 'loop_invariant', op: '~',
        before: bContract.loopClauses.loopInvariants.join(' && ') || undefined,
        after: tContract.loopClauses.loopInvariants.join(' && ') || undefined,
        direction: 'unknown', impact: ['new-proof-obligation'], evidence: [],
      });
      impacts.add('new-proof-obligation');
    }
    if (bContract.loopClauses.decreases.join(',') !== tContract.loopClauses.decreases.join(',')) {
      rows.push({
        clauseKind: 'decreases', op: '~',
        before: bContract.loopClauses.decreases.join(', ') || undefined,
        after: tContract.loopClauses.decreases.join(', ') || undefined,
        direction: 'unknown', impact: ['new-proof-obligation'], evidence: [],
      });
      impacts.add('new-proof-obligation');
    }

    // 5. Method specification cases (paired by index / behavior)
    let overallMethodStatus: 'refines' | 'breaks-callers' | 'unknown' | null = null;
    let overallDir: Direction = invDiff.direction;
    const maxCases = Math.max(bContract.cases.length, tContract.cases.length);
    const emptyDefaultCase: JmlSpecCase = {
      behavior: 'default', visibility: null, requires: ['true'], ensures: [],
      assignable: [bContract.pure ? '\\nothing' : '\\everything'],
      accessible: [], signals: [], signalsOnly: [], diverges: [], measuredBy: [], when: [], rawClauses: [],
    };
    const emptyTargetCase: JmlSpecCase = {
      ...emptyDefaultCase,
      assignable: [tContract.pure ? '\\nothing' : '\\everything'],
    };

    for (let i = 0; i < maxCases; i++) {
      const bc = bContract.cases[i] ?? emptyDefaultCase;
      const tc = tContract.cases[i] ?? emptyTargetCase;
      const caseDiff = diffSpecCase(bc, tc);
      if (caseDiff.rows.length > 0) {
        rows.push(...caseDiff.rows);
        for (const imp of caseDiff.impacts) impacts.add(imp);
        for (const ev of caseDiff.evidence) evidence.add(ev);
        const lw = liskovWingVerdict(caseDiff.preDir, caseDiff.postDir, caseDiff.frameDir);
        if (overallMethodStatus === null) overallMethodStatus = lw;
        else if (lw === 'breaks-callers') overallMethodStatus = 'breaks-callers';
        else if (lw === 'unknown' && overallMethodStatus === 'refines') overallMethodStatus = 'unknown';

        // Overall direction summary
        if (lw === 'breaks-callers') overallDir = 'weaker';
        else if (lw === 'refines' && (caseDiff.preDir === 'weaker' || caseDiff.postDir === 'stronger' || caseDiff.frameDir === 'stronger')) {
          overallDir = 'stronger';
        } else {
          overallDir = 'unknown';
        }
      }
    }

    // 6. Frame heuristic on target method body
    const frameWarnings: string[] = [];
    if (targetDoc && targetDecl && (ownerKind === 'method' || ownerKind === 'constructor') && tContract.cases.length > 0) {
      const ownerType = ownerKey.includes('.') ? ownerKey.slice(0, ownerKey.lastIndexOf('.')) : '';
      const classFields = fieldsByType.get(ownerType) ?? new Set<string>();
      const body = targetDoc.codeSource.slice(targetDecl.rangeFrom, targetDecl.rangeTo);
      const assignableUnion = Array.from(new Set(tContract.cases.flatMap((c) => c.assignable)));
      const uncovered = detectUncoveredFieldWrites(body, classFields, assignableUnion);
      for (const field of uncovered) {
        const msg = `Direct write to field \`${field}\` is not covered by assignable (${assignableUnion.join(', ')})`;
        frameWarnings.push(msg);
        facets.push({ name: 'frame-heuristic', after: msg });
      }
    }

    if (rows.length === 0 && frameWarnings.length === 0) return;

    if (bContract.pure && !tContract.pure) {
      overallMethodStatus = 'breaks-callers';
      overallDir = 'weaker';
    }

    const childIds: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const cid = nextId('jml-clause');
      childIds.push(cid);
      changes.push({
        id: cid,
        entity: 'jml-clause',
        key: `${ownerKey}:${r.clauseKind}:${i}`,
        label: `${r.op} ${r.clauseKind}: ${r.after ?? r.before ?? ''}`,
        kind: r.op === '+' ? 'added' : r.op === '-' ? 'removed' : 'modified',
        match: 'key',
        anchors,
        facets: [{ name: r.clauseKind, ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}) }],
        verdict: { direction: r.direction, impact: r.impact, basis: 'syntactic', assumptions: [] },
        evidence: r.evidence,
        children: [],
      });
    }

    const verdictStatus = overallMethodStatus ?? (overallDir === 'stronger' ? 'refines' : overallDir === 'weaker' ? 'breaks-callers' : 'unknown');
    methodVerdicts.push({ owner: ownerKey, status: verdictStatus, direction: overallDir, rows, frameWarnings });

    changes.push({
      id: nextId('jml-case'),
      entity: 'jml-case',
      key: `jml:${ownerKey}`,
      label: `JML contract · ${ownerKey} (${verdictStatus})`,
      kind: bList.length === 0 ? 'added' : tList.length === 0 ? 'removed' : 'modified',
      match: 'key',
      anchors,
      facets: [
        ...facets,
        ...rows.slice(0, 12).map((r) => ({ name: r.clauseKind, ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}) })),
      ],
      verdict: {
        direction: overallDir,
        impact: Array.from(impacts),
        basis: 'syntactic',
        assumptions: frameWarnings.length ? ['frame heuristic inspects direct field writes only'] : [],
      },
      evidence: Array.from(evidence),
      children: childIds,
    });
  };

  // Matched declarations
  const visitedBase = new Set<string>();
  const visitedTarget = new Set<string>();
  for (const m of declMatches) {
    visitedBase.add(m.base.qualifiedName);
    visitedTarget.add(m.target.qualifiedName);
    compareContractPair(
      m.target.qualifiedName,
      m.target.kind,
      m.base,
      m.target,
      baseBlocks.get(m.base.qualifiedName) ?? [],
      targetBlocks.get(m.target.qualifiedName) ?? [],
    );
  }
  // File-level JML blocks
  compareContractPair('__file__', 'file', null, null, baseBlocks.get('__file__') ?? [], targetBlocks.get('__file__') ?? []);

  // Added / removed declarations that carry JML
  if (targetDoc) {
    for (const td of targetDoc.declarations) {
      if (visitedTarget.has(td.qualifiedName)) continue;
      compareContractPair(td.qualifiedName, td.kind, null, td, [], targetBlocks.get(td.qualifiedName) ?? []);
    }
  }
  if (baseDoc) {
    for (const bd of baseDoc.declarations) {
      if (visitedBase.has(bd.qualifiedName)) continue;
      compareContractPair(bd.qualifiedName, bd.kind, bd, null, baseBlocks.get(bd.qualifiedName) ?? [], []);
    }
  }

  return { changes, methodVerdicts };
}
