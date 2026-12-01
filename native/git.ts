import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { matchGeneratedContent, matchGeneratedPath } from '../src/diff/generated-files';
import { MAX_CHANGED_FILES, MAX_FILE_BYTES } from '../src/diff/types';
import type { ChangeSet, FileChange, FileSideInfo, FileStatus, GeneratedInfo, Side } from '../src/diff/types';

const execFileAsync = promisify(execFile);

const GIT_HARDENING = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '--no-optional-locks'];
const BINARY_CHECK_BYTES = 8192;
const CHUNK_CHAR_BUDGET = 400_000; // <= 600,000 bytes before JSON escaping, safely under 900,000-byte native frame limit
const MAX_GREP_IDS = 500;
const MAX_GREP_HITS = 5000;

export interface RepoLocation {
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly head: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly name: string;
  readonly relPath?: string;
}

export interface ChunkResponse {
  readonly side: Side;
  readonly path: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalLength: number;
  readonly size: number;
  readonly sha256: string;
  readonly chunk: string;
  readonly done: boolean;
  readonly stale: boolean;
  readonly binary: boolean;
  readonly oversize?: boolean;
}

export interface GrepHit {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** Run git with hardened flags, fixed argument list, no shell, and bounded output. */
async function gitBuffer(cwd: string, args: readonly string[], maxBuffer = 32 * 1024 * 1024): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', [...GIT_HARDENING, ...args], {
    cwd,
    encoding: 'buffer',
    maxBuffer,
    windowsHide: true,
  });
  return stdout;
}

async function gitText(cwd: string, args: readonly string[], maxBuffer = 16 * 1024 * 1024): Promise<string> {
  return (await gitBuffer(cwd, args, maxBuffer)).toString('utf8');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < limit; i++) if (buffer[i] === 0) return true;
  return false;
}

/** Normalize and validate a repository-relative path (no traversal, leading slash, or NUL). */
export function validateRepoRelativePath(relPath: string): string {
  if (!relPath || relPath.length > 4096 || relPath.includes('\0') || relPath.startsWith('/') || relPath.includes('\\')) {
    throw new Error('Invalid repository-relative path');
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error('Invalid path segment');
  return relPath;
}

/** Ensure target path resolves inside repoRoot without escaping via symlinks. */
async function assertPathInsideRoot(repoRoot: string, relPath: string): Promise<{ fullPath: string; isSymlink: boolean }> {
  const clean = validateRepoRelativePath(relPath);
  const rootReal = await realpath(repoRoot);
  const fullPath = resolve(rootReal, clean);
  const rel = relative(rootReal, fullPath);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) throw new Error('Path escapes repository root');
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) {
    const parentReal = await realpath(dirname(fullPath));
    const parentRel = relative(rootReal, parentReal);
    if (parentRel.startsWith('..') || parentRel.includes(`..${sep}`)) throw new Error('Symlink parent escapes repository root');
    return { fullPath, isSymlink: true };
  }
  const resolved = await realpath(fullPath);
  const resolvedRel = relative(rootReal, resolved);
  if (resolvedRel.startsWith('..') || resolvedRel.includes(`..${sep}`)) throw new Error('Path escapes repository root');
  return { fullPath: resolved, isSymlink: false };
}

