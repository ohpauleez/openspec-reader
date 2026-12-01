/** Core semantic change, bundle, traceability, and review-note models with bounded validators. */

export type Side = 'base' | 'target';
export type Basis = 'text' | 'syntactic' | 'exact-finite' | 'bounded' | 'smt' | 'openjml';
export type Direction = 'equivalent' | 'stronger' | 'weaker' | 'incomparable' | 'unknown';
export type Impact =
  | 'breaks-callers'
  | 'new-proof-obligation'
  | 'fewer-instances'
  | 'more-instances'
  | 'fewer-behaviors'
  | 'more-behaviors'
  | 'narrower-applicability'
  | 'wider-applicability';
export type EvidenceFlag =
  | 'property-weakened'
  | 'assumption-added'
  | 'bound-reduced'
  | 'obligation-skipped'
  | 'check-removed'
  | 'assertion-removed'
  | 'trace-stale'
  | 'trace-missing'
  | 'trace-dangling';
export type ChangeKind = 'added' | 'removed' | 'modified' | 'renamed' | 'moved' | 'reformatted' | 'unclassified';
export type MatchProvenance = 'key' | 'tentative' | 'confirmed';
export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'type-changed';

export interface Anchor {
  readonly side: Side;
  readonly path: string;
  readonly from: number;
  readonly to: number;
  readonly line: number;
}
export interface Facet {
  readonly name: string;
  readonly before?: string;
  readonly after?: string;
}
export interface Verdict {
  readonly direction: Direction;
  readonly impact: readonly Impact[];
  readonly basis: Basis;
  readonly scope?: string;
  readonly tool?: string;
  readonly assumptions: readonly string[];
}
export interface SemanticChange {
  readonly id: string;
  readonly entity: string;
  readonly key: string;
  readonly label: string;
  readonly kind: ChangeKind;
  readonly match?: MatchProvenance;
  readonly anchors: readonly Anchor[];
  readonly facets: readonly Facet[];
  readonly verdict?: Verdict;
  readonly evidence: readonly EvidenceFlag[];
  readonly children: readonly string[];
}

export interface GeneratedInfo {
  readonly source: 'path' | 'attribute' | 'content';
  readonly pattern: string;
}
export interface FileSideInfo {
  readonly sha256: string;
  readonly size: number;
  readonly text?: string;
  readonly oversize?: boolean;
  readonly unreadable?: string;
}
export interface FileChange {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileStatus;
  readonly renameMatch?: 'git' | 'tentative';
  readonly binary: boolean;
  readonly submodule?: boolean;
  readonly symlink?: boolean;
  readonly stale?: boolean;
  readonly generated?: GeneratedInfo;
  readonly base?: FileSideInfo;
  readonly target?: FileSideInfo;
}

export interface TraceReference {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly kind: 'java-annotation' | 'ts-call' | 'alloy-command';
  readonly symbol?: string;
  readonly isTest: boolean;
}
export interface TraceIndex {
  readonly references: readonly TraceReference[];
  readonly truncated?: boolean;
  readonly config?: { readonly javaAnnotation: string; readonly tsFunction: string };
}

export interface AlloyCommandOutcomeDiff {
  readonly label: string;
  readonly check: boolean;
  readonly baseOutcome?: string;
  readonly targetOutcome?: string;
  readonly baseScope?: string;
  readonly targetScope?: string;
  readonly classification: 'regression' | 'fix' | 'possibly-overconstrained' | 'unchanged' | 'added' | 'removed' | 'error';
  readonly witnessXml?: string;
}
export interface AlloySemanticVerdict {
  readonly level: 'model' | 'command' | 'predicate' | 'assertion';
  readonly target?: string;
  readonly tier: 'A' | 'B' | 'C';
  readonly vocabulary: 'closed' | 'projection';
  readonly baseOnly: 'sat' | 'unsat' | 'unknown' | 'unsupported';
  readonly targetOnly: 'sat' | 'unsat' | 'unknown' | 'unsupported';
  readonly direction: Direction;
  readonly scope: string;
  readonly bitwidth?: number;
  readonly steps?: string;
  readonly solver?: string;
  readonly jarSha256?: string;
  readonly baseBundleHash?: string;
  readonly targetBundleHash?: string;
  readonly witnessXml?: string;
  readonly violated?: readonly { readonly label: string; readonly side: Side; readonly line?: number; readonly states?: readonly number[] }[];
  readonly diagnostic?: string;
}
export interface SolverObligationResult {
  readonly id: string;
  readonly path: string;
  readonly owner: string;
  readonly kind: 'pre' | 'post' | 'frame' | 'invariant' | 'guard' | 'esc';
  readonly direction: 'forward' | 'reverse' | 'check';
  readonly status: 'proved' | 'refuted' | 'unknown' | 'unsupported';
  readonly backend: 'openjml' | 'smt';
  readonly toolVersion?: string;
  readonly counterexample?: string;
  readonly failingClause?: string;
  readonly smtlib?: string;
  readonly rawOutput?: string;
  readonly assumptions: readonly string[];
  readonly reason?: string;
}
export interface PrecomputedAnalyses {
  readonly alloy?: Readonly<Record<string, { readonly outcomes?: readonly AlloyCommandOutcomeDiff[]; readonly verdicts?: readonly AlloySemanticVerdict[] }>>;
  readonly solvers?: readonly SolverObligationResult[];
}

