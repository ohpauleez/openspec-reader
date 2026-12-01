import {
  MAX_NOTE_CHARS,
  MAX_VIEWED_MARKS,
  anchorContentHash,
} from '../diff/types';
import type {
  LineRange,
  NoteAnchor,
  NoteStatus,
  OpenJmlRepoConfig,
  ReviewNote,
  SemanticChange,
  Side,
} from '../diff/types';

export interface ViewedMark {
  readonly path: string;
  readonly baseSha256: string;
  readonly targetSha256: string;
  readonly viewedAt: number;
}

export interface ReviewSessionState {
  readonly version: 1;
  readonly selectedPath: string | null;
  readonly collapsedGroups: readonly string[];
  readonly viewed: readonly ViewedMark[];
  readonly confirmedMatches: readonly string[];
  readonly captureHead: string;
  readonly capturedAt: string;
}

export const DEFAULT_OPENJML_CONFIG: OpenJmlRepoConfig = {
  sourcePath: 'src',
  classPath: '',
  specPath: '',
  arithmetic: 'java',
  nullness: 'non_null',
  timeoutSec: 5,
};

/** Compute the storage key for live vs imported bundle reviews (bundles omit absolute paths). */
export function reviewStorageKey(kind: 'live' | 'bundle', repoRootOrName: string, head: string): string {
  const safeHead = head || 'unborn';
  return kind === 'live' ? `review-state:repo:${repoRootOrName}:${safeHead}` : `review-state:bundle:${repoRootOrName}:${safeHead}`;
}

export function notesStorageKey(kind: 'live' | 'bundle', repoRootOrName: string, head: string): string {
  const safeHead = head || 'unborn';
  return kind === 'live' ? `review-notes:repo:${repoRootOrName}` : `review-notes:bundle:${repoRootOrName}:${safeHead}`;
}

export function openJmlConfigKey(repoRoot: string): string {
  return `review-openjml:${repoRoot}`;
}

export function validateViewedMark(value: unknown): ViewedMark | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.path !== 'string' || !v.path || v.path.length > 4096) return null;
  if (typeof v.baseSha256 !== 'string' || v.baseSha256.length > 128) return null;
  if (typeof v.targetSha256 !== 'string' || v.targetSha256.length > 128) return null;
  const viewedAt = typeof v.viewedAt === 'number' && Number.isFinite(v.viewedAt) ? v.viewedAt : 0;
  return { path: v.path, baseSha256: v.baseSha256, targetSha256: v.targetSha256, viewedAt };
}

export function validateReviewSessionState(value: unknown): ReviewSessionState | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1) return null;
  const selectedPath = typeof v.selectedPath === 'string' && v.selectedPath.length <= 4096 ? v.selectedPath : null;
  const collapsedGroups = Array.isArray(v.collapsedGroups)
    ? v.collapsedGroups.filter((g): g is string => typeof g === 'string' && g.length <= 256).slice(0, 500)
    : [];
  const viewedRaw = Array.isArray(v.viewed)
    ? v.viewed.map(validateViewedMark).filter((m): m is ViewedMark => m !== null)
    : [];
  viewedRaw.sort((a, b) => b.viewedAt - a.viewedAt);
  const viewed = viewedRaw.slice(0, MAX_VIEWED_MARKS);
  const confirmedMatches = Array.isArray(v.confirmedMatches)
    ? v.confirmedMatches.filter((id): id is string => typeof id === 'string' && id.length <= 512).slice(0, 5000)
    : [];
  const captureHead = typeof v.captureHead === 'string' ? v.captureHead.slice(0, 128) : '';
  const capturedAt = typeof v.capturedAt === 'string' ? v.capturedAt.slice(0, 64) : '';
  return { version: 1, selectedPath, collapsedGroups, viewed, confirmedMatches, captureHead, capturedAt };
}

function validateLineRange(value: unknown): LineRange | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (!Number.isSafeInteger(v.start) || !Number.isSafeInteger(v.end)) return null;
  const start = Number(v.start);
  const end = Number(v.end);
  if (start < 1 || end < start) return null;
  return { start, end };
}

export function validateReviewNote(value: unknown): ReviewNote | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !v.id || v.id.length > 128) return null;
  if (typeof v.body !== 'string' || v.body.length > MAX_NOTE_CHARS) return null;
  if (typeof v.createdAt !== 'string' || typeof v.updatedAt !== 'string') return null;
  if (!v.anchor || typeof v.anchor !== 'object' || !v.capture || typeof v.capture !== 'object') return null;
  const a = v.anchor as Record<string, unknown>;
  const side: Side | null = a.side === 'base' || a.side === 'target' ? a.side : null;
  const path = typeof a.path === 'string' && a.path.length > 0 && a.path.length <= 4096 ? a.path : null;
  if (!side || !path) return null;

  let anchor: NoteAnchor | null = null;
  if (a.kind === 'entity') {
    if (typeof a.entity !== 'string' || typeof a.key !== 'string' || typeof a.contentHash !== 'string') return null;
    const lines = a.lines !== undefined ? validateLineRange(a.lines) ?? undefined : undefined;
    anchor = {
      kind: 'entity',
      entity: a.entity.slice(0, 128),
      key: a.key.slice(0, 512),
      side,
      path,
      contentHash: a.contentHash.slice(0, 128),
      ...(lines ? { lines } : {}),
    };
  } else if (a.kind === 'lines') {
    const lines = validateLineRange(a.lines);
    if (!lines || typeof a.linesHash !== 'string') return null;
    anchor = { kind: 'lines', side, path, lines, linesHash: a.linesHash.slice(0, 128) };
  }
  if (!anchor) return null;
  const cap = v.capture as Record<string, unknown>;
  if (typeof cap.head !== 'string' || typeof cap.capturedAt !== 'string') return null;
  return {
    id: v.id,
    body: v.body,
    createdAt: v.createdAt.slice(0, 64),
    updatedAt: v.updatedAt.slice(0, 64),
    anchor,
    capture: { head: cap.head.slice(0, 128), capturedAt: cap.capturedAt.slice(0, 64) },
  };
}