/** Locate the enclosing git repository for a file:// URL, file path, or directory path. */
export async function locateRepo(rawPath: string): Promise<RepoLocation> {
  const input = rawPath.startsWith('file:') ? fileURLToPath(rawPath.split('#')[0].split('?')[0]) : rawPath;
  const resolved = await realpath(resolve(input));
  const st = await lstat(resolved);
  const cwd = st.isDirectory() ? resolved : dirname(resolved);
  const root = await realpath((await gitText(cwd, ['rev-parse', '--show-toplevel'])).trim());
  const gitDirRaw = (await gitText(root, ['rev-parse', '--git-dir'])).trim();
  const commonDirRaw = (await gitText(root, ['rev-parse', '--git-common-dir'])).trim();
  const gitDir = resolve(root, gitDirRaw);
  const commonDir = resolve(root, commonDirRaw);

  let head = '';
  try {
    head = (await gitText(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  } catch {
    head = ''; // unborn HEAD (new repo with no commits yet)
  }

  let branch: string | null = null;
  let detached = false;
  try {
    const sym = (await gitText(root, ['symbolic-ref', '--short', 'HEAD'])).trim();
    branch = sym || null;
  } catch {
    branch = null;
    detached = Boolean(head);
  }

  const rel = st.isDirectory() ? undefined : relative(root, resolved).split(sep).join('/');
  const relPath = rel && !rel.startsWith('..') ? rel : undefined;

  return { root, gitDir, commonDir, head, branch, detached, name: basename(root), ...(relPath ? { relPath } : {}) };
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
}

/** List HEAD tree entries via git ls-tree -r -z HEAD. */
async function listHeadTree(repoRoot: string): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>();
  let buf: Buffer;
  try {
    buf = await gitBuffer(repoRoot, ['ls-tree', '-r', '-z', 'HEAD']);
  } catch {
    return entries;
  }
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue;
    const record = buf.subarray(start, i).toString('utf8');
    start = i + 1;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (meta.length >= 3 && path) entries.set(path, { mode: meta[0], type: meta[1], oid: meta[2] });
  }
  return entries;
}

/** Read multiple git blobs in a single `git cat-file --batch` invocation (applies no filters). */
async function readBlobsBatch(repoRoot: string, oids: readonly string[]): Promise<Map<string, Buffer>> {
  const results = new Map<string, Buffer>();
  const unique = Array.from(new Set(oids));
  if (!unique.length) return results;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...GIT_HARDENING, 'cat-file', '--batch'], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) { rejectPromise(new Error(`git cat-file failed (${code}): ${stderr}`)); return; }
      const full = Buffer.concat(chunks);
      let cursor = 0;
      for (const expectedOid of unique) {
        const nl = full.indexOf(0x0a, cursor);
        if (nl < 0) break;
        const header = full.subarray(cursor, nl).toString('utf8');
        cursor = nl + 1;
        const parts = header.split(' ');
        if (parts[1] === 'missing') continue;
        const size = Number(parts[2]);
        if (!Number.isSafeInteger(size) || size < 0) break;
        if (size <= MAX_FILE_BYTES) {
          results.set(expectedOid, full.subarray(cursor, cursor + size));
        } else {
          // Oversize blob: keep empty marker and rely on separate size check
          results.set(expectedOid, Buffer.alloc(0));
        }
        cursor += size + 1; // trailing LF
      }
      resolvePromise(results);
    });
    child.stdin.end(`${unique.join('\n')}\n`);
  });
}

/** Read sizes of blobs via `git cat-file --batch-check` so oversize blobs never exhaust RAM. */
async function readBlobSizes(repoRoot: string, oids: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const unique = Array.from(new Set(oids));
  if (!unique.length) return sizes;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...GIT_HARDENING, 'cat-file', '--batch-check'], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) { rejectPromise(new Error(`git cat-file --batch-check failed: ${stderr}`)); return; }
      for (const line of out.split('\n')) {
        const parts = line.trim().split(' ');
        if (parts.length >= 3 && parts[1] !== 'missing') {
          const size = Number(parts[2]);
          if (Number.isSafeInteger(size)) sizes.set(parts[0], size);
        }
      }
      resolvePromise(sizes);
    });
    child.stdin.end(`${unique.join('\n')}\n`);
  });
}

/** Check `git check-attr -z linguist-generated` in chunks of 200 paths. */
async function checkLinguistGenerated(repoRoot: string, paths: readonly string[], sourceHead: boolean): Promise<Set<string>> {
  const generated = new Set<string>();
  for (let i = 0; i < paths.length; i += 200) {
    const batch = paths.slice(i, i + 200);
    const args = ['check-attr', '-z', ...(sourceHead ? ['--source', 'HEAD'] : []), 'linguist-generated', '--', ...batch];
    try {
      const buf = await gitBuffer(repoRoot, args);
      const parts = buf.toString('utf8').split('\0');
      for (let j = 0; j + 2 < parts.length; j += 3) {
        const p = parts[j];
        const value = parts[j + 2];
        if (value === 'set' || value === 'true') generated.add(p);
      }
    } catch {
      // If --source HEAD fails (e.g. unborn HEAD or older git), ignore attribute check for this batch.
    }
  }
  return generated;
}