export interface ChangeSet {
  readonly format: 'openspec-review';
  readonly version: 1;
  readonly repository: { readonly name: string; readonly head: string; readonly branch: string | null };
  readonly capturedAt: string;
  readonly files: readonly FileChange[];
  readonly truncated?: { readonly files: number; readonly reason: string };
  readonly traces?: TraceIndex;
  readonly analyses?: PrecomputedAnalyses;
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}
export type NoteAnchor =
  | {
      readonly kind: 'entity';
      readonly entity: string;
      readonly key: string;
      readonly side: Side;
      readonly path: string;
      readonly contentHash: string;
      readonly lines?: LineRange;
    }
  | {
      readonly kind: 'lines';
      readonly side: Side;
      readonly path: string;
      readonly lines: LineRange;
      readonly linesHash: string;
    };
export interface ReviewNote {
  readonly id: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly anchor: NoteAnchor;
  readonly capture: { readonly head: string; readonly capturedAt: string };
}
export type NoteStatus = 'current' | 'outdated' | 'orphaned';

export interface FileDiffResult {
  readonly path: string;
  readonly differ: 'openspec' | 'markdown' | 'alloy' | 'java' | 'line';
  readonly changes: readonly SemanticChange[];
  readonly inventory?: string;
  readonly frontmatter?: readonly { readonly key: string; readonly status: 'added' | 'removed' | 'modified' | 'unchanged'; readonly oldValue?: string; readonly newValue?: string }[];
  readonly stateMachines?: readonly StateMachineDiffSummary[];
  readonly partiallyParsed?: boolean;
  readonly fallbackReason?: string;
  readonly durationMs?: number;
}
export interface StateMachineDiffSummary {
  readonly id: string;
  readonly origin: 'mermaid' | 'java';
  readonly verdict?: Verdict;
  readonly witness?: readonly string[];
  readonly mergedMermaid: string;
  readonly baseMermaid: string;
  readonly targetMermaid: string;
  readonly addedStates: readonly string[];
  readonly removedStates: readonly string[];
  readonly addedTransitions: readonly string[];
  readonly removedTransitions: readonly string[];
  readonly retargetedTransitions: readonly string[];
  readonly unreachableStates: readonly string[];
  readonly deadEnds: readonly string[];
  readonly tentativeRenames: readonly { readonly base: string; readonly target: string; readonly similarity: number }[];
  readonly guardedChanges: readonly { readonly from: string; readonly event: string; readonly to: string; readonly baseGuard?: string; readonly targetGuard?: string }[];
  readonly notRecognized?: string;
}

export interface OpenJmlRepoConfig {
  readonly sourcePath: string;
  readonly classPath: string;
  readonly specPath: string;
  readonly arithmetic: 'java' | 'safe' | 'bigint';
  readonly nullness: 'non_null' | 'nullable';
  readonly timeoutSec: number;
}

