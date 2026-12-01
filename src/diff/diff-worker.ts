import { parseDocument } from '../document';
import { diffAlloyDocuments } from './alloy-diff';
import { diffJavaDocuments } from './java-diff';
import { diffJmlContracts } from './jml-diff';
import { diffMarkdownDocuments } from './markdown-diff';
import { diffStateMachines, extractJavaStateMachines, extractMermaidStateMachine } from './state-machine';
import type { StateMachine } from './state-machine';
import type { FileDiffResult, SemanticChange, StateMachineDiffSummary } from './types';

export interface DiffWorkerRequest {
  readonly id: string;
  readonly path: string;
  readonly baseText?: string;
  readonly targetText?: string;
}

export interface DiffWorkerResponse {
  readonly id: string;
  readonly result: FileDiffResult;
}

/** Run the appropriate semantic differ for any single file, with isolated failure fallback to line diff. */
export function diffFileContent(
  path: string,
  baseText: string | undefined,
  targetText: string | undefined,
): FileDiffResult {
  const start = performance.now();
  const lower = path.toLowerCase();
  try {
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
      const md = diffMarkdownDocuments(path, baseText, targetText);
      const changes: SemanticChange[] = [...md.changes];
      const stateMachines: StateMachineDiffSummary[] = [];

      // Also diff embedded Alloy fences and Mermaid stateDiagram fences
      const url = `file:///${path.replace(/^\/+/, '')}`;
      const baseDoc = baseText !== undefined ? parseDocument(baseText, url) : null;
      const targetDoc = targetText !== undefined ? parseDocument(targetText, url) : null;

      // Alloy fences
      const bAlloy = (baseDoc?.fences ?? []).filter((f) => f.language === 'alloy' || f.language === 'als');
      const tAlloy = (targetDoc?.fences ?? []).filter((f) => f.language === 'alloy' || f.language === 'als');
      const maxAlloy = Math.max(bAlloy.length, tAlloy.length);
      for (let i = 0; i < maxAlloy; i++) {
        const bf = bAlloy[i]?.source;
        const tf = tAlloy[i]?.source;
        if (bf === tf) continue;
        const sub = diffAlloyDocuments(`${path}#alloy-${i + 1}`, bf, tf);
        for (const c of sub.changes) {
          changes.push({ ...c, id: `fence-${i}-${c.id}` });
        }
      }

      // Mermaid stateDiagram fences
      const extractMermaids = (doc: ReturnType<typeof parseDocument> | null): StateMachine[] => {
        if (!doc) return [];
        const out: StateMachine[] = [];
        let idx = 0;
        for (const f of doc.fences) {
          if (f.language !== 'mermaid') continue;
          idx++;
          const sm = extractMermaidStateMachine(f.source, `mermaid-${idx}`, path, f.line);
          if (sm) out.push(sm);
        }
        return out;
      };
      const bSms = extractMermaids(baseDoc);
      const tSms = extractMermaids(targetDoc);
      const maxSm = Math.max(bSms.length, tSms.length);
      for (let i = 0; i < maxSm; i++) {
        if (!bSms[i] && !tSms[i]) continue;
        const smDiff = diffStateMachines(path, bSms[i] ?? null, tSms[i] ?? null);
        if (smDiff.changes.length > 0 || smDiff.summary.guardedChanges.length > 0) {
          stateMachines.push(smDiff.summary);
          changes.push(...smDiff.changes);
        }
      }

      return {
        ...md,
        changes,
        ...(stateMachines.length ? { stateMachines } : {}),
        durationMs: Math.round(performance.now() - start),
      };
    }

    if (lower.endsWith('.als')) {
      const res = diffAlloyDocuments(path, baseText, targetText);
      return { ...res, durationMs: Math.round(performance.now() - start) };
    }

    if (lower.endsWith('.java') || lower.endsWith('.jml')) {
      const javaRes = diffJavaDocuments(path, baseText, targetText);
      const jmlRes = diffJmlContracts(path, javaRes.baseDoc, javaRes.targetDoc, javaRes.declMatches);

      // Extract & diff Java state machines (Phase 7)
      const bSms = javaRes.baseDoc ? extractJavaStateMachines(javaRes.baseDoc, path) : [];
      const tSms = javaRes.targetDoc ? extractJavaStateMachines(javaRes.targetDoc, path) : [];
      const smSummaries: StateMachineDiffSummary[] = [];
      const smChanges: SemanticChange[] = [];
      const bById = new Map(bSms.map((m) => [m.id, m]));
      const tById = new Map(tSms.map((m) => [m.id, m]));
      for (const id of new Set([...bById.keys(), ...tById.keys()])) {
        const smDiff = diffStateMachines(path, bById.get(id) ?? null, tById.get(id) ?? null);
        if (smDiff.changes.length > 0 || smDiff.summary.notRecognized) {
          smSummaries.push(smDiff.summary);
          smChanges.push(...smDiff.changes);
        }
      }

      return {
        path,
        differ: 'java',
        changes: [...javaRes.changes, ...jmlRes.changes, ...smChanges],
        ...(javaRes.inventory ? { inventory: javaRes.inventory } : {}),
        ...(javaRes.partiallyParsed ? { partiallyParsed: true } : {}),
        ...(javaRes.fallbackReason ? { fallbackReason: javaRes.fallbackReason } : {}),
        ...(smSummaries.length ? { stateMachines: smSummaries } : {}),
        durationMs: Math.round(performance.now() - start),
      };
    }

    // Other file types: line diff with explicit unclassified entry if content changed
    const changes: SemanticChange[] = baseText === targetText
      ? []
      : [{
          id: `line-${path}`,
          entity: 'file',
          key: path,
          label: `Line diff (${path})`,
          kind: baseText === undefined ? 'added' : targetText === undefined ? 'removed' : 'unclassified',
          anchors: [
            ...(baseText !== undefined ? [{ side: 'base' as const, path, from: 0, to: baseText.length, line: 1 }] : []),
            ...(targetText !== undefined ? [{ side: 'target' as const, path, from: 0, to: targetText.length, line: 1 }] : []),
          ],
          facets: [],
          evidence: [],
          children: [],
        }];
    return { path, differ: 'line', changes, durationMs: Math.round(performance.now() - start) };
  } catch (err) {
    // Isolated failure invariant: a failing differ falls back to line diff without crashing the workspace
    return {
      path,
      differ: 'line',
      changes: [{
        id: `fallback-${path}`,
        entity: 'file',
        key: path,
        label: `Line diff fallback (${path})`,
        kind: 'unclassified',
        anchors: [],
        facets: [],
        evidence: [],
        children: [],
      }],
      fallbackReason: err instanceof Error ? err.message : String(err),
      durationMs: Math.round(performance.now() - start),
    };
  }
}

// Wire module worker message listener when running inside a Web Worker context
if (typeof self !== 'undefined' && typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' && typeof document === 'undefined') {
  self.addEventListener('message', (event: MessageEvent<DiffWorkerRequest>) => {
    const req = event.data;
    if (!req || typeof req.id !== 'string' || typeof req.path !== 'string') return;
    const result = diffFileContent(req.path, req.baseText, req.targetText);
    const response: DiffWorkerResponse = { id: req.id, result };
    (self as unknown as { postMessage(msg: DiffWorkerResponse): void }).postMessage(response);
  });
}