/** Compute token/line similarity in [0, 1] for tentative deleted+untracked rename pairing. */
function contentSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const tokensA = new Map<string, number>();
  const tokensB = new Map<string, number>();
  const split = (s: string): string[] => s.split(/\s+/).filter(Boolean).slice(0, 4000);
  const listA = split(a);
  const listB = split(b);
  if (!listA.length || !listB.length) return 0;
  for (const t of listA) tokensA.set(t, (tokensA.get(t) ?? 0) + 1);
  for (const t of listB) tokensB.set(t, (tokensB.get(t) ?? 0) + 1);
  let overlap = 0;
  for (const [token, countA] of tokensA) {
    const countB = tokensB.get(token);
    if (countB) overlap += Math.min(countA, countB);
  }
  return (2 * overlap) / (listA.length + listB.length);
}

/** Simple glob matcher for CLI --paths filtering (`*`, `**`, `?`). */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

interface RawEntry {
  path: string;
  oldPath?: string;
  status: FileStatus;
  renameMatch?: 'git' | 'tentative';
  submodule?: boolean;
}

export interface CollectOptions {
  readonly inlineText?: boolean;
  readonly pathGlobs?: readonly string[];
  readonly maxInlineBytes?: number;
}

/** Collect all working-tree changes against HEAD (including untracked, deleted, renamed). Read-only. */
export async function collectChanges(repoRoot: string, options: CollectOptions = {}): Promise<ChangeSet> {
  const loc = await locateRepo(repoRoot);
  const capturedAt = new Date().toISOString();
  const rawEntries: RawEntry[] = [];
  const headTree = loc.head ? await listHeadTree(loc.root) : new Map<string, TreeEntry>();

  if (loc.head) {
    // Compare working tree directly against HEAD (tracked modified, added, deleted, renamed, type-changed)
    const diffBuf = await gitBuffer(loc.root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', 'HEAD']);
    const tokens = diffBuf.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; ) {
      const code = tokens[i++];
      if (!code) continue;
      const letter = code[0];
      if (letter === 'R' || letter === 'C') {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (!oldPath || !newPath) break;
        rawEntries.push({
          path: newPath,
          oldPath: letter === 'R' ? oldPath : undefined,
          status: letter === 'R' ? 'renamed' : 'added',
          renameMatch: letter === 'R' ? 'git' : undefined,
        });
      } else {
        const path = tokens[i++];
        if (!path) break;
        const status: FileStatus =
          letter === 'A' ? 'added'
          : letter === 'D' ? 'deleted'
          : letter === 'T' ? 'type-changed'
          : 'modified';
        rawEntries.push({ path, status });
      }
    }
  } else {
    // Unborn HEAD: staged files are added
    const cachedBuf = await gitBuffer(loc.root, ['ls-files', '--cached', '-z']);
    for (const p of cachedBuf.toString('utf8').split('\0')) {
      if (p) rawEntries.push({ path: p, status: 'added' });
    }
  }

  // Non-ignored untracked files (read-only; never uses git add --intent-to-add)
  const untrackedBuf = await gitBuffer(loc.root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const seenPaths = new Set(rawEntries.map((e) => e.path));
  for (const p of untrackedBuf.toString('utf8').split('\0')) {
    if (p && !seenPaths.has(p)) {
      seenPaths.add(p);
      rawEntries.push({ path: p, status: 'untracked' });
    }
  }

  // Optional CLI --paths filter
  let filtered = rawEntries;
  if (options.pathGlobs?.length) {
    const regexes = options.pathGlobs.map(globToRegex);
    filtered = rawEntries.filter((e) => regexes.some((re) => re.test(e.path) || (e.oldPath ? re.test(e.oldPath) : false)));
  }

  filtered.sort((a, b) => a.path.localeCompare(b.path));
  let truncated: { readonly files: number; readonly reason: string } | undefined;
  if (filtered.length > MAX_CHANGED_FILES) {
    truncated = { files: filtered.length - MAX_CHANGED_FILES, reason: `Changed path count (${filtered.length}) exceeds the ${MAX_CHANGED_FILES}-file limit` };
    filtered = filtered.slice(0, MAX_CHANGED_FILES);
  }

  // Gather HEAD blob OIDs for all entries with a base side
  const baseOids: string[] = [];
  for (const entry of filtered) {
    if (entry.status === 'added' || entry.status === 'untracked') continue;
    const baseKey = entry.oldPath ?? entry.path;
    const treeEntry = headTree.get(baseKey);
    if (treeEntry && treeEntry.mode !== '160000') baseOids.push(treeEntry.oid);
  }

  const blobSizes = await readBlobSizes(loc.root, baseOids);
  const readableOids = baseOids.filter((oid) => (blobSizes.get(oid) ?? 0) <= MAX_FILE_BYTES);
  const blobs = await readBlobsBatch(loc.root, readableOids);

  // Read target metadata/buffers directly from disk (safely inside repoRoot)
  interface LoadedEntry {
    raw: RawEntry;
    binary: boolean;
    submodule: boolean;
    symlink: boolean;
    base?: FileSideInfo;
    target?: FileSideInfo;
    baseText?: string;
    targetText?: string;
  }

  const loaded: LoadedEntry[] = [];
  for (const raw of filtered) {
    const baseKey = raw.oldPath ?? raw.path;
    const treeEntry = raw.status !== 'added' && raw.status !== 'untracked' ? headTree.get(baseKey) : undefined;
    let submodule = treeEntry?.mode === '160000';
    let symlink = treeEntry?.mode === '120000';
    let binary = false;
    let base: FileSideInfo | undefined;
    let baseText: string | undefined;

    if (treeEntry && !submodule) {
      const size = blobSizes.get(treeEntry.oid) ?? 0;
      if (size > MAX_FILE_BYTES) {
        base = { sha256: treeEntry.oid, size, oversize: true };
      } else {
        const buf = blobs.get(treeEntry.oid) ?? Buffer.alloc(0);
        if (isBinaryBuffer(buf)) binary = true;
        else baseText = buf.toString('utf8');
        base = { sha256: sha256Hex(buf), size: buf.length };
      }
    }

    let target: FileSideInfo | undefined;
    let targetText: string | undefined;
    if (raw.status !== 'deleted') {
      try {
        const { fullPath, isSymlink } = await assertPathInsideRoot(loc.root, raw.path);
        const st = await lstat(fullPath);
        if (st.isDirectory()) {
          // Gitlink / submodule directory
          submodule = true;
        } else if (isSymlink) {
          symlink = true;
          const linkTarget = await readlink(fullPath);
          const buf = Buffer.from(linkTarget, 'utf8');
          targetText = linkTarget;
          target = { sha256: sha256Hex(buf), size: buf.length };
        } else if (st.size > MAX_FILE_BYTES) {
          target = { sha256: `oversize:${st.size}:${st.mtimeMs}`, size: st.size, oversize: true };
        } else {
          const buf = await readFile(fullPath);
          if (isBinaryBuffer(buf)) binary = true;
          else targetText = buf.toString('utf8');
          target = { sha256: sha256Hex(buf), size: buf.length };
        }
      } catch (err) {
        target = { sha256: '', size: 0, unreadable: err instanceof Error ? err.message : String(err) };
      }
    }

    loaded.push({ raw, binary, submodule, symlink, base, target, baseText, targetText });
  }

  // Tentative rename detection: pair deleted files with untracked files (>= 50% similarity)
  const deletedList = loaded.filter((e) => e.raw.status === 'deleted' && !e.binary && !e.submodule && e.baseText !== undefined && e.baseText.length <= 1_000_000);
  const untrackedList = loaded.filter((e) => e.raw.status === 'untracked' && !e.binary && !e.submodule && e.targetText !== undefined && e.targetText.length <= 1_000_000);
  const consumedDeleted = new Set<LoadedEntry>();
  const pairedUntracked = new Map<LoadedEntry, LoadedEntry>();

  if (deletedList.length > 0 && untrackedList.length > 0 && deletedList.length * untrackedList.length <= 20_000) {
    const candidates: { del: LoadedEntry; unt: LoadedEntry; score: number }[] = [];
    for (const del of deletedList) {
      for (const unt of untrackedList) {
        const score = contentSimilarity(del.baseText!, unt.targetText!);
        if (score >= 0.5) candidates.push({ del, unt, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { del, unt } of candidates) {
      if (consumedDeleted.has(del) || pairedUntracked.has(unt)) continue;
      consumedDeleted.add(del);
      pairedUntracked.set(unt, del);
    }
  }

  const mergedLoaded: LoadedEntry[] = [];
  for (const item of loaded) {
    if (consumedDeleted.has(item)) continue;
    const delMatch = pairedUntracked.get(item);
    if (delMatch) {
      mergedLoaded.push({
        raw: { path: item.raw.path, oldPath: delMatch.raw.path, status: 'renamed', renameMatch: 'tentative' },
        binary: item.binary || delMatch.binary,
        submodule: false,
        symlink: item.symlink || delMatch.symlink,
        base: delMatch.base,
        target: item.target,
        baseText: delMatch.baseText,
        targetText: item.targetText,
      });
    } else {
      mergedLoaded.push(item);
    }
  }

  // Generated-file classification in strict order: (1) path patterns, (2) linguist-generated, (3) content markers
  const pathMatched = new Map<string, GeneratedInfo>();
  const needAttrWorktree: string[] = [];
  const needAttrHead: string[] = [];
  for (const item of mergedLoaded) {
    const byPath = matchGeneratedPath(item.raw.path);
    if (byPath) {
      pathMatched.set(item.raw.path, byPath);
    } else if (item.raw.status === 'deleted') {
      needAttrHead.push(item.raw.path);
    } else {
      needAttrWorktree.push(item.raw.path);
    }
  }
  const attrWorktree = await checkLinguistGenerated(loc.root, needAttrWorktree, false);
  const attrHead = loc.head ? await checkLinguistGenerated(loc.root, needAttrHead, true) : new Set<string>();

  const files: FileChange[] = [];
  let inlineUsed = 0;
  const maxInline = options.maxInlineBytes ?? 20 * 1024 * 1024;

  for (const item of mergedLoaded) {
    let generated: GeneratedInfo | undefined = pathMatched.get(item.raw.path);
    if (!generated && (attrWorktree.has(item.raw.path) || attrHead.has(item.raw.path))) {
      generated = { source: 'attribute', pattern: 'linguist-generated' };
    }
    if (!generated && !item.binary && !item.submodule) {
      const sample = item.targetText ?? item.baseText ?? '';
      if (sample) generated = matchGeneratedContent(item.raw.path, sample);
    }

    let base = item.base;
    let target = item.target;
    if (options.inlineText && !item.binary && !item.submodule) {
      if (base && item.baseText !== undefined && inlineUsed + Buffer.byteLength(item.baseText) <= maxInline) {
        inlineUsed += Buffer.byteLength(item.baseText);
        base = { ...base, text: item.baseText };
      }
      if (target && item.targetText !== undefined && inlineUsed + Buffer.byteLength(item.targetText) <= maxInline) {
        inlineUsed += Buffer.byteLength(item.targetText);
        target = { ...target, text: item.targetText };
      }
    }

    files.push({
      path: item.raw.path,
      ...(item.raw.oldPath ? { oldPath: item.raw.oldPath } : {}),
      status: item.raw.status,
      ...(item.raw.renameMatch ? { renameMatch: item.raw.renameMatch } : {}),
      binary: item.binary,
      ...(item.submodule ? { submodule: true } : {}),
      ...(item.symlink ? { symlink: true } : {}),
      ...(generated ? { generated } : {}),
      ...(base ? { base } : {}),
      ...(target ? { target } : {}),
    });
  }

  return {
    format: 'openspec-review',
    version: 1,
    repository: { name: loc.name, head: loc.head, branch: loc.branch },
    capturedAt,
    files,
    ...(truncated ? { truncated } : {}),
  };
}

/** Read a single bounded chunk of either base (HEAD) or target (working tree) content. */
export async function readFileChunk(
  repoRoot: string,
  side: Side,
  relPath: string,
  offset = 0,
  expectedSha256?: string,
): Promise<ChunkResponse> {
  const cleanPath = validateRepoRelativePath(relPath);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid chunk offset');
  const rootReal = await realpath(repoRoot);

  let buf: Buffer;
  if (side === 'base') {
    const lsBuf = await gitBuffer(rootReal, ['ls-tree', '-z', 'HEAD', '--', cleanPath]);
    const record = lsBuf.toString('utf8').split('\0')[0] ?? '';
    const tab = record.indexOf('\t');
    if (tab < 0) throw new Error(`File not found in HEAD: ${cleanPath}`);
    const meta = record.slice(0, tab).split(' ');
    const mode = meta[0];
    const oid = meta[2];
    if (mode === '160000') throw new Error(`Path is a submodule: ${cleanPath}`);
    const sizeMap = await readBlobSizes(rootReal, [oid]);
    const size = sizeMap.get(oid) ?? 0;
    if (size > MAX_FILE_BYTES) {
      return { side, path: cleanPath, offset: 0, nextOffset: 0, totalLength: 0, size, sha256: oid, chunk: '', done: true, stale: false, binary: false, oversize: true };
    }
    buf = await gitBuffer(rootReal, ['cat-file', 'blob', oid], MAX_FILE_BYTES + 1024);
  } else {
    const { fullPath, isSymlink } = await assertPathInsideRoot(rootReal, cleanPath);
    const st = await lstat(fullPath);
    if (st.isDirectory()) throw new Error(`Path is a directory/submodule: ${cleanPath}`);
    if (isSymlink) {
      buf = Buffer.from(await readlink(fullPath), 'utf8');
    } else if (st.size > MAX_FILE_BYTES) {
      return { side, path: cleanPath, offset: 0, nextOffset: 0, totalLength: 0, size: st.size, sha256: `oversize:${st.size}:${st.mtimeMs}`, chunk: '', done: true, stale: false, binary: false, oversize: true };
    } else {
      buf = await readFile(fullPath);
    }
  }

  const sha256 = sha256Hex(buf);
  const stale = Boolean(expectedSha256 && sha256 !== expectedSha256);
  if (isBinaryBuffer(buf)) {
    return { side, path: cleanPath, offset: 0, nextOffset: 0, totalLength: 0, size: buf.length, sha256, chunk: '', done: true, stale, binary: true };
  }
  const text = buf.toString('utf8');
  const start = Math.min(offset, text.length);
  const end = Math.min(start + CHUNK_CHAR_BUDGET, text.length);
  const chunk = text.slice(start, end);
  return {
    side,
    path: cleanPath,
    offset: start,
    nextOffset: end,
    totalLength: text.length,
    size: buf.length,
    sha256,
    chunk,
    done: end >= text.length,
    stale,
    binary: false,
  };
}

/** Read-only fixed-string grep across tracked and untracked (non-ignored) repository files. */
export async function grepRepo(repoRoot: string, ids: readonly string[]): Promise<{ hits: GrepHit[]; truncated: boolean }> {
  const rootReal = await realpath(repoRoot);
  const cleanIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 128))).slice(0, MAX_GREP_IDS);
  if (!cleanIds.length) return { hits: [], truncated: false };

  const hits: GrepHit[] = [];
  let truncated = ids.length > MAX_GREP_IDS;

  for (let i = 0; i < cleanIds.length && hits.length < MAX_GREP_HITS; i += 100) {
    const batch = cleanIds.slice(i, i + 100);
    const patternArgs = batch.flatMap((id) => ['-e', id]);
    const args = ['grep', '-n', '-F', '-I', '-z', '--no-textconv', '--untracked', ...patternArgs];
    let stdout = '';
    try {
      stdout = await gitText(rootReal, args, 16 * 1024 * 1024);
    } catch (err: unknown) {
      // git grep exits with code 1 when there are no matches
      const e = err as { code?: number; stdout?: Buffer | string };
      if (e?.code === 1) continue;
      // Fallback without --untracked if git version/repo state rejects it
      try {
        stdout = await gitText(rootReal, ['grep', '-n', '-F', '-I', '-z', '--no-textconv', ...patternArgs], 16 * 1024 * 1024);
      } catch (inner: unknown) {
        const ie = inner as { code?: number };
        if (ie?.code === 1) continue;
        throw inner;
      }
    }
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const firstNull = line.indexOf('\0');
      if (firstNull < 0) continue;
      const secondNull = line.indexOf('\0', firstNull + 1);
      if (secondNull < 0) continue;
      const path = line.slice(0, firstNull);
      const lineNo = Number(line.slice(firstNull + 1, secondNull));
      const text = line.slice(secondNull + 1).slice(0, 1024);
      if (!path || !Number.isSafeInteger(lineNo) || lineNo < 1) continue;
      hits.push({ path, line: lineNo, text });
      if (hits.length >= MAX_GREP_HITS) { truncated = true; break; }
    }
  }
  return { hits, truncated };
}