export interface SemanticChangesExport {
  readonly format: 'openspec-semantic-changes';
  readonly version: 1;
  readonly repository: { readonly name: string; readonly head: string; readonly branch: string | null };
  readonly capturedAt: string;
  readonly files: readonly {
    readonly path: string;
    readonly oldPath?: string;
    readonly status: FileStatus;
    readonly generated?: GeneratedInfo;
    readonly differ: string;
    readonly inventory?: string;
    readonly changes: readonly SemanticChange[];
  }[];
  readonly evidenceFlags: readonly { readonly flag: EvidenceFlag; readonly path: string; readonly changeId: string; readonly label: string }[];
  readonly traces?: TraceIndex;
}

export const MAX_CHANGED_FILES = 2000;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_LIVE_BYTES = 64 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 24 * 1024 * 1024;
export const MAX_VIEWED_MARKS = 20_000;
export const MAX_NOTES_PER_REPO = 1000;
export const MAX_NOTE_CHARS = 8000;
export const MAX_NOTE_REPOS = 20;

const SIDES = new Set<string>(['base', 'target']);
const BASES = new Set<string>(['text', 'syntactic', 'exact-finite', 'bounded', 'smt', 'openjml']);
const DIRECTIONS = new Set<string>(['equivalent', 'stronger', 'weaker', 'incomparable', 'unknown']);
const IMPACTS = new Set<string>([
  'breaks-callers', 'new-proof-obligation', 'fewer-instances', 'more-instances',
  'fewer-behaviors', 'more-behaviors', 'narrower-applicability', 'wider-applicability',
]);
const FLAGS = new Set<string>([
  'property-weakened', 'assumption-added', 'bound-reduced', 'obligation-skipped',
  'check-removed', 'assertion-removed', 'trace-stale', 'trace-missing', 'trace-dangling',
]);
const KINDS = new Set<string>(['added', 'removed', 'modified', 'renamed', 'moved', 'reformatted', 'unclassified']);
const MATCHES = new Set<string>(['key', 'tentative', 'confirmed']);
const FILE_STATUSES = new Set<string>(['modified', 'added', 'deleted', 'renamed', 'untracked', 'type-changed']);

function safeString(value: unknown, maxLen = 4096): string | null {
  return typeof value === 'string' && value.length <= maxLen ? value : null;
}

function validateFileSide(value: unknown): FileSideInfo | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const sha256 = safeString(v.sha256, 128);
  if (sha256 === null || typeof v.size !== 'number' || !Number.isSafeInteger(v.size) || v.size < 0) return undefined;
  const text = typeof v.text === 'string' && v.text.length <= MAX_FILE_BYTES ? v.text : undefined;
  return {
    sha256,
    size: v.size,
    ...(text !== undefined ? { text } : {}),
    ...(v.oversize === true ? { oversize: true } : {}),
    ...(typeof v.unreadable === 'string' ? { unreadable: v.unreadable.slice(0, 512) } : {}),
  };
}

