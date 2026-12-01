import type Token from 'markdown-it/lib/token.mjs';
import { parseDocument } from '../document';
import type { DocumentModel, Section } from '../document';
import { earsStructure } from '../ears';
import type { EarsClauseStructure, EarsModal } from '../ears';
import { shouldComputeWordDiff } from '../review/line-diff';
import {
  computeFrontmatterDiff,
  extractFrontmatterBlock,
  formatFrontmatterValue,
  parseYamlFrontmatter,
} from './frontmatter';
import type {
  Anchor,
  Direction,
  EvidenceFlag,
  Facet,
  FileDiffResult,
  Impact,
  MatchProvenance,
  SemanticChange,
  Verdict,
} from './types';

interface ExtractedSection {
  readonly section: Section;
  readonly normalizedTitle: string;
  readonly parentKey: string | null;
  readonly deltaBucket: string | null; // ADDED / MODIFIED / REMOVED / RENAMED
  readonly body: string;
  readonly normalizedBody: string;
  readonly ownStartOffset: number;
  readonly ownEndOffset: number;
  readonly orderIndex: number;
  readonly ears: readonly EarsClauseStructure[];
  readonly steps: readonly { readonly kind: string; readonly text: string }[];
  readonly tasks: readonly { readonly checked: boolean; readonly text: string; readonly line: number }[];
}

export interface MarkdownInlineDiffToken {
  readonly kind: 'equal' | 'ins' | 'del';
  readonly text: string;
}

function normalizeSource(source: string): string {
  return source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function lineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
  return offsets;
}

function offsetOfLine(offsets: readonly number[], line: number, totalLength: number): number {
  if (line <= 1) return 0;
  if (line > offsets.length) return totalLength;
  return offsets[line - 1];
}

function stripTitlePrefixAndId(title: string): string {
  return title
    .replace(/^(?:Requirement|Scenario|Evidence|Model)\s*:\s*/i, '')
    .replace(/\s*\[[A-Za-z0-9][A-Za-z0-9_.:-]*\]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeProse(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
}

/** Word-level Dice similarity in [0, 1]. */
function wordSimilarity(a: string, b: string): number {
  const wa = a.toLowerCase().split(/\W+/).filter(Boolean);
  const wb = b.toLowerCase().split(/\W+/).filter(Boolean);
  if (!wa.length && !wb.length) return 1;
  if (!wa.length || !wb.length) return 0;
  const counts = new Map<string, number>();
  for (const w of wa) counts.set(w, (counts.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of wb) {
    const c = counts.get(w) ?? 0;
    if (c > 0) { shared++; counts.set(w, c - 1); }
  }
  return (2 * shared) / (wa.length + wb.length);
}

/** Compute inline word-level `<ins>` / `<del>` diff tokens only when blocks are >= 20% similar. */
export function computeInlineWordDiff(before: string, after: string): MarkdownInlineDiffToken[] | null {
  if (!shouldComputeWordDiff(before, after) && wordSimilarity(before, after) < 0.2) return null;
  const a = before.match(/\s+|\S+/g) ?? [];
  const b = after.match(/\s+|\S+/g) ?? [];
  if (a.length * b.length > 400_000) return null;
  // Myers / DP LCS for readable inline word diffs
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = a[i] === b[j]
        ? dp[(i + 1) * (m + 1) + (j + 1)] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + (j + 1)]);
    }
  }
  const tokens: MarkdownInlineDiffToken[] = [];
  const push = (kind: 'equal' | 'ins' | 'del', text: string): void => {
    const last = tokens.at(-1);
    if (last && last.kind === kind) tokens[tokens.length - 1] = { kind, text: last.text + text };
    else tokens.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push('equal', a[i]); i++; j++; }
    else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) { push('del', a[i]); i++; }
    else { push('ins', b[j]); j++; }
  }
  while (i < n) { push('del', a[i++]); }
  while (j < m) { push('ins', b[j++]); }
  return tokens;
}

