import { javaLanguage } from '@codemirror/lang-java';
import { parseAlloyDocument } from '../alloy-document';
import type { EvidenceFlag, FileChange, FileDiffResult, SemanticChange, TraceIndex, TraceReference } from './types';

export const CANONICAL_ID_RE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface TraceConfig {
  readonly javaAnnotation: string;
  readonly tsFunction: string;
}

export const DEFAULT_TRACE_CONFIG: TraceConfig = {
  javaAnnotation: 'SpecTrace',
  tsFunction: 'traceSpec',
};

/** Validate configurable annotation/function identifiers (never arbitrary regular expressions). */
export function validateTraceConfig(input?: Partial<TraceConfig>): TraceConfig {
  const javaAnnotation = input?.javaAnnotation && VALID_IDENT_RE.test(input.javaAnnotation) ? input.javaAnnotation : DEFAULT_TRACE_CONFIG.javaAnnotation;
  const tsFunction = input?.tsFunction && VALID_IDENT_RE.test(input.tsFunction) ? input.tsFunction : DEFAULT_TRACE_CONFIG.tsFunction;
  return { javaAnnotation, tsFunction };
}

export function isTestFilePath(path: string): boolean {
  const p = path.toLowerCase();
  return /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(p) || /(?:test|spec)\.(?:java|ts|tsx|js|jsx|mts|cts|als)$/.test(p);
}

function lineAtOffset(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === '\n') line++;
  return line;
}

function unquoteStringLiteral(raw: string): string {
  if (raw.length < 2) return '';
  return raw.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}