/** Rebuild and bound a ChangeSet at the untrusted JSON/message boundary. */
export function validateChangeSet(value: unknown): ChangeSet | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.format !== 'openspec-review' || v.version !== 1) return null;
  if (!v.repository || typeof v.repository !== 'object') return null;
  const repo = v.repository as Record<string, unknown>;
  const name = safeString(repo.name, 512);
  const head = safeString(repo.head, 128);
  const branch = repo.branch === null ? null : safeString(repo.branch, 512);
  const capturedAt = safeString(v.capturedAt, 64);
  if (name === null || head === null || branch === null && repo.branch !== null || capturedAt === null) return null;
  if (!Array.isArray(v.files)) return null;
  const files: FileChange[] = [];
  let totalText = 0;
  for (const entry of v.files.slice(0, MAX_CHANGED_FILES)) {
    if (!entry || typeof entry !== 'object') continue;
    const f = entry as Record<string, unknown>;
    const path = safeString(f.path, 4096);
    if (!path || path.startsWith('/') || path.includes('\0') || path.split('/').includes('..')) continue;
    const status = typeof f.status === 'string' && FILE_STATUSES.has(f.status) ? f.status as FileStatus : null;
    if (!status) continue;
    const oldPath = safeString(f.oldPath, 4096);
    const validOld = oldPath && !oldPath.startsWith('/') && !oldPath.includes('\0') && !oldPath.split('/').includes('..') ? oldPath : undefined;
    const base = validateFileSide(f.base);
    const target = validateFileSide(f.target);
    totalText += (base?.text?.length ?? 0) + (target?.text?.length ?? 0);
    if (totalText > MAX_LIVE_BYTES) return null;
    let generated: GeneratedInfo | undefined;
    if (f.generated && typeof f.generated === 'object') {
      const g = f.generated as Record<string, unknown>;
      if ((g.source === 'path' || g.source === 'attribute' || g.source === 'content') && typeof g.pattern === 'string') {
        generated = { source: g.source, pattern: g.pattern.slice(0, 256) };
      }
    }
    files.push({
      path,
      ...(validOld ? { oldPath: validOld } : {}),
      status,
      ...(f.renameMatch === 'git' || f.renameMatch === 'tentative' ? { renameMatch: f.renameMatch } : {}),
      binary: Boolean(f.binary),
      ...(f.submodule === true ? { submodule: true } : {}),
      ...(f.symlink === true ? { symlink: true } : {}),
      ...(f.stale === true ? { stale: true } : {}),
      ...(generated ? { generated } : {}),
      ...(base ? { base } : {}),
      ...(target ? { target } : {}),
    });
  }
  let truncated: { readonly files: number; readonly reason: string } | undefined;
  if (v.truncated && typeof v.truncated === 'object') {
    const t = v.truncated as Record<string, unknown>;
    if (typeof t.files === 'number' && Number.isSafeInteger(t.files) && t.files >= 0 && typeof t.reason === 'string') {
      truncated = { files: t.files, reason: t.reason.slice(0, 512) };
    }
  }
  const traces = validateTraceIndex(v.traces);
  const analyses = v.analyses && typeof v.analyses === 'object' && !Array.isArray(v.analyses) ? v.analyses as PrecomputedAnalyses : undefined;
  return {
    format: 'openspec-review',
    version: 1,
    repository: { name, head, branch },
    capturedAt,
    files,
    ...(truncated ? { truncated } : {}),
    ...(traces ? { traces } : {}),
    ...(analyses ? { analyses } : {}),
  };
}

export function validateTraceIndex(value: unknown): TraceIndex | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.references)) return undefined;
  const references: TraceReference[] = [];
  for (const item of v.references.slice(0, 5000)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = safeString(r.id, 128);
    const path = safeString(r.path, 4096);
    if (!id || !path || typeof r.line !== 'number' || !Number.isSafeInteger(r.line) || r.line < 1) continue;
    if (r.kind !== 'java-annotation' && r.kind !== 'ts-call' && r.kind !== 'alloy-command') continue;
    references.push({
      id,
      path,
      line: r.line,
      kind: r.kind,
      ...(typeof r.symbol === 'string' ? { symbol: r.symbol.slice(0, 256) } : {}),
      isTest: Boolean(r.isTest),
    });
  }
  return { references, ...(v.truncated === true ? { truncated: true } : {}) };
}