/** Extract own body blocks, EARS clauses, scenario steps, and tasks for each section. */
function extractSections(model: DocumentModel, normalized: string): ExtractedSection[] {
  const offsets = lineOffsets(normalized);
  const lines = normalized.split('\n');
  const byId = new Map(model.sections.map((s) => [s.id, s]));
  const result: ExtractedSection[] = [];

  for (let idx = 0; idx < model.sections.length; idx++) {
    const section = model.sections[idx];
    const nextSection = model.sections[idx + 1];
    const bodyEndToken = nextSection ? nextSection.tokenIndex : section.endToken;
    const bodyEndLine = nextSection ? nextSection.line : section.endLine;

    const inlineTokens: Token[] = model.tokens
      .slice(section.tokenIndex + 3, bodyEndToken)
      .filter((t) => t.type === 'inline' && t.level > 0);
    const bodyParagraphs = inlineTokens.map((t) => t.content).filter(Boolean);
    const rawBody = lines.slice(section.line, Math.max(section.line, bodyEndLine - 1)).join('\n');
    const body = bodyParagraphs.join('\n') || rawBody;

    const ears: EarsClauseStructure[] = [];
    const steps: { kind: string; text: string }[] = [];
    for (const para of bodyParagraphs) {
      const parsed = earsStructure(para);
      if (parsed) ears.push(parsed);
      for (const line of para.split('\n')) {
        const m = /^(?:\*\*|__)?(GIVEN|WHEN|THEN|AND|BUT)(?:\*\*|__)?\s+(.+)$/.exec(line.trim());
        if (m) steps.push({ kind: m[1], text: m[2].trim() });
      }
    }

    const tasks: { checked: boolean; text: string; line: number }[] = [];
    for (let ln = section.line; ln < Math.min(bodyEndLine - 1, lines.length); ln++) {
      const tm = /^\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\]\s*(.*)$/.exec(lines[ln]);
      if (tm) tasks.push({ checked: tm[1].toLowerCase() === 'x', text: tm[2].trim(), line: ln + 1 });
    }

    // Determine enclosing delta heading if any (ADDED / MODIFIED / REMOVED / RENAMED Requirements)
    let deltaBucket: string | null = null;
    let p = section.parentId ? byId.get(section.parentId) : undefined;
    for (let d = 0; p && d < 6; d++) {
      if (p.kind === 'delta') {
        const dm = /^(ADDED|MODIFIED|REMOVED|RENAMED)\b/i.exec(p.title);
        if (dm) deltaBucket = dm[1].toUpperCase();
        break;
      }
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }

    const parent = section.parentId ? byId.get(section.parentId) : undefined;
    const parentKey = parent ? (parent.identity ?? stripTitlePrefixAndId(parent.title)) : null;

    result.push({
      section,
      normalizedTitle: stripTitlePrefixAndId(section.title),
      parentKey,
      deltaBucket,
      body,
      normalizedBody: normalizeProse(rawBody),
      ownStartOffset: offsetOfLine(offsets, section.line, normalized.length),
      ownEndOffset: offsetOfLine(offsets, bodyEndLine, normalized.length),
      orderIndex: idx,
      ears,
      steps,
      tasks,
    });
  }
  return result;
}

const OBLIGATION_RANK: Readonly<Record<EarsModal, number>> = {
  MUST: 3,
  SHALL: 3,
  REQUIRED: 3,
  SHOULD: 2,
  RECOMMENDED: 2,
  MAY: 1,
  OPTIONAL: 1,
};