/** Extract `@SpecTrace("ID")`, `@SpecTrace({"A","B"})`, and `@SpecTrace(value = ...)` from Lezer Java annotation nodes. */
export function extractJavaTraces(source: string, path: string, annotationName = 'SpecTrace'): TraceReference[] {
  if (!VALID_IDENT_RE.test(annotationName)) return [];
  const norm = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const tree = javaLanguage.parser.parse(norm);
  const refs: TraceReference[] = [];
  const isTest = isTestFilePath(path);

  tree.iterate({
    enter(ref) {
      if (ref.name !== 'Annotation') return;
      const node = ref.node;
      const raw = norm.slice(node.from, node.to);
      // Verify the annotation name node matches `annotationName` (optionally qualified, e.g. pkg.SpecTrace)
      const nameMatch = /^@\s*(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)\s*\(/.exec(raw);
      if (!nameMatch || nameMatch[1] !== annotationName) return;

      // Walk StringLiteral nodes inside the annotation's ArgumentList only (ignores comments & non-annotations)
      const argList = node.getChild('AnnotationArgumentList');
      if (!argList) return;
      const cursor = argList.cursor();
      const visit = (): void => {
        if (cursor.name === 'StringLiteral') {
          const val = unquoteStringLiteral(norm.slice(cursor.from, cursor.to));
          if (CANONICAL_ID_RE.test(val)) {
            refs.push({
              id: val,
              path,
              line: lineAtOffset(norm, cursor.from),
              kind: 'java-annotation',
              symbol: `@${annotationName}`,
              isTest,
            });
          }
        }
        if (cursor.firstChild()) {
          do { visit(); } while (cursor.nextSibling());
          cursor.parent();
        }
      };
      visit();
    },
  });

  return refs;
}

/**
 * Extract `traceSpec("ID", ...)` calls from TypeScript/JavaScript using a comment- and string-aware lexical scanner.
 * IDs inside comments or unrelated string literals never count.
 */
export function extractTypeScriptTraces(source: string, path: string, functionName = 'traceSpec'): TraceReference[] {
  if (!VALID_IDENT_RE.test(functionName)) return [];
  const norm = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const refs: TraceReference[] = [];
  const isTest = isTestFilePath(path);

  interface TsTok { readonly kind: 'ident' | 'str' | 'punct'; readonly text: string; readonly from: number; readonly line: number }
  const tokens: TsTok[] = [];
  let i = 0;
  let line = 1;
  while (i < norm.length) {
    const c = norm[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    // Line comment
    if (c === '/' && norm[i + 1] === '/') {
      const nl = norm.indexOf('\n', i + 2);
      i = nl < 0 ? norm.length : nl;
      continue;
    }
    // Block comment
    if (c === '/' && norm[i + 1] === '*') {
      const end = norm.indexOf('*/', i + 2);
      const slice = norm.slice(i, end < 0 ? norm.length : end + 2);
      line += slice.split('\n').length - 1;
      i = end < 0 ? norm.length : end + 2;
      continue;
    }
    // String or template literal
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      const start = i;
      const startLine = line;
      i++;
      while (i < norm.length) {
        if (norm[i] === '\n') line++;
        if (norm[i] === '\\') { i += 2; continue; }
        if (norm[i] === quote) { i++; break; }
        i++;
      }
      tokens.push({ kind: 'str', text: norm.slice(start, i), from: start, line: startLine });
      continue;
    }
    // Identifier
    const idm = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(norm.slice(i));
    if (idm) {
      tokens.push({ kind: 'ident', text: idm[0], from: i, line });
      i += idm[0].length;
      continue;
    }
    tokens.push({ kind: 'punct', text: c, from: i, line });
    i++;
  }

  for (let t = 0; t + 2 < tokens.length; t++) {
    if (tokens[t].kind !== 'ident' || tokens[t].text !== functionName) continue;
    // Ignore declaration `function traceSpec(` or property definition `traceSpec:`
    if (t > 0 && tokens[t - 1].kind === 'ident' && tokens[t - 1].text === 'function') continue;
    if (tokens[t + 1].kind !== 'punct' || tokens[t + 1].text !== '(') continue;
    // Scan first argument (string literal or array of string literals `[ "A", "B" ]`)
    let cursor = t + 2;
    if (tokens[cursor]?.kind === 'str') {
      const val = unquoteStringLiteral(tokens[cursor].text);
      if (CANONICAL_ID_RE.test(val)) {
        refs.push({ id: val, path, line: tokens[cursor].line, kind: 'ts-call', symbol: functionName, isTest });
      }
    } else if (tokens[cursor]?.kind === 'punct' && tokens[cursor].text === '[') {
      cursor++;
      while (cursor < tokens.length && !(tokens[cursor].kind === 'punct' && tokens[cursor].text === ']')) {
        if (tokens[cursor].kind === 'str') {
          const val = unquoteStringLiteral(tokens[cursor].text);
          if (CANONICAL_ID_RE.test(val)) {
            refs.push({ id: val, path, line: tokens[cursor].line, kind: 'ts-call', symbol: functionName, isTest });
          }
        }
        cursor++;
      }
    }
  }
  return refs;
}

/** Extract Alloy command trace tags (e.g. `// [RING-MUTEX]`) using the Phase 3 Alloy lexer. */
export function extractAlloyTraces(source: string, path: string): TraceReference[] {
  const doc = parseAlloyDocument(source, `file:///${path.replace(/^\/+/, '')}`);
  const refs: TraceReference[] = [];
  for (const def of doc.definitions) {
    if ((def.kind !== 'run' && def.kind !== 'check') || !def.traceTags?.length) continue;
    for (const id of def.traceTags) {
      if (CANONICAL_ID_RE.test(id)) {
        refs.push({
          id,
          path,
          line: def.line,
          kind: 'alloy-command',
          symbol: def.title,
          isTest: true,
        });
      }
    }
  }
  return refs;
}

/** Extract trace references from any supported source file according to its extension. */
export function extractTracesFromFile(source: string, path: string, config: TraceConfig = DEFAULT_TRACE_CONFIG): TraceReference[] {
  const lower = path.toLowerCase();
  if (lower.endsWith('.java') || lower.endsWith('.jml')) return extractJavaTraces(source, path, config.javaAnnotation);
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) return extractTypeScriptTraces(source, path, config.tsFunction);
  if (lower.endsWith('.als')) return extractAlloyTraces(source, path);
  return [];
}