export type WatchEvent =
  | { readonly event: 'git.changed'; readonly kind: 'worktree' | 'head' }
  | { readonly event: 'git.watch-unavailable'; readonly reason?: string };

/** Watch working tree and HEAD/refs files with 300ms debounce and graceful fallback on watch-limit errors. */
export class GitWatcher {
  private watchers: FSWatcher[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingKind: 'worktree' | 'head' | null = null;
  private unavailableSent = false;

  constructor(private readonly onEvent: (event: WatchEvent) => void, private readonly debounceMs = 300) {}

  async start(repoRoot: string): Promise<void> {
    this.stop();
    const loc = await locateRepo(repoRoot);
    const emitUnavailable = (err: unknown): void => {
      if (this.unavailableSent) return;
      this.unavailableSent = true;
      this.stop();
      this.onEvent({ event: 'git.watch-unavailable', reason: err instanceof Error ? err.message : String(err) });
    };

    const schedule = (kind: 'worktree' | 'head'): void => {
      // 'head' takes precedence over 'worktree' within a debounce window
      this.pendingKind = this.pendingKind === 'head' || kind === 'head' ? 'head' : 'worktree';
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        const k = this.pendingKind;
        this.pendingKind = null;
        this.timer = null;
        if (k) this.onEvent({ event: 'git.changed', kind: k });
      }, this.debounceMs);
    };

