import { CANONICAL_ID_RE, attachTraceFlags, evaluateTraceFlags } from './traceability';
import type { TraceFlagFinding } from './traceability';
import type {
  ChangeSet,
  EvidenceFlag,
  FileChange,
  FileDiffResult,
  SemanticChange,
  SemanticChangesExport,
} from './types';

export interface ChangeOverview {
  readonly meaning: {
    readonly requirementsStronger: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly requirementsWeaker: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly requirementsRemoved: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly alloyFindings: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly breakingContracts: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly stateMachineChanges: readonly { readonly path: string; readonly change: SemanticChange }[];
    readonly inventories: readonly { readonly path: string; readonly status: string; readonly inventory: string }[];
  };
  readonly evidenceFlags: readonly {
    readonly flag: EvidenceFlag;
    readonly path: string;
    readonly changeId: string;
    readonly label: string;
  }[];
  readonly traceFindings: readonly TraceFlagFinding[];
  readonly unclassified: readonly { readonly path: string; readonly change: SemanticChange }[];
  readonly generatedFiles: readonly FileChange[];
  readonly totalSemanticFiles: number;
  readonly totalSemanticChanges: number;
}

/**
 * Post-pass across all OpenSpec/Markdown diffs: if a canonical `[ID]` was removed from one spec
 * and added in another spec, reclassify both sides into a cross-file `moved` change.
 */
export function resolveCrossFileRequirementMoves(diffs: readonly FileDiffResult[]): FileDiffResult[] {
  const removedById = new Map<string, { path: string; change: SemanticChange }>();
  const addedById = new Map<string, { path: string; change: SemanticChange }>();

  for (const d of diffs) {
    if (d.differ !== 'openspec' && d.differ !== 'markdown') continue;
    for (const c of d.changes) {
      if ((c.entity === 'requirement' || c.entity === 'scenario') && CANONICAL_ID_RE.test(c.key)) {
        if (c.kind === 'removed') removedById.set(c.key, { path: d.path, change: c });
        if (c.kind === 'added') addedById.set(c.key, { path: d.path, change: c });
      }
    }
  }

  const movedIds = new Set<string>();
  for (const id of removedById.keys()) {
    const rem = removedById.get(id)!;
    const add = addedById.get(id);
    if (add && rem.path !== add.path) movedIds.add(id);
  }
  if (!movedIds.size) return diffs.slice();

  return diffs.map((d) => ({
    ...d,
    changes: d.changes.map((c): SemanticChange => {
      if (!movedIds.has(c.key)) return c;
      const rem = removedById.get(c.key)!;
      const add = addedById.get(c.key)!;
      if (c.kind === 'added' && d.path === add.path) {
        return {
          ...c,
          kind: 'moved',
          match: 'key',
          anchors: [...rem.change.anchors, ...c.anchors],
          facets: [...c.facets, { name: 'moved-from', before: rem.path, after: add.path }],
          evidence: c.evidence.filter((e) => e !== 'property-weakened'),
        };
      }
      if (c.kind === 'removed' && d.path === rem.path) {
        return {
          ...c,
          kind: 'moved',
          match: 'key',
          anchors: [...c.anchors, ...add.change.anchors],
          facets: [...c.facets, { name: 'moved-to', before: rem.path, after: add.path }],
          evidence: c.evidence.filter((e) => e !== 'property-weakened'),
          verdict: undefined,
        };
      }
      return c;
    }),
  }));
}