export interface TraceFlagFinding {
  readonly flag: Extract<EvidenceFlag, 'trace-stale' | 'trace-missing' | 'trace-dangling'>;
  readonly id: string;
  readonly specPath: string;
  readonly changeId: string;
  readonly label: string;
  readonly references: readonly TraceReference[];
}

/** Compute `trace-stale`, `trace-missing`, and `trace-dangling` flags relative to a repository's semantic diff. */
export function evaluateTraceFlags(
  fileDiffs: readonly FileDiffResult[],
  changedFiles: readonly FileChange[],
  traceIndex: TraceIndex | undefined,
): TraceFlagFinding[] {
  if (!traceIndex) return [];
  const findings: TraceFlagFinding[] = [];
  const refsById = new Map<string, TraceReference[]>();
  for (const ref of traceIndex.references) {
    const list = refsById.get(ref.id) ?? [];
    list.push(ref);
    refsById.set(ref.id, list);
  }
  const changedPaths = new Set(changedFiles.map((f) => f.path));

  for (const diff of fileDiffs) {
    if (diff.differ !== 'openspec' && diff.differ !== 'markdown') continue;
    for (const change of diff.changes) {
      if (change.entity !== 'requirement' && change.entity !== 'scenario') continue;
      if (!CANONICAL_ID_RE.test(change.key)) continue;
      const refs = refsById.get(change.key) ?? [];

      if (change.kind === 'added') {
        if (refs.length === 0) {
          findings.push({
            flag: 'trace-missing',
            id: change.key,
            specPath: diff.path,
            changeId: change.id,
            label: `New ${change.entity} [${change.key}] has no traced test or check`,
            references: [],
          });
        }
      } else if (change.kind === 'removed' || change.kind === 'renamed') {
        if (refs.length > 0) {
          findings.push({
            flag: 'trace-dangling',
            id: change.key,
            specPath: diff.path,
            changeId: change.id,
            label: `${change.kind === 'removed' ? 'Removed' : 'Renamed'} ${change.entity} [${change.key}] is still referenced by ${refs.length} trace${refs.length === 1 ? '' : 's'}`,
            references: refs,
          });
        }
      } else if (change.kind === 'modified') {
        if (refs.length > 0) {
          const testRefs = refs.filter((r) => r.isTest);
          const relevant = testRefs.length > 0 ? testRefs : refs;
          const anyChanged = relevant.some((r) => changedPaths.has(r.path));
          if (!anyChanged) {
            findings.push({
              flag: 'trace-stale',
              id: change.key,
              specPath: diff.path,
              changeId: change.id,
              label: `Modified ${change.entity} [${change.key}], but none of its ${relevant.length} traced test${relevant.length === 1 ? '' : 's'} changed`,
              references: relevant,
            });
          }
        }
      }
    }
  }
  return findings;
}

/** Attach computed trace flags directly onto matching SemanticChange records. */
export function attachTraceFlags(
  fileDiffs: readonly FileDiffResult[],
  findings: readonly TraceFlagFinding[],
): FileDiffResult[] {
  if (!findings.length) return fileDiffs.slice();
  const byChange = new Map<string, EvidenceFlag[]>();
  for (const f of findings) {
    const key = `${f.specPath}::${f.changeId}`;
    const list = byChange.get(key) ?? [];
    if (!list.includes(f.flag)) list.push(f.flag);
    byChange.set(key, list);
  }
  return fileDiffs.map((diff) => ({
    ...diff,
    changes: diff.changes.map((c): SemanticChange => {
      const extra = byChange.get(`${diff.path}::${c.id}`);
      if (!extra?.length) return c;
      return { ...c, evidence: Array.from(new Set([...c.evidence, ...extra])) };
    }),
  }));
}
