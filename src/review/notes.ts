import { anchorContentHash } from '../diff/types';
import type { ChangeSet, LineRange, ReviewNote, SemanticChange, Side } from '../diff/types';
import { evaluateNoteStatus } from './storage-model';

const MAX_EXCERPT_LINES = 40;

/** Create a ReviewNote anchored to a SemanticChange entity (stores content hash, never source text). */
export function createEntityNote(
  body: string,
  change: SemanticChange,
  side: Side,
  path: string,
  sourceText: string | undefined,
  capture: { readonly head: string; readonly capturedAt: string },
): ReviewNote {
  const now = new Date().toISOString();
  const anchor = change.anchors.find((a) => a.side === side) ?? change.anchors[0];
  let contentHash = anchorContentHash(`${change.entity}:${change.key}:${change.label}`);
  let lines: LineRange | undefined;
  if (anchor && sourceText !== undefined) {
    const snippet = sourceText.slice(anchor.from, anchor.to);
    if (snippet) contentHash = anchorContentHash(snippet);
    const start = sourceText.slice(0, anchor.from).split('\n').length;
    const end = sourceText.slice(0, anchor.to).split('\n').length;
    lines = { start, end: Math.max(start, end) };
  } else if (anchor) {
    lines = { start: anchor.line, end: anchor.line };
  }
  return {
    id: `note-${crypto.randomUUID()}`,
    body: body.slice(0, 8000),
    createdAt: now,
    updatedAt: now,
    anchor: {
      kind: 'entity',
      entity: change.entity,
      key: change.key,
      side,
      path,
      contentHash,
      ...(lines ? { lines } : {}),
    },
    capture,
  };
}

/** Create a ReviewNote anchored to a line range in the line diff (stores line hash, never source text). */
export function createLineNote(
  body: string,
  side: Side,
  path: string,
  lines: LineRange,
  sourceText: string,
  capture: { readonly head: string; readonly capturedAt: string },
): ReviewNote {
  const now = new Date().toISOString();
  const allLines = sourceText.replace(/\r\n?/g, '\n').split('\n');
  const slice = allLines.slice(Math.max(0, lines.start - 1), Math.min(lines.end, allLines.length)).join('\n');
  return {
    id: `note-${crypto.randomUUID()}`,
    body: body.slice(0, 8000),
    createdAt: now,
    updatedAt: now,
    anchor: {
      kind: 'lines',
      side,
      path,
      lines,
      linesHash: anchorContentHash(slice),
    },
    capture,
  };
}

/** Format location in difit-compatible `path:L42-L48` style, appending `(base)` for base-side anchors. */
export function formatNoteLocation(path: string, side: Side, lines?: LineRange): string {
  const linePart = lines
    ? lines.start === lines.end ? `:L${lines.start}` : `:L${lines.start}-L${lines.end}`
    : '';
  const suffix = side === 'base' ? ' (base)' : '';
  return `${path}${linePart}${suffix}`;
}

export interface ExportNotesOptions {
  readonly includeExcerpts?: boolean;
}

/** Format one or more ReviewNotes into the canonical Markdown export (identical for Copy and Download). */
export function exportNotesMarkdown(
  notes: readonly ReviewNote[],
  changeSet: ChangeSet,
  changesByPath: ReadonlyMap<string, readonly SemanticChange[]>,
  getFileText: (side: Side, path: string) => string | undefined,
  options: ExportNotesOptions = {},
): string {
  const includeExcerpts = options.includeExcerpts !== false;
  const shortHead = changeSet.repository.head ? changeSet.repository.head.slice(0, 7) : 'unborn';
  const capturedDisplay = changeSet.capturedAt.replace('T', ' ').slice(0, 16);
  const out: string[] = [
    `# Review notes: ${changeSet.repository.name} (working tree vs HEAD ${shortHead}, captured ${capturedDisplay})`,
  ];

  for (const note of notes) {
    const evalRes = evaluateNoteStatus(note, changesByPath, getFileText);
    const path = evalRes.currentPath ?? note.anchor.path;
    const lines = evalRes.currentLines ?? (note.anchor.kind === 'lines' ? note.anchor.lines : note.anchor.lines);
    const loc = formatNoteLocation(path, note.anchor.side, lines);

    const headingSuffix = note.anchor.kind === 'entity'
      ? ` · ${evalRes.matchedChange?.label ?? `${note.anchor.entity} ${note.anchor.key}`}`
      : '';
    out.push('', `## ${loc}${headingSuffix}`);

    if (evalRes.matchedChange) {
      const c = evalRes.matchedChange;
      const meta: string[] = [c.kind];
      if (c.facets.length) {
        const f0 = c.facets[0];
        if (f0.before && f0.after) meta.push(`${f0.name} ${f0.before} → ${f0.after}`);
        else if (f0.after) meta.push(`${f0.name}: ${f0.after}`);
        else if (f0.before) meta.push(`${f0.name}: ${f0.before}`);
      }
      if (c.verdict) meta.push(`${c.verdict.direction} (${c.verdict.basis})`);
      if (c.evidence.length) meta.push(c.evidence.join(', '));
      out.push(`Change: ${meta.join(' · ')}`);
    }
    out.push(`Status: ${evalRes.status}`);
    out.push('', note.body.trim());

    // Optional excerpt read live from current capture (omitted for orphaned notes; capped at 40 lines)
    if (includeExcerpts && evalRes.status !== 'orphaned' && lines) {
      const text = getFileText(note.anchor.side, path);
      if (text !== undefined) {
        const allLines = text.replace(/\r\n?/g, '\n').split('\n');
        const start = Math.max(0, lines.start - 1);
        const end = Math.min(allLines.length, start + MAX_EXCERPT_LINES, lines.end);
        const excerpt = allLines.slice(start, end).join('\n');
        if (excerpt.trim()) {
          out.push('', `<!-- excerpt from capture ${capturedDisplay} -->`, '```text', excerpt, '```');
        }
      }
    }
  }

  return `${out.join('\n')}\n`;
}