/** Classify an EARS clause edit according to the syntactic strength table. */
export function classifyEarsChange(
  before: EarsClauseStructure,
  after: EarsClauseStructure,
): { readonly verdict: Verdict; readonly facets: Facet[]; readonly evidence: EvidenceFlag[] } {
  const facets: Facet[] = [];
  const evidence: EvidenceFlag[] = [];
  const impacts: Impact[] = [];
  const directions = new Set<Direction>();

  if (before.trigger !== after.trigger) {
    facets.push({ name: 'trigger', before: before.trigger ?? '', after: after.trigger ?? '' });
    directions.add('incomparable');
  }
  if (before.system !== after.system) {
    facets.push({ name: 'system', before: before.system, after: after.system });
    directions.add('incomparable');
  }
  if (before.feature !== after.feature) {
    facets.push({ name: 'feature', before: before.feature ?? '', after: after.feature ?? '' });
    directions.add('incomparable');
  }
  if (before.condition !== after.condition) {
    facets.push({ name: 'condition', before: before.condition ?? '', after: after.condition ?? '' });
    directions.add('incomparable');
  }

  // Modal strength (positive obligations vs prohibitions ordered separately)
  if (before.modal !== after.modal || before.negated !== after.negated) {
    const bLabel = `${before.modal}${before.negated ? ' NOT' : ''}`;
    const aLabel = `${after.modal}${after.negated ? ' NOT' : ''}`;
    facets.push({ name: 'modal', before: bLabel, after: aLabel });
    if (before.negated !== after.negated) {
      directions.add('incomparable');
    } else {
      const bRank = OBLIGATION_RANK[before.modal];
      const aRank = OBLIGATION_RANK[after.modal];
      if (aRank < bRank) {
        directions.add('weaker');
        evidence.push('property-weakened');
      } else if (aRank > bRank) {
        directions.add('stronger');
        impacts.push('new-proof-obligation');
      }
    }
  }

  // WHILE preconditions: added -> narrower applicability; removed -> wider applicability
  const bPre = new Set(before.preconditions.map((s) => s.toLowerCase()));
  const aPre = new Set(after.preconditions.map((s) => s.toLowerCase()));
  const addedPre = after.preconditions.filter((s) => !bPre.has(s.toLowerCase()));
  const removedPre = before.preconditions.filter((s) => !aPre.has(s.toLowerCase()));
  if (addedPre.length || removedPre.length) {
    facets.push({ name: 'preconditions', before: before.preconditions.join('; '), after: after.preconditions.join('; ') });
    if (addedPre.length && !removedPre.length) {
      impacts.push('narrower-applicability');
      directions.add('weaker');
    } else if (removedPre.length && !addedPre.length) {
      impacts.push('wider-applicability');
      directions.add('stronger');
    } else {
      directions.add('incomparable');
    }
  }

  // Response conjuncts added/removed with AND
  if (before.response !== after.response) {
    facets.push({ name: 'response', before: before.response, after: after.response });
    const bConj = new Set(before.responseConjuncts.map((s) => s.toLowerCase()));
    const aConj = new Set(after.responseConjuncts.map((s) => s.toLowerCase()));
    const bSubsetA = before.responseConjuncts.every((s) => aConj.has(s.toLowerCase()));
    const aSubsetB = after.responseConjuncts.every((s) => bConj.has(s.toLowerCase()));
    if (bSubsetA && after.responseConjuncts.length > before.responseConjuncts.length) {
      directions.add('stronger');
      impacts.push('new-proof-obligation');
    } else if (aSubsetB && before.responseConjuncts.length > after.responseConjuncts.length) {
      directions.add('weaker');
      evidence.push('property-weakened');
    } else {
      directions.add('unknown');
    }
  }

  let direction: Direction = 'unknown';
  if (directions.size === 0) direction = 'equivalent';
  else if (directions.size === 1) direction = Array.from(directions)[0];
  else if (directions.has('incomparable') || (directions.has('stronger') && directions.has('weaker'))) direction = 'incomparable';
  else if (directions.has('unknown')) direction = 'unknown';

  return {
    verdict: { direction, impact: Array.from(new Set(impacts)), basis: 'syntactic', assumptions: [] },
    facets,
    evidence: Array.from(new Set(evidence)),
  };
}

/** Build an inventory string for added or deleted Markdown/OpenSpec files. */
function markdownInventory(model: DocumentModel, verb: 'new' | 'deleted'): string {
  const reqs = model.sections.filter((s) => s.kind === 'requirement').length;
  const scens = model.sections.filter((s) => s.kind === 'scenario').length;
  const alloyFences = model.fences.filter((f) => f.language === 'alloy' || f.language === 'als').length;
  const mermaidFences = model.fences.filter((f) => f.language === 'mermaid').length;
  const parts: string[] = [];
  if (reqs) parts.push(`${reqs} requirement${reqs === 1 ? '' : 's'}`);
  if (scens) parts.push(`${scens} scenario${scens === 1 ? '' : 's'}`);
  if (!reqs && !scens && model.sections.length) parts.push(`${model.sections.length} section${model.sections.length === 1 ? '' : 's'}`);
  if (model.tasks.total) parts.push(`${model.tasks.done}/${model.tasks.total} tasks`);
  if (alloyFences) parts.push(`${alloyFences} Alloy fence${alloyFences === 1 ? '' : 's'}`);
  if (mermaidFences) parts.push(`${mermaidFences} Mermaid diagram${mermaidFences === 1 ? '' : 's'}`);
  return `${verb} ${model.artifact.toLowerCase()}: ${parts.join(', ') || 'empty document'}`;
}