/** Build the repository-wide overview of meaning changes, evidence flags, traceability, and unclassified edits. */
export function buildChangeOverview(
  changeSet: ChangeSet,
  rawFileDiffs: readonly FileDiffResult[],
): { readonly overview: ChangeOverview; readonly enrichedDiffs: readonly FileDiffResult[] } {
  const generatedPaths = new Set(changeSet.files.filter((f) => Boolean(f.generated)).map((f) => f.path));
  const generatedFiles = changeSet.files.filter((f) => Boolean(f.generated));

  const movedDiffs = resolveCrossFileRequirementMoves(rawFileDiffs);
  const traceFindings = evaluateTraceFlags(movedDiffs, changeSet.files, changeSet.traces);
  const enrichedDiffs = attachTraceFlags(movedDiffs, traceFindings);

  const requirementsStronger: { path: string; change: SemanticChange }[] = [];
  const requirementsWeaker: { path: string; change: SemanticChange }[] = [];
  const requirementsRemoved: { path: string; change: SemanticChange }[] = [];
  const alloyFindings: { path: string; change: SemanticChange }[] = [];
  const breakingContracts: { path: string; change: SemanticChange }[] = [];
  const stateMachineChanges: { path: string; change: SemanticChange }[] = [];
  const inventories: { path: string; status: string; inventory: string }[] = [];
  const evidenceFlags: { flag: EvidenceFlag; path: string; changeId: string; label: string }[] = [];
  const unclassified: { path: string; change: SemanticChange }[] = [];

  const fileByPath = new Map(changeSet.files.map((f) => [f.path, f]));
  let totalSemanticChanges = 0;

  for (const diff of enrichedDiffs) {
    if (generatedPaths.has(diff.path)) continue; // Generated files are excluded from semantic counts
    const fileMeta = fileByPath.get(diff.path);
    if (diff.inventory) {
      inventories.push({ path: diff.path, status: fileMeta?.status ?? 'added', inventory: diff.inventory });
    }
    for (const c of diff.changes) {
      if (c.kind !== 'reformatted') totalSemanticChanges++;
      if (c.kind === 'unclassified') unclassified.push({ path: diff.path, change: c });

      if (c.entity === 'requirement' || c.entity === 'scenario' || c.entity === 'ears-clause') {
        if (c.kind === 'removed') requirementsRemoved.push({ path: diff.path, change: c });
        else if (c.verdict?.direction === 'stronger') requirementsStronger.push({ path: diff.path, change: c });
        else if (c.verdict?.direction === 'weaker') requirementsWeaker.push({ path: diff.path, change: c });
      }
      if (c.entity.startsWith('alloy-') && c.kind !== 'reformatted') {
        alloyFindings.push({ path: diff.path, change: c });
      }
      if ((c.entity === 'jml-case' || c.entity === 'jml-clause') && c.verdict?.impact.includes('breaks-callers')) {
        breakingContracts.push({ path: diff.path, change: c });
      }
      if (c.entity === 'sm-state' || c.entity === 'sm-transition') {
        stateMachineChanges.push({ path: diff.path, change: c });
      }
      for (const flag of c.evidence) {
        evidenceFlags.push({ flag, path: diff.path, changeId: c.id, label: c.label });
      }
    }
  }

  return {
    enrichedDiffs,
    overview: {
      meaning: {
        requirementsStronger,
        requirementsWeaker,
        requirementsRemoved,
        alloyFindings,
        breakingContracts,
        stateMachineChanges,
        inventories,
      },
      evidenceFlags,
      traceFindings,
      unclassified,
      generatedFiles,
      totalSemanticFiles: changeSet.files.filter((f) => !f.generated).length,
      totalSemanticChanges,
    },
  };
}

/** Build the machine-readable `semantic-changes.json` export so agents and reviewers share one account. */
export function buildSemanticChangesExport(
  changeSet: ChangeSet,
  enrichedDiffs: readonly FileDiffResult[],
  overview: ChangeOverview,
): SemanticChangesExport {
  const diffByPath = new Map(enrichedDiffs.map((d) => [d.path, d]));
  return {
    format: 'openspec-semantic-changes',
    version: 1,
    repository: changeSet.repository,
    capturedAt: changeSet.capturedAt,
    files: changeSet.files.map((f) => {
      const d = diffByPath.get(f.path);
      return {
        path: f.path,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
        status: f.status,
        ...(f.generated ? { generated: f.generated } : {}),
        differ: d?.differ ?? 'line',
        ...(d?.inventory ? { inventory: d.inventory } : {}),
        changes: f.generated ? [] : (d?.changes ?? []),
      };
    }),
    evidenceFlags: overview.evidenceFlags,
    ...(changeSet.traces ? { traces: changeSet.traces } : {}),
  };
}
