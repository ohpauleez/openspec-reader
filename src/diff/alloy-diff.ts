import { formatAlloyScope, parseAlloyDocument } from '../alloy-document';
import type { AlloyCommandScope, AlloyDefinition, AlloyDocument, AlloyField, AlloyMultiplicity, DefinitionKind } from '../alloy-document';
import type {
  Anchor,
  Direction,
  EvidenceFlag,
  Facet,
  FileDiffResult,
  Impact,
  MatchProvenance,
  SemanticChange,
} from './types';

function entityForKind(kind: DefinitionKind): string {
  switch (kind) {
    case 'sig': case 'enum': return 'alloy-sig';
    case 'fact': return 'alloy-fact';
    case 'pred': case 'fun': return 'alloy-pred';
    case 'assert': return 'alloy-assert';
    case 'run': case 'check': return 'alloy-command';
    default: return `alloy-${kind}`;
  }
}

function declKey(d: AlloyDefinition, anonOrdinal: number): string {
  if (d.name) return `${d.kind}:${d.name}`;
  if ((d.kind === 'run' || d.kind === 'check') && d.commandTarget) return `${d.kind}:target:${d.commandTarget}`;
  return `${d.kind}:anon:${anonOrdinal}`;
}

function tokensEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function tokenSimilarity(a: readonly string[], b: readonly string[]): number {
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  const counts = new Map<string, number>();
  for (const t of a) counts.set(t, (counts.get(t) ?? 0) + 1);
  let shared = 0;
  for (const t of b) {
    const c = counts.get(t) ?? 0;
    if (c > 0) { shared++; counts.set(t, c - 1); }
  }
  return (2 * shared) / (a.length + b.length);
}

/**
 * Multiplicity lattice: `one` ⊂ `lone`, `one` ⊂ `some`, both ⊂ unconstrained (null / `set`).
 * Returns 'stronger' if target is strictly more restrictive than base, 'weaker' if less restrictive.
 */
export function compareMultiplicity(base: AlloyMultiplicity | string | null, target: AlloyMultiplicity | string | null): Direction {
  const norm = (m: string | null): string => (!m || m === 'set' ? 'set' : m);
  const b = norm(base);
  const t = norm(target);
  if (b === t) return 'equivalent';
  if (t === 'one' && (b === 'lone' || b === 'some' || b === 'set')) return 'stronger';
  if (b === 'one' && (t === 'lone' || t === 'some' || t === 'set')) return 'weaker';
  if ((t === 'lone' || t === 'some') && b === 'set') return 'stronger';
  if ((b === 'lone' || b === 'some') && t === 'set') return 'weaker';
  return 'incomparable';
}

/** Compare two parsed Alloy command scopes to detect bound reduction (`bound-reduced`) or strengthening. */
export function compareScopes(base: AlloyCommandScope | null | undefined, target: AlloyCommandScope | null | undefined): {
  readonly reduced: boolean;
  readonly increased: boolean;
  readonly changed: boolean;
  readonly summaryBefore: string;
  readonly summaryAfter: string;
} {
  const bStr = base ? formatAlloyScope(base) : 'default (3)';
  const tStr = target ? formatAlloyScope(target) : 'default (3)';
  if (bStr === tStr) return { reduced: false, increased: false, changed: false, summaryBefore: bStr, summaryAfter: tStr };

  const bOverall = base?.overall ?? 3;
  const tOverall = target?.overall ?? 3;
  let reduced = tOverall < bOverall;
  let increased = tOverall > bOverall;

  const bMap = new Map((base?.entries ?? []).map((e) => [e.name, e]));
  const tMap = new Map((target?.entries ?? []).map((e) => [e.name, e]));
  const names = new Set([...bMap.keys(), ...tMap.keys()]);
  for (const name of names) {
    const be = bMap.get(name);
    const te = tMap.get(name);
    const bCount = be ? (be.maxSteps ?? be.count) : (name === 'steps' ? 10 : bOverall);
    const tCount = te ? (te.maxSteps ?? te.count) : (name === 'steps' ? 10 : tOverall);
    if (tCount < bCount) reduced = true;
    if (tCount > bCount) increased = true;
  }
  return { reduced, increased, changed: true, summaryBefore: bStr, summaryAfter: tStr };
}