    try {
      const worktreeWatcher = watch(loc.root, { recursive: true }, (_type, filename) => {
        const rel = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
        if (rel === 'node_modules' || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return;
        if (rel === '.git' || rel.startsWith('.git/')) {
          if (rel === '.git/HEAD' || rel === '.git/packed-refs' || rel === '.git/index' || rel.startsWith('.git/refs/heads')) {
            schedule('head');
          }
          return; // ignore .git/objects, .git/logs, etc.
        }
        schedule('worktree');
      });
      worktreeWatcher.on('error', emitUnavailable);
      this.watchers.push(worktreeWatcher);

      // If worktree has a separate gitdir/commondir (e.g., git worktree), watch HEAD/refs/index explicitly
      const gitDirs = Array.from(new Set([loc.gitDir, loc.commonDir])).filter((d) => !d.startsWith(loc.root + sep));
      for (const gd of gitDirs) {
        const w = watch(gd, { recursive: true }, (_type, filename) => {
          const rel = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
          if (rel === 'HEAD' || rel === 'packed-refs' || rel === 'index' || rel.startsWith('refs/heads')) {
            schedule('head');
          }
        });
        w.on('error', emitUnavailable);
        this.watchers.push(w);
      }
    } catch (err) {
      emitUnavailable(err);
    }
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.pendingKind = null;
    for (const w of this.watchers) { try { w.close(); } catch { /* ignore */ } }
    this.watchers = [];
  }
}