export function validateSemanticChange(value: unknown): SemanticChange | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const id = safeString(v.id, 512);
  const entity = safeString(v.entity, 128);
  const key = safeString(v.key, 512);
  const label = safeString(v.label, 1024);
  const kind = typeof v.kind === 'string' && KINDS.has(v.kind) ? v.kind as ChangeKind : null;
  if (!id || !entity || !key || !label || !kind) return null;
  const anchors: Anchor[] = [];
  if (Array.isArray(v.anchors)) {
    for (const a of v.anchors.slice(0, 64)) {
      if (!a || typeof a !== 'object') continue;
      const ar = a as Record<string, unknown>;
      if (typeof ar.side !== 'string' || !SIDES.has(ar.side)) continue;
      const path = safeString(ar.path, 4096);
      if (!path || typeof ar.from !== 'number' || typeof ar.to !== 'number' || typeof ar.line !== 'number') continue;
      anchors.push({ side: ar.side as Side, path, from: Math.max(0, Math.floor(ar.from)), to: Math.max(0, Math.floor(ar.to)), line: Math.max(1, Math.floor(ar.line)) });
    }
  }
  const facets: Facet[] = [];
  if (Array.isArray(v.facets)) {
    for (const f of v.facets.slice(0, 64)) {
      if (!f || typeof f !== 'object') continue;
      const fr = f as Record<string, unknown>;
      const name = safeString(fr.name, 256);
      if (!name) continue;
      facets.push({
        name,
        ...(typeof fr.before === 'string' ? { before: fr.before.slice(0, 4096) } : {}),
        ...(typeof fr.after === 'string' ? { after: fr.after.slice(0, 4096) } : {}),
      });
    }
  }
  let verdict: Verdict | undefined;
  if (v.verdict && typeof v.verdict === 'object') {
    const vr = v.verdict as Record<string, unknown>;
    if (typeof vr.direction === 'string' && DIRECTIONS.has(vr.direction) && typeof vr.basis === 'string' && BASES.has(vr.basis)) {
      verdict = {
        direction: vr.direction as Direction,
        basis: vr.basis as Basis,
        impact: Array.isArray(vr.impact) ? vr.impact.filter((x): x is Impact => typeof x === 'string' && IMPACTS.has(x)) : [],
        assumptions: Array.isArray(vr.assumptions) ? vr.assumptions.filter((x): x is string => typeof x === 'string').slice(0, 32).map((s) => s.slice(0, 512)) : [],
        ...(typeof vr.scope === 'string' ? { scope: vr.scope.slice(0, 512) } : {}),
        ...(typeof vr.tool === 'string' ? { tool: vr.tool.slice(0, 256) } : {}),
      };
    }
  }
  const evidence = Array.isArray(v.evidence) ? v.evidence.filter((x): x is EvidenceFlag => typeof x === 'string' && FLAGS.has(x)) : [];
  const children = Array.isArray(v.children) ? v.children.filter((x): x is string => typeof x === 'string').slice(0, 512) : [];
  return {
    id,
    entity,
    key,
    label,
    kind,
    ...(typeof v.match === 'string' && MATCHES.has(v.match) ? { match: v.match as MatchProvenance } : {}),
    anchors,
    facets,
    ...(verdict ? { verdict } : {}),
    evidence,
    children,
  };
}

export function validateSemanticChangesExport(value: unknown): SemanticChangesExport | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.format !== 'openspec-semantic-changes' || v.version !== 1) return null;
  if (!v.repository || typeof v.repository !== 'object') return null;
  const repo = v.repository as Record<string, unknown>;
  const name = safeString(repo.name, 512);
  const head = safeString(repo.head, 128);
  const branch = repo.branch === null ? null : safeString(repo.branch, 512);
  const capturedAt = safeString(v.capturedAt, 64);
  if (name === null || head === null || (branch === null && repo.branch !== null) || capturedAt === null) return null;
  if (!Array.isArray(v.files)) return null;
  const files: SemanticChangesExport['files'][number][] = [];
  for (const item of v.files.slice(0, MAX_CHANGED_FILES)) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const path = safeString(f.path, 4096);
    const status = typeof f.status === 'string' && FILE_STATUSES.has(f.status) ? f.status as FileStatus : null;
    const differ = safeString(f.differ, 64);
    if (!path || !status || !differ) continue;
    const changes = Array.isArray(f.changes) ? f.changes.slice(0, 5000).map(validateSemanticChange).filter((c): c is SemanticChange => c !== null) : [];
    files.push({
      path,
      ...(typeof f.oldPath === 'string' ? { oldPath: f.oldPath.slice(0, 4096) } : {}),
      status,
      differ,
      ...(typeof f.inventory === 'string' ? { inventory: f.inventory.slice(0, 1024) } : {}),
      changes,
    });
  }
  const evidenceFlags: SemanticChangesExport['evidenceFlags'][number][] = [];
  if (Array.isArray(v.evidenceFlags)) {
    for (const item of v.evidenceFlags.slice(0, 5000)) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      if (typeof e.flag !== 'string' || !FLAGS.has(e.flag)) continue;
      const path = safeString(e.path, 4096);
      const changeId = safeString(e.changeId, 512);
      const label = safeString(e.label, 1024);
      if (!path || !changeId || !label) continue;
      evidenceFlags.push({ flag: e.flag as EvidenceFlag, path, changeId, label });
    }
  }
  const traces = validateTraceIndex(v.traces);
  return {
    format: 'openspec-semantic-changes',
    version: 1,
    repository: { name, head, branch },
    capturedAt,
    files,
    evidenceFlags,
    ...(traces ? { traces } : {}),
  };
}

/** Deterministic non-cryptographic content hash for note anchors (never stores source text). */
export function anchorContentHash(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + i), 2246822519);
  }
  return `${normalized.length}-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}