function combineDirections(dirs: readonly Direction[]): Direction {
  const active = Array.from(new Set(dirs.filter((d) => d !== 'equivalent')));
  if (active.length === 0) return 'equivalent';
  if (active.length === 1) return active[0];
  if (active.includes('incomparable') || (active.includes('stronger') && active.includes('weaker'))) return 'incomparable';
  return 'unknown';
}

function alloyInventory(doc: AlloyDocument, verb: 'new' | 'deleted'): string {
  const sigs = doc.definitions.filter((d) => d.kind === 'sig' || d.kind === 'enum').length;
  const facts = doc.definitions.filter((d) => d.kind === 'fact').length;
  const preds = doc.definitions.filter((d) => d.kind === 'pred' || d.kind === 'fun').length;
  const checks = doc.definitions.filter((d) => d.kind === 'check').length;
  const runs = doc.definitions.filter((d) => d.kind === 'run').length;
  const parts: string[] = [];
  if (sigs) parts.push(`${sigs} sig${sigs === 1 ? '' : 's'}`);
  if (facts) parts.push(`${facts} fact${facts === 1 ? '' : 's'}`);
  if (preds) parts.push(`${preds} pred/fun`);
  if (checks) parts.push(`${checks} check${checks === 1 ? '' : 's'}`);
  if (runs) parts.push(`${runs} run${runs === 1 ? '' : 's'}`);
  return `${verb} Alloy model: ${parts.join(', ') || 'empty model'}`;
}

function lisIndices(arr: readonly number[]): Set<number> {
  const tails: number[] = [];
  const tailIdx: number[] = [];
  const prev = new Int32Array(arr.length).fill(-1);
  for (let i = 0; i < arr.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tails[mid] < arr[i]) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = arr[i];
    tailIdx[lo] = i;
    if (lo > 0) prev[i] = tailIdx[lo - 1];
  }
  const out = new Set<number>();
  let cur = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1;
  while (cur >= 0) { out.add(cur); cur = prev[cur]; }
  return out;
}