export function validateOpenJmlRepoConfig(value: unknown): OpenJmlRepoConfig {
  if (!value || typeof value !== 'object') return { ...DEFAULT_OPENJML_CONFIG };
  const v = value as Record<string, unknown>;
  const safePath = (val: unknown, fallback: string): string => {
    if (typeof val !== 'string' || val.length > 1024 || val.includes('\0') || val.includes('..') || val.startsWith('/')) return fallback;
    return val;
  };
  const arithmetic = v.arithmetic === 'safe' || v.arithmetic === 'bigint' ? v.arithmetic : 'java';
  const nullness = v.nullness === 'nullable' ? 'nullable' : 'non_null';
  const timeoutSec = typeof v.timeoutSec === 'number' && Number.isSafeInteger(v.timeoutSec) && v.timeoutSec >= 1 && v.timeoutSec <= 120 ? v.timeoutSec : 5;
  return {
    sourcePath: safePath(v.sourcePath, DEFAULT_OPENJML_CONFIG.sourcePath),
    classPath: safePath(v.classPath, DEFAULT_OPENJML_CONFIG.classPath),
    specPath: safePath(v.specPath, DEFAULT_OPENJML_CONFIG.specPath),
    arithmetic,
    nullness,
    timeoutSec,
  };
}

export function isFileViewed(marks: readonly ViewedMark[], path: string, baseSha256: string, targetSha256: string): boolean {
  return marks.some((m) => m.path === path && m.baseSha256 === baseSha256 && m.targetSha256 === targetSha256);
}

export function setFileViewed(
  marks: readonly ViewedMark[],
  path: string,
  baseSha256: string,
  targetSha256: string,
  viewed: boolean,
  now = Date.now(),
): ViewedMark[] {
  const rest = marks.filter((m) => m.path !== path);
  if (!viewed) return rest;
  return [{ path, baseSha256, targetSha256, viewedAt: now }, ...rest].slice(0, MAX_VIEWED_MARKS);
}

export function pruneStaleViewedMarks(
  marks: readonly ViewedMark[],
  currentFiles: readonly { readonly path: string; readonly base?: { readonly sha256: string }; readonly target?: { readonly sha256: string } }[],
): ViewedMark[] {
  const byPath = new Map(currentFiles.map((f) => [f.path, { b: f.base?.sha256 ?? '', t: f.target?.sha256 ?? '' }]));
  return marks.filter((m) => {
    const cur = byPath.get(m.path);
    return cur ? cur.b === m.baseSha256 && cur.t === m.targetSha256 : true;
  });
}

export function evaluateNoteStatus(
  note: ReviewNote,
  currentChangesByPath: ReadonlyMap<string, readonly SemanticChange[]>,
  getFileText: (side: Side, path: string) => string | undefined,
): { readonly status: NoteStatus; readonly matchedChange?: SemanticChange; readonly currentPath?: string; readonly currentLines?: LineRange } {
  const { anchor } = note;
  if (anchor.kind === 'lines') {
    const text = getFileText(anchor.side, anchor.path);
    if (text === undefined) return { status: 'orphaned' };
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (anchor.lines.start > lines.length) return { status: 'orphaned' };
    const slice = lines.slice(anchor.lines.start - 1, Math.min(anchor.lines.end, lines.length)).join('\n');
    return {
      status: anchorContentHash(slice) === anchor.linesHash ? 'current' : 'outdated',
      currentPath: anchor.path,
      currentLines: anchor.lines,
    };
  }

  let foundChange: SemanticChange | undefined;
  let foundPath: string | undefined;
  const direct = currentChangesByPath.get(anchor.path);
  if (direct) {
    foundChange = direct.find((c) => c.entity === anchor.entity && c.key === anchor.key);
    if (foundChange) foundPath = anchor.path;
  }
  if (!foundChange) {
    for (const [p, list] of currentChangesByPath) {
      const match = list.find((c) => c.entity === anchor.entity && c.key === anchor.key);
      if (match) { foundChange = match; foundPath = p; break; }
    }
  }
  if (!foundChange || !foundPath) return { status: 'orphaned' };

  const sideAnchor = foundChange.anchors.find((a) => a.side === anchor.side) ?? foundChange.anchors[0];
  let currentHash = anchorContentHash(`${foundChange.entity}:${foundChange.key}:${foundChange.label}`);
  let currentLines = anchor.lines;
  if (sideAnchor) {
    const text = getFileText(sideAnchor.side, sideAnchor.path);
    if (text !== undefined) {
      const snippet = text.slice(sideAnchor.from, sideAnchor.to);
      if (snippet) currentHash = anchorContentHash(snippet);
      const start = text.slice(0, sideAnchor.from).split('\n').length;
      const end = text.slice(0, sideAnchor.to).split('\n').length;
      currentLines = { start, end: Math.max(start, end) };
    }
  }
  return {
    status: currentHash === anchor.contentHash ? 'current' : 'outdated',
    matchedChange: foundChange,
    currentPath: foundPath,
    currentLines,
  };
}