/** Pure, deterministic OpenSpec and Markdown semantic differ with complete token coverage. */
export function diffMarkdownDocuments(
  path: string,
  baseSource: string | undefined,
  targetSource: string | undefined,
): FileDiffResult {
  const baseNorm = baseSource !== undefined ? normalizeSource(baseSource) : undefined;
  const targetNorm = targetSource !== undefined ? normalizeSource(targetSource) : undefined;
  if (baseNorm === targetNorm) {
    return { path, differ: 'openspec', changes: [] };
  }

  const url = `file:///${path.replace(/^\/+/, '')}`;
  const baseModel = baseNorm !== undefined ? parseDocument(baseNorm, url) : null;
  const targetModel = targetNorm !== undefined ? parseDocument(targetNorm, url) : null;
  const isOpenSpec = Boolean(targetModel?.isOpenSpec || baseModel?.isOpenSpec);
  const differ = isOpenSpec ? 'openspec' : 'markdown';

  // Whole-file added or deleted inventory + entity changes
  const changes: SemanticChange[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  // 1. YAML Front-matter diff (canonicalized key-by-key)
  const baseFmBlock = baseNorm !== undefined ? extractFrontmatterBlock(baseNorm) : null;
  const targetFmBlock = targetNorm !== undefined ? extractFrontmatterBlock(targetNorm) : null;
  const baseFmData = baseFmBlock ? parseYamlFrontmatter(baseFmBlock.raw) : null;
  const targetFmData = targetFmBlock ? parseYamlFrontmatter(targetFmBlock.raw) : null;
  const fmDiff = computeFrontmatterDiff(baseFmData, targetFmData);
  const fmSummary = fmDiff.map((e) => ({
    key: e.key,
    status: e.status,
    ...(e.oldValue !== undefined ? { oldValue: formatFrontmatterValue(e.oldValue) } : {}),
    ...(e.newValue !== undefined ? { newValue: formatFrontmatterValue(e.newValue) } : {}),
  }));
  const changedFm = fmDiff.filter((e) => e.status !== 'unchanged');
  if (changedFm.length > 0) {
    const anchors: Anchor[] = [];
    if (baseFmBlock) anchors.push({ side: 'base', path, from: baseFmBlock.from, to: baseFmBlock.to, line: 1 });
    if (targetFmBlock) anchors.push({ side: 'target', path, from: targetFmBlock.from, to: targetFmBlock.to, line: 1 });
    changes.push({
      id: nextId('frontmatter'),
      entity: 'frontmatter',
      key: 'frontmatter',
      label: `Front matter (${changedFm.length} key${changedFm.length === 1 ? '' : 's'} changed)`,
      kind: !baseFmBlock ? 'added' : !targetFmBlock ? 'removed' : 'modified',
      match: 'key',
      anchors,
      facets: changedFm.map((e) => ({
        name: e.key,
        ...(e.oldValue !== undefined ? { before: formatFrontmatterValue(e.oldValue) } : {}),
        ...(e.newValue !== undefined ? { after: formatFrontmatterValue(e.newValue) } : {}),
      })),
      evidence: [],
      children: [],
    });
  } else if (baseFmBlock?.raw !== targetFmBlock?.raw && (baseFmBlock || targetFmBlock)) {
    const anchors: Anchor[] = [];
    if (baseFmBlock) anchors.push({ side: 'base', path, from: baseFmBlock.from, to: baseFmBlock.to, line: 1 });
    if (targetFmBlock) anchors.push({ side: 'target', path, from: targetFmBlock.from, to: targetFmBlock.to, line: 1 });
    changes.push({
      id: nextId('frontmatter'),
      entity: 'frontmatter',
      key: 'frontmatter',
      label: 'Front matter reformatted (canonical values equal)',
      kind: 'reformatted',
      match: 'key',
      anchors,
      facets: [],
      verdict: { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: [] },
      evidence: [],
      children: [],
    });
  }

  // Extract sections from both sides
  const baseSections = baseModel && baseNorm !== undefined ? extractSections(baseModel, baseNorm) : [];
  const targetSections = targetModel && targetNorm !== undefined ? extractSections(targetModel, targetNorm) : [];

  // 2. Match sections in priority order: (1) [ID], (2) kind + normalized title under same parent, (3) tentative similarity
  interface SectionMatch {
    readonly base: ExtractedSection;
    readonly target: ExtractedSection;
    readonly provenance: MatchProvenance;
  }
  const matches: SectionMatch[] = [];
  const matchedBase = new Set<ExtractedSection>();
  const matchedTarget = new Set<ExtractedSection>();

  // Pass 1: exact [ID]
  const targetByIdentity = new Map<string, ExtractedSection[]>();
  for (const ts of targetSections) {
    if (ts.section.identity) {
      const list = targetByIdentity.get(ts.section.identity) ?? [];
      list.push(ts);
      targetByIdentity.set(ts.section.identity, list);
    }
  }
  for (const bs of baseSections) {
    if (!bs.section.identity) continue;
    const candidates = targetByIdentity.get(bs.section.identity);
    const ts = candidates?.find((c) => !matchedTarget.has(c));
    if (ts) {
      matchedBase.add(bs);
      matchedTarget.add(ts);
      matches.push({ base: bs, target: ts, provenance: 'key' });
    }
  }

  // Pass 2: kind + normalized title under same parent (or anywhere if unique)
  for (const bs of baseSections) {
    if (matchedBase.has(bs)) continue;
    const sameParent = targetSections.find(
      (ts) =>
        !matchedTarget.has(ts) &&
        ts.section.kind === bs.section.kind &&
        ts.normalizedTitle === bs.normalizedTitle &&
        ts.parentKey === bs.parentKey,
    );
    const fallback = sameParent ?? targetSections.find(
      (ts) =>
        !matchedTarget.has(ts) &&
        ts.section.kind === bs.section.kind &&
        ts.normalizedTitle === bs.normalizedTitle &&
        !ts.section.identity &&
        !bs.section.identity,
    );
    if (fallback) {
      matchedBase.add(bs);
      matchedTarget.add(fallback);
      matches.push({ base: bs, target: fallback, provenance: 'key' });
    }
  }

  // Pass 3: similarity -> tentative match
  const unmatchedBase = baseSections.filter((s) => !matchedBase.has(s));
  const unmatchedTarget = targetSections.filter((s) => !matchedTarget.has(s));
  const simPairs: { b: ExtractedSection; t: ExtractedSection; score: number }[] = [];
  for (const b of unmatchedBase) {
    for (const t of unmatchedTarget) {
      if (b.section.kind !== t.section.kind) continue;
      const titleSim = wordSimilarity(b.normalizedTitle, t.normalizedTitle);
      const bodySim = wordSimilarity(b.normalizedBody, t.normalizedBody);
      const score = titleSim * 0.4 + bodySim * 0.6;
      if (score >= 0.45) simPairs.push({ b, t, score });
    }
  }
  simPairs.sort((a, b) => b.score - a.score);
  for (const { b, t } of simPairs) {
    if (matchedBase.has(b) || matchedTarget.has(t)) continue;
    matchedBase.add(b);
    matchedTarget.add(t);
    matches.push({ base: b, target: t, provenance: 'tentative' });
  }

  // Track which sections changed relative order (moved)
  const matchedInBaseOrder = matches.slice().sort((a, b) => a.base.orderIndex - b.base.orderIndex);
  const matchedInTargetOrder = matches.slice().sort((a, b) => a.target.orderIndex - b.target.orderIndex);
  const targetRank = new Map(matchedInTargetOrder.map((m, idx) => [m, idx]));
  // Compute LIS of targetRank in base order; items outside LIS moved
  const movedSet = new Set<SectionMatch>();
  if (matchedInBaseOrder.length > 1) {
    const seqRanks = matchedInBaseOrder.map((m) => targetRank.get(m)!);
    const lisIndices = longestIncreasingSubsequenceIndices(seqRanks);
    for (let i = 0; i < matchedInBaseOrder.length; i++) {
      if (!lisIndices.has(i)) movedSet.add(matchedInBaseOrder[i]);
    }
  }

  // Emit changes for matched sections
  for (const match of matches) {
    const { base: b, target: t, provenance } = match;
    const entity = b.section.kind === 'requirement' ? 'requirement' : b.section.kind === 'scenario' ? 'scenario' : 'section';
    const key = t.section.identity ?? b.section.identity ?? t.section.id;
    const titleChanged = b.section.title.trim() !== t.section.title.trim();
    const bodyRawChanged = baseNorm!.slice(b.ownStartOffset, b.ownEndOffset) !== targetNorm!.slice(t.ownStartOffset, t.ownEndOffset);
    const bodyNormChanged = b.normalizedBody !== t.normalizedBody;
    const deltaChanged = b.deltaBucket !== t.deltaBucket;
    const moved = movedSet.has(match) || b.parentKey !== t.parentKey || deltaChanged;

    if (!titleChanged && !bodyRawChanged && !moved) continue;

    const anchors: Anchor[] = [
      { side: 'base', path, from: b.ownStartOffset, to: b.ownEndOffset, line: b.section.line },
      { side: 'target', path, from: t.ownStartOffset, to: t.ownEndOffset, line: t.section.line },
    ];
    const facets: Facet[] = [];
    const evidence: EvidenceFlag[] = [];
    const children: string[] = [];
    let verdict: Verdict | undefined;

    if (titleChanged) facets.push({ name: 'title', before: b.section.title, after: t.section.title });
    if (deltaChanged) facets.push({ name: 'delta-heading', before: b.deltaBucket ?? 'none', after: t.deltaBucket ?? 'none' });

    // EARS clauses diff
    const maxEars = Math.max(b.ears.length, t.ears.length);
    for (let i = 0; i < maxEars; i++) {
      const be = b.ears[i];
      const te = t.ears[i];
      if (be && te) {
        const res = classifyEarsChange(be, te);
        if (res.facets.length > 0) {
          const cid = nextId('ears');
          children.push(cid);
          changes.push({
            id: cid,
            entity: 'ears-clause',
            key: `${key}:ears:${i}`,
            label: `EARS clause (${te.pattern}): ${res.facets.map((f) => f.name).join(', ')}`,
            kind: 'modified',
            match: provenance,
            anchors,
            facets: res.facets,
            verdict: res.verdict,
            evidence: res.evidence,
            children: [],
          });
          for (const f of res.evidence) if (!evidence.includes(f)) evidence.push(f);
          verdict = combineVerdicts(verdict, res.verdict);
        }
      } else if (be && !te) {
        const cid = nextId('ears');
        children.push(cid);
        changes.push({
          id: cid,
          entity: 'ears-clause',
          key: `${key}:ears:${i}`,
          label: `Removed EARS clause (${be.modal} ${be.response.slice(0, 60)})`,
          kind: 'removed',
          anchors: [anchors[0]],
          facets: [{ name: 'clause', before: `${be.system} ${be.modal} ${be.response}` }],
          verdict: { direction: 'weaker', impact: [], basis: 'syntactic', assumptions: [] },
          evidence: ['property-weakened'],
          children: [],
        });
        if (!evidence.includes('property-weakened')) evidence.push('property-weakened');
        verdict = combineVerdicts(verdict, { direction: 'weaker', impact: [], basis: 'syntactic', assumptions: [] });
      } else if (!be && te) {
        const cid = nextId('ears');
        children.push(cid);
        changes.push({
          id: cid,
          entity: 'ears-clause',
          key: `${key}:ears:${i}`,
          label: `Added EARS clause (${te.modal} ${te.response.slice(0, 60)})`,
          kind: 'added',
          anchors: [anchors[1]],
          facets: [{ name: 'clause', after: `${te.system} ${te.modal} ${te.response}` }],
          verdict: { direction: 'stronger', impact: ['new-proof-obligation'], basis: 'syntactic', assumptions: [] },
          evidence: [],
          children: [],
        });
        verdict = combineVerdicts(verdict, { direction: 'stronger', impact: ['new-proof-obligation'], basis: 'syntactic', assumptions: [] });
      }
    }

    // Scenario steps diff
    if (b.section.kind === 'scenario' || t.section.kind === 'scenario') {
      const maxSteps = Math.max(b.steps.length, t.steps.length);
      for (let i = 0; i < maxSteps; i++) {
        const bs = b.steps[i];
        const ts = t.steps[i];
        if (!bs && ts) facets.push({ name: `step ${i + 1} (${ts.kind})`, after: ts.text });
        else if (bs && !ts) facets.push({ name: `step ${i + 1} (${bs.kind})`, before: bs.text });
        else if (bs && ts && (bs.kind !== ts.kind || bs.text !== ts.text)) {
          facets.push({ name: `step ${i + 1}`, before: `${bs.kind} ${bs.text}`, after: `${ts.kind} ${ts.text}` });
        }
      }
    }

    // Tasks diff within section
    if (b.tasks.length || t.tasks.length) {
      const baseTaskMap = new Map(b.tasks.map((tk) => [tk.text, tk]));
      const targetTaskMap = new Map(t.tasks.map((tk) => [tk.text, tk]));
      for (const tk of t.tasks) {
        const prev = baseTaskMap.get(tk.text);
        if (!prev) {
          const cid = nextId('task');
          children.push(cid);
          changes.push({
            id: cid, entity: 'task', key: `${key}:task:${tk.text}`, label: `Added task: ${tk.text}`,
            kind: 'added', anchors: [{ side: 'target', path, from: t.ownStartOffset, to: t.ownEndOffset, line: tk.line }],
            facets: [{ name: 'checked', after: String(tk.checked) }], evidence: [], children: [],
          });
        } else if (prev.checked !== tk.checked) {
          const cid = nextId('task');
          children.push(cid);
          changes.push({
            id: cid, entity: 'task', key: `${key}:task:${tk.text}`, label: `${tk.checked ? 'Checked' : 'Unchecked'} task: ${tk.text}`,
            kind: 'modified', match: 'key',
            anchors: [
              { side: 'base', path, from: b.ownStartOffset, to: b.ownEndOffset, line: prev.line },
              { side: 'target', path, from: t.ownStartOffset, to: t.ownEndOffset, line: tk.line },
            ],
            facets: [{ name: 'checked', before: String(prev.checked), after: String(tk.checked) }], evidence: [], children: [],
          });
        }
      }
      for (const tk of b.tasks) {
        if (!targetTaskMap.has(tk.text)) {
          const cid = nextId('task');
          children.push(cid);
          changes.push({
            id: cid, entity: 'task', key: `${key}:task:${tk.text}`, label: `Removed task: ${tk.text}`,
            kind: 'removed', anchors: [{ side: 'base', path, from: b.ownStartOffset, to: b.ownEndOffset, line: tk.line }],
            facets: [{ name: 'checked', before: String(tk.checked) }], evidence: [], children: [],
          });
        }
      }
    }

    let kind: SemanticChange['kind'];
    if (!titleChanged && !bodyNormChanged && moved) {
      kind = 'moved';
    } else if (!titleChanged && !bodyNormChanged && bodyRawChanged) {
      kind = 'reformatted';
      verdict = { direction: 'equivalent', impact: [], basis: 'syntactic', assumptions: [] };
    } else if (titleChanged && !bodyNormChanged && b.section.identity && b.section.identity === t.section.identity) {
      kind = 'renamed';
    } else {
      kind = 'modified';
      if (!verdict && bodyNormChanged) {
        verdict = { direction: 'unknown', impact: [], basis: 'syntactic', assumptions: [] };
      }
    }

    if (bodyNormChanged && facets.length === 0) {
      facets.push({ name: 'prose', before: b.body.slice(0, 400), after: t.body.slice(0, 400) });
    }

    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: t.section.title,
      kind,
      match: provenance,
      anchors,
      facets,
      ...(verdict ? { verdict } : {}),
      evidence,
      children,
    });
  }

  // Emit added sections
  for (const t of targetSections) {
    if (matchedTarget.has(t)) continue;
    const entity = t.section.kind === 'requirement' ? 'requirement' : t.section.kind === 'scenario' ? 'scenario' : 'section';
    const key = t.section.identity ?? t.section.id;
    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: t.section.title,
      kind: 'added',
      anchors: [{ side: 'target', path, from: t.ownStartOffset, to: t.ownEndOffset, line: t.section.line }],
      facets: t.deltaBucket ? [{ name: 'delta-heading', after: t.deltaBucket }] : [],
      evidence: [],
      children: [],
    });
  }

  // Emit removed sections
  for (const b of baseSections) {
    if (matchedBase.has(b)) continue;
    const entity = b.section.kind === 'requirement' ? 'requirement' : b.section.kind === 'scenario' ? 'scenario' : 'section';
    const key = b.section.identity ?? b.section.id;
    const isProp = entity === 'requirement' || entity === 'scenario';
    changes.push({
      id: nextId(entity),
      entity,
      key,
      label: b.section.title,
      kind: 'removed',
      anchors: [{ side: 'base', path, from: b.ownStartOffset, to: b.ownEndOffset, line: b.section.line }],
      facets: b.deltaBucket ? [{ name: 'delta-heading', before: b.deltaBucket }] : [],
      ...(isProp ? { verdict: { direction: 'weaker' as const, impact: [] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: isProp ? ['property-weakened'] : [],
      children: [],
    });
  }

  // Task progress facet for tasks.md
  if (baseModel && targetModel && (baseModel.tasks.total > 0 || targetModel.tasks.total > 0)) {
    if (baseModel.tasks.done !== targetModel.tasks.done || baseModel.tasks.total !== targetModel.tasks.total) {
      changes.push({
        id: nextId('task-progress'),
        entity: 'task',
        key: 'task-progress',
        label: `Task progress: ${baseModel.tasks.done}/${baseModel.tasks.total} → ${targetModel.tasks.done}/${targetModel.tasks.total}`,
        kind: 'modified',
        match: 'key',
        anchors: [
          { side: 'base', path, from: 0, to: baseNorm!.length, line: 1 },
          { side: 'target', path, from: 0, to: targetNorm!.length, line: 1 },
        ],
        facets: [{ name: 'progress', before: `${baseModel.tasks.done}/${baseModel.tasks.total}`, after: `${targetModel.tasks.done}/${targetModel.tasks.total}` }],
        evidence: [],
        children: [],
      });
    }
  }

  // Structural-check diagnostics diff (`diagnose`)
  if (isOpenSpec && baseModel && targetModel) {
    const bDiag = new Set(baseModel.diagnostics.map((d) => `${d.sectionId}:${d.message}`));
    const tDiag = new Set(targetModel.diagnostics.map((d) => `${d.sectionId}:${d.message}`));
    for (const d of targetModel.diagnostics) {
      if (!bDiag.has(`${d.sectionId}:${d.message}`)) {
        changes.push({
          id: nextId('diag'),
          entity: 'diagnostic',
          key: `diag:${d.sectionId}:${d.message}`,
          label: `Introduced structural finding: ${d.message}`,
          kind: 'added',
          anchors: [{ side: 'target', path, from: 0, to: 0, line: d.line }],
          facets: [{ name: 'diagnostic', after: d.message }],
          evidence: [],
          children: [],
        });
      }
    }
    for (const d of baseModel.diagnostics) {
      if (!tDiag.has(`${d.sectionId}:${d.message}`)) {
        changes.push({
          id: nextId('diag'),
          entity: 'diagnostic',
          key: `diag:${d.sectionId}:${d.message}`,
          label: `Resolved structural finding: ${d.message}`,
          kind: 'removed',
          anchors: [{ side: 'base', path, from: 0, to: 0, line: d.line }],
          facets: [{ name: 'diagnostic', before: d.message }],
          evidence: [],
          children: [],
        });
      }
    }
  }

  // Coverage invariant: check preamble (before first heading) or whole document if no headings changed
  const baseBodyStart = baseFmBlock?.to ?? 0;
  const targetBodyStart = targetFmBlock?.to ?? 0;
  const baseFirstHeading = baseSections[0]?.ownStartOffset ?? (baseNorm?.length ?? 0);
  const targetFirstHeading = targetSections[0]?.ownStartOffset ?? (targetNorm?.length ?? 0);
  const basePreamble = baseNorm !== undefined ? baseNorm.slice(baseBodyStart, baseFirstHeading) : '';
  const targetPreamble = targetNorm !== undefined ? targetNorm.slice(targetBodyStart, targetFirstHeading) : '';
  if (basePreamble !== targetPreamble) {
    const normEqual = normalizeProse(basePreamble) === normalizeProse(targetPreamble);
    const anchors: Anchor[] = [];
    if (baseNorm !== undefined) anchors.push({ side: 'base', path, from: baseBodyStart, to: baseFirstHeading, line: (baseFmBlock?.endLine ?? 1) });
    if (targetNorm !== undefined) anchors.push({ side: 'target', path, from: targetBodyStart, to: targetFirstHeading, line: (targetFmBlock?.endLine ?? 1) });
    changes.push({
      id: nextId('preamble'),
      entity: 'document-preamble',
      key: 'preamble',
      label: normEqual ? 'Document preamble reformatted' : 'Document preamble modified',
      kind: normEqual ? 'reformatted' : !basePreamble.trim() ? 'added' : !targetPreamble.trim() ? 'removed' : 'unclassified',
      anchors,
      facets: normEqual ? [] : [{ name: 'text', before: basePreamble.slice(0, 400), after: targetPreamble.slice(0, 400) }],
      ...(normEqual ? { verdict: { direction: 'equivalent' as const, impact: [] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: [],
      children: [],
    });
  }

  // Guarantee Principle 2 ("Never hide an edit"): if raw text differed and nothing was reported, emit explicit change
  if (changes.length === 0 && baseNorm !== targetNorm) {
    const normEqual = normalizeProse(baseNorm ?? '') === normalizeProse(targetNorm ?? '');
    changes.push({
      id: nextId('doc'),
      entity: 'document',
      key: path,
      label: normEqual ? 'Whitespace or comments reformatted' : 'Unclassified Markdown edit',
      kind: normEqual ? 'reformatted' : 'unclassified',
      anchors: [
        ...(baseNorm !== undefined ? [{ side: 'base' as const, path, from: 0, to: baseNorm.length, line: 1 }] : []),
        ...(targetNorm !== undefined ? [{ side: 'target' as const, path, from: 0, to: targetNorm.length, line: 1 }] : []),
      ],
      facets: [],
      ...(normEqual ? { verdict: { direction: 'equivalent' as const, impact: [] as const, basis: 'syntactic' as const, assumptions: [] as const } } : {}),
      evidence: [],
      children: [],
    });
  }

  const inventory = !baseModel && targetModel
    ? markdownInventory(targetModel, 'new')
    : baseModel && !targetModel
      ? markdownInventory(baseModel, 'deleted')
      : undefined;

  return {
    path,
    differ,
    changes,
    ...(inventory ? { inventory } : {}),
    ...(fmSummary.length ? { frontmatter: fmSummary } : {}),
  };
}

function combineVerdicts(a: Verdict | undefined, b: Verdict): Verdict {
  if (!a) return b;
  const impacts = Array.from(new Set([...a.impact, ...b.impact]));
  const assumptions = Array.from(new Set([...a.assumptions, ...b.assumptions]));
  let direction: Direction = a.direction;
  if (a.direction === 'equivalent') direction = b.direction;
  else if (b.direction === 'equivalent') direction = a.direction;
  else if (a.direction !== b.direction) {
    direction = (a.direction === 'stronger' && b.direction === 'weaker') || (a.direction === 'weaker' && b.direction === 'stronger') || a.direction === 'incomparable' || b.direction === 'incomparable'
      ? 'incomparable'
      : 'unknown';
  }
  return { direction, impact: impacts, basis: a.basis, assumptions };
}

function longestIncreasingSubsequenceIndices(arr: readonly number[]): Set<number> {
  const n = arr.length;
  const tails: number[] = [];
  const tailIdx: number[] = [];
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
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
  const result = new Set<number>();
  let cur = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1;
  while (cur >= 0) {
    result.add(cur);
    cur = prev[cur];
  }
  return result;
}