/** Pure, deterministic Alloy structural differ with complete coverage invariant. */
export function diffAlloyDocuments(
  path: string,
  baseSource: string | undefined,
  targetSource: string | undefined,
): FileDiffResult {
  const baseNorm = baseSource !== undefined ? baseSource.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : undefined;
  const targetNorm = targetSource !== undefined ? targetSource.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : undefined;
  if (baseNorm === targetNorm) return { path, differ: 'alloy', changes: [] };

  const url = `file:///${path.replace(/^\/+/, '')}`;
  const baseDoc = baseNorm !== undefined ? parseAlloyDocument(baseNorm, url) : null;
  const targetDoc = targetNorm !== undefined ? parseAlloyDocument(targetNorm, url) : null;

  const baseDefs = baseDoc?.definitions ?? [];
  const targetDefs = targetDoc?.definitions ?? [];
  const changes: SemanticChange[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  // Build keys for exact matching
  const makeKeys = (defs: readonly AlloyDefinition[]): Map<AlloyDefinition, string> => {
    const anonCount = new Map<string, number>();
    const map = new Map<AlloyDefinition, string>();
    for (const d of defs) {
      const c = (anonCount.get(d.kind) ?? 0) + 1;
      if (!d.name) anonCount.set(d.kind, c);
      map.set(d, declKey(d, c));
    }
    return map;
  };
  const baseKeys = makeKeys(baseDefs);
  const targetKeys = makeKeys(targetDefs);

  interface DeclMatch {
    readonly base: AlloyDefinition;
    readonly target: AlloyDefinition;
    readonly baseIdx: number;
    readonly targetIdx: number;
    readonly provenance: MatchProvenance;
  }
  const matches: DeclMatch[] = [];
  const matchedBase = new Set<AlloyDefinition>();
  const matchedTarget = new Set<AlloyDefinition>();

  // Pass 1: exact key match
  for (let bi = 0; bi < baseDefs.length; bi++) {
    const bd = baseDefs[bi];
    const bKey = baseKeys.get(bd)!;
    const ti = targetDefs.findIndex((td) => !matchedTarget.has(td) && targetKeys.get(td) === bKey);
    if (ti >= 0) {
      matchedBase.add(bd);
      matchedTarget.add(targetDefs[ti]);
      matches.push({ base: bd, target: targetDefs[ti], baseIdx: bi, targetIdx: ti, provenance: 'key' });
    }
  }

  // Pass 2: tentative similarity match among unmatched declarations of the same kind
  const simCandidates: { bi: number; ti: number; score: number }[] = [];
  for (let bi = 0; bi < baseDefs.length; bi++) {
    const bd = baseDefs[bi];
    if (matchedBase.has(bd)) continue;
    for (let ti = 0; ti < targetDefs.length; ti++) {
      const td = targetDefs[ti];
      if (matchedTarget.has(td) || bd.kind !== td.kind) continue;
      const score = tokenSimilarity(bd.tokens, td.tokens);
      if (score >= 0.5) simCandidates.push({ bi, ti, score });
    }
  }
  simCandidates.sort((a, b) => b.score - a.score);
  for (const { bi, ti } of simCandidates) {
    if (matchedBase.has(baseDefs[bi]) || matchedTarget.has(targetDefs[ti])) continue;
    matchedBase.add(baseDefs[bi]);
    matchedTarget.add(targetDefs[ti]);
    matches.push({ base: baseDefs[bi], target: targetDefs[ti], baseIdx: bi, targetIdx: ti, provenance: 'tentative' });
  }

  // Detect reordered top-level declarations via LIS
  const byBase = matches.slice().sort((a, b) => a.baseIdx - b.baseIdx);
  const movedSet = new Set<DeclMatch>();
  if (byBase.length > 1) {
    const keep = lisIndices(byBase.map((m) => m.targetIdx));
    for (let i = 0; i < byBase.length; i++) if (!keep.has(i)) movedSet.add(byBase[i]);
  }

  // Classify matched declarations
  for (const match of matches) {
    const { base: b, target: t, provenance } = match;
    const rawBase = baseNorm!.slice(b.rangeFrom, b.rangeTo);
    const rawTarget = targetNorm!.slice(t.rangeFrom, t.rangeTo);
    const tokEq = tokensEqual(b.tokens, t.tokens);
    const moved = movedSet.has(match);
    if (rawBase === rawTarget && !moved) continue;

    const entity = entityForKind(t.kind);
    const key = targetKeys.get(t)!;
    const anchors: Anchor[] = [
      { side: 'base', path, from: b.rangeFrom, to: b.rangeTo, line: b.line },
      { side: 'target', path, from: t.rangeFrom, to: t.rangeTo, line: t.line },
    ];

    if (tokEq) {
      changes.push({
        id: nextId(entity),
        entity,
        key,
        label: t.title,
        kind: moved ? 'moved' : 'reformatted',
        match: provenance,
        anchors,
        facets: [],
        verdict: { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: [] },
        evidence: [],
        children: [],
      });
      continue;
    }

    const facets: Facet[] = [];
    const directions: Direction[] = [];
    const impacts: Impact[] = [];
    const evidence: EvidenceFlag[] = [];
    const children: string[] = [];

    if (b.name !== t.name) facets.push({ name: 'name', before: b.name ?? '', after: t.name ?? '' });

    if (t.kind === 'sig' && b.modifiers && t.modifiers) {
      if (b.modifiers.multiplicity !== t.modifiers.multiplicity) {
        const dir = compareMultiplicity(b.modifiers.multiplicity, t.modifiers.multiplicity);
        directions.push(dir);
        if (dir === 'stronger') impacts.push('fewer-instances');
        if (dir === 'weaker') impacts.push('more-instances');
        facets.push({ name: 'multiplicity', before: b.modifiers.multiplicity ?? 'set', after: t.modifiers.multiplicity ?? 'set' });
      }
      if (b.modifiers.abstract !== t.modifiers.abstract) {
        directions.push(t.modifiers.abstract ? 'stronger' : 'weaker');
        impacts.push(t.modifiers.abstract ? 'fewer-instances' : 'more-instances');
        facets.push({ name: 'abstract', before: String(b.modifiers.abstract), after: String(t.modifiers.abstract) });
      }
      if (b.modifiers.mutable !== t.modifiers.mutable) {
        impacts.push(t.modifiers.mutable ? 'more-behaviors' : 'fewer-behaviors');
        directions.push(t.modifiers.mutable ? 'weaker' : 'stronger');
        facets.push({ name: 'var', before: String(b.modifiers.mutable), after: String(t.modifiers.mutable) });
      }
      if (b.parentKind !== t.parentKind || (b.parents ?? []).join(',') !== (t.parents ?? []).join(',')) {
        directions.push('unknown');
        facets.push({
          name: 'parent',
          before: b.parentKind ? `${b.parentKind} ${(b.parents ?? []).join(' + ')}` : 'top-level',
          after: t.parentKind ? `${t.parentKind} ${(t.parents ?? []).join(' + ')}` : 'top-level',
        });
      }
      // Fields diff
      const bFields = new Map<string, AlloyField>((b.fields ?? []).map((f) => [f.name, f]));
      const tFields = new Map<string, AlloyField>((t.fields ?? []).map((f) => [f.name, f]));
      for (const [fname, tf] of tFields) {
        const bf = bFields.get(fname);
        if (!bf) {
          const cid = nextId('alloy-field');
          children.push(cid);
          changes.push({
            id: cid, entity: 'alloy-field', key: `${key}.${fname}`, label: `field ${t.name}.${fname}`,
            kind: 'added', anchors: [{ side: 'target', path, from: tf.from, to: tf.to, line: tf.line }],
            facets: [{ name: 'declaration', after: tf.raw }], evidence: [], children: [],
          });
          directions.push('unknown');
        } else if (bf.raw !== tf.raw) {
          const cid = nextId('alloy-field');
          children.push(cid);
          const fDirs: Direction[] = [];
          const fImpacts: Impact[] = [];
          const fFacets: Facet[] = [];
          if (bf.mutable !== tf.mutable) {
            fImpacts.push(tf.mutable ? 'more-behaviors' : 'fewer-behaviors');
            fDirs.push(tf.mutable ? 'weaker' : 'stronger');
            fFacets.push({ name: 'var', before: String(bf.mutable), after: String(tf.mutable) });
          }
          if (bf.multiplicity !== tf.multiplicity && bf.typeTokens.join(' ') === tf.typeTokens.join(' ')) {
            const md = compareMultiplicity(bf.multiplicity, tf.multiplicity);
            fDirs.push(md);
            if (md === 'stronger') fImpacts.push('fewer-instances');
            if (md === 'weaker') fImpacts.push('more-instances');
            fFacets.push({ name: 'multiplicity', before: bf.multiplicity ?? 'set', after: tf.multiplicity ?? 'set' });
          }
          if (bf.typeTokens.join(' ') !== tf.typeTokens.join(' ')) {
            fDirs.push('unknown');
            fFacets.push({ name: 'type', before: bf.typeTokens.join(' '), after: tf.typeTokens.join(' ') });
          }
          const fDir = combineDirections(fDirs.length ? fDirs : ['unknown']);
          changes.push({
            id: cid, entity: 'alloy-field', key: `${key}.${fname}`, label: `field ${t.name}.${fname}`,
            kind: 'modified', match: 'key',
            anchors: [
              { side: 'base', path, from: bf.from, to: bf.to, line: bf.line },
              { side: 'target', path, from: tf.from, to: tf.to, line: tf.line },
            ],
            facets: fFacets.length ? fFacets : [{ name: 'declaration', before: bf.raw, after: tf.raw }],
            verdict: { direction: fDir, impact: fImpacts, basis: 'syntactic', assumptions: [] },
            evidence: [], children: [],
          });
          directions.push(fDir);
          impacts.push(...fImpacts);
        }
      }
      for (const [fname, bf] of bFields) {
        if (!tFields.has(fname)) {
          const cid = nextId('alloy-field');
          children.push(cid);
          changes.push({
            id: cid, entity: 'alloy-field', key: `${key}.${fname}`, label: `field ${b.name}.${fname}`,
            kind: 'removed', anchors: [{ side: 'base', path, from: bf.from, to: bf.to, line: bf.line }],
            facets: [{ name: 'declaration', before: bf.raw }], evidence: [], children: [],
          });
          directions.push('unknown');
        }
      }
      if ((b.sigFact ?? '') !== (t.sigFact ?? '')) {
        directions.push('unknown');
        facets.push({ name: 'sig-fact', before: b.sigFact ?? '', after: t.sigFact ?? '' });
      }
    } else if (t.kind === 'run' || t.kind === 'check') {
      const scopeCmp = compareScopes(b.scope, t.scope);
      if (scopeCmp.changed) {
        facets.push({ name: 'scope', before: scopeCmp.summaryBefore, after: scopeCmp.summaryAfter });
        if (scopeCmp.reduced) {
          evidence.push('bound-reduced');
          directions.push('weaker');
        } else if (scopeCmp.increased) {
          directions.push('stronger');
        } else {
          directions.push('incomparable');
        }
      }
      if (b.expect !== t.expect) {
        facets.push({ name: 'expect', before: String(b.expect ?? 'none'), after: String(t.expect ?? 'none') });
        directions.push('incomparable');
      }
      if (b.commandTarget !== t.commandTarget) {
        facets.push({ name: 'target', before: b.commandTarget ?? '', after: t.commandTarget ?? '' });
        directions.push('unknown');
      }
    } else {
      // fact, pred, fun, assert, enum, open, module
      directions.push('unknown');
      if (b.params !== t.params) facets.push({ name: 'params', before: b.params ?? '', after: t.params ?? '' });
      if (b.returnType !== t.returnType) facets.push({ name: 'returnType', before: b.returnType ?? '', after: t.returnType ?? '' });
      if (b.body !== t.body) facets.push({ name: 'body', before: (b.body ?? '').slice(0, 400), after: (t.body ?? '').slice(0, 400) });
    }

    const direction = combineDirections(directions.length ? directions : ['unknown']);
    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: t.title,
      kind: b.name && t.name && b.name !== t.name && provenance === 'tentative' ? 'renamed' : 'modified',
      match: provenance,
      anchors,
      facets,
      verdict: { direction, impact: Array.from(new Set(impacts)), basis: 'syntactic', assumptions: [] },
      evidence: Array.from(new Set(evidence)),
      children,
    });
  }

  // Added declarations
  for (const t of targetDefs) {
    if (matchedTarget.has(t)) continue;
    const entity = entityForKind(t.kind);
    const key = targetKeys.get(t)!;
    const isFact = t.kind === 'fact';
    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: t.title,
      kind: 'added',
      anchors: [{ side: 'target', path, from: t.rangeFrom, to: t.rangeTo, line: t.line }],
      facets: t.scope ? [{ name: 'scope', after: formatAlloyScope(t.scope) }] : [],
      ...(isFact ? { verdict: { direction: 'stronger' as const, impact: ['fewer-instances'] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: [],
      children: [],
    });
  }

  // Removed declarations
  for (const b of baseDefs) {
    if (matchedBase.has(b)) continue;
    const entity = entityForKind(b.kind);
    const key = baseKeys.get(b)!;
    const isFact = b.kind === 'fact';
    const isCheckOrAssert = b.kind === 'check' || b.kind === 'assert';
    const evidence: EvidenceFlag[] = [];
    if (isCheckOrAssert) evidence.push('check-removed');
    if (isFact || b.kind === 'assert') evidence.push('property-weakened');
    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: b.title,
      kind: 'removed',
      anchors: [{ side: 'base', path, from: b.rangeFrom, to: b.rangeTo, line: b.line }],
      facets: b.scope ? [{ name: 'scope', before: formatAlloyScope(b.scope) }] : [],
      ...(isFact ? { verdict: { direction: 'weaker' as const, impact: ['more-instances'] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence,
      children: [],
    });
  }

  // Coverage invariant: guarantee comments/whitespace or outside-declaration edits are never dropped
  if (changes.length === 0 && baseNorm !== targetNorm) {
    const allBaseTokens = baseDefs.flatMap((d) => d.tokens);
    const allTargetTokens = targetDefs.flatMap((d) => d.tokens);
    const sameTokens = tokensEqual(allBaseTokens, allTargetTokens);
    changes.push({
      id: nextId('alloy'),
      entity: 'alloy-module',
      key: path,
      label: sameTokens ? 'Comments or whitespace reformatted' : 'Unclassified Alloy edit',
      kind: sameTokens ? 'reformatted' : 'unclassified',
      anchors: [
        ...(baseNorm !== undefined ? [{ side: 'base' as const, path, from: 0, to: baseNorm.length, line: 1 }] : []),
        ...(targetNorm !== undefined ? [{ side: 'target' as const, path, from: 0, to: targetNorm.length, line: 1 }] : []),
      ],
      facets: [],
      ...(sameTokens ? { verdict: { direction: 'equivalent' as const, impact: [] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: [],
      children: [],
    });
  }

  const inventory = !baseDoc && targetDoc
    ? alloyInventory(targetDoc, 'new')
    : baseDoc && !targetDoc
      ? alloyInventory(baseDoc, 'deleted')
      : undefined;

  return { path, differ: 'alloy', changes, ...(inventory ? { inventory } : {}) };
}
