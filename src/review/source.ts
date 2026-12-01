import { NativeProvider } from '../alloy-viz/provider';
import type { HelloResult, HostEvent } from '../alloy-viz/types';
import { MAX_LIVE_BYTES, validateChangeSet } from '../diff/types';
import type { ChangeSet, Side } from '../diff/types';
import { BundleReviewSource } from './bundle-source';
import type { FileReadResult, GrepResult, ReviewSource } from './bundle-source';
import { notesStorageKey, reviewStorageKey } from './storage-model';

export { BundleReviewSource };
export type { FileReadResult, GrepResult, ReviewSource };

/** SHA-256 hex digest using WebCrypto in the browser (or Node crypto fallback in tests). */
async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Live native-host source with lazy chunked reads, SHA-256 verification, and change watching. */
export class LiveReviewSource implements ReviewSource {
  readonly kind = 'live' as const;
  readonly capabilities: readonly string[];
  readonly storageKey: string;
  readonly notesKey: string;
  private _changeSet: ChangeSet;
  private readonly cache = new Map<string, FileReadResult>();
  private cachedBytes = 0;

  private constructor(
    private readonly provider: NativeProvider,
    readonly hello: HelloResult,
    readonly repoRoot: string,
    changeSet: ChangeSet,
  ) {
    this.capabilities = hello.capabilities;
    this._changeSet = changeSet;
    this.storageKey = reviewStorageKey('live', repoRoot, changeSet.repository.head);
    this.notesKey = notesStorageKey('live', repoRoot, changeSet.repository.head);
  }

  get changeSet(): ChangeSet {
    return this._changeSet;
  }

  static async connect(pathHint: string, skipPermissionRequest = false): Promise<LiveReviewSource> {
    const provider = new NativeProvider();
    try {
      const hello = (await provider.connect(skipPermissionRequest)) as unknown as HelloResult;
      if (!hello.capabilities.includes('git')) {
        throw new Error('Installed native host does not report git capability; reinstall with npm run native:install');
      }
      const loc = await provider.requestRaw('git.locate', { path: pathHint });
      const repoRoot = String(loc.root ?? '');
      if (!repoRoot) throw new Error('Could not locate git repository');
      const res = await provider.requestRaw('git.changes', { repoRoot });
      const changeSet = validateChangeSet(res.changeSet);
      if (!changeSet) throw new Error('Invalid change set from native host');
      try {
        await provider.requestRaw('git.watch', { repoRoot });
      } catch {
        /* watch unavailable will be surfaced via event or manual refresh */
      }
      return new LiveReviewSource(provider, hello, repoRoot, changeSet);
    } catch (err) {
      provider.close();
      throw err;
    }
  }

  async refresh(): Promise<ChangeSet> {
    const res = await this.provider.requestRaw('git.changes', { repoRoot: this.repoRoot });
    const changeSet = validateChangeSet(res.changeSet);
    if (!changeSet) throw new Error('Invalid change set from native host');
    this._changeSet = changeSet;
    this.cache.clear();
    this.cachedBytes = 0;
    return changeSet;
  }

  async readFile(side: Side, path: string): Promise<FileReadResult> {
    const key = `${side}:${path}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    const entry = this._changeSet.files.find((f) => (side === 'base' ? (f.oldPath ?? f.path) === path || f.path === path : f.path === path));
    const expectedSha256 = side === 'base' ? entry?.base?.sha256 : entry?.target?.sha256;

    let offset = 0;
    const pieces: string[] = [];
    let sha256 = '';
    let stale = false;
    let binary = false;
    let oversize = false;

    for (let guard = 0; guard < 128; guard++) {
      const res = await this.provider.requestRaw('git.read', {
        repoRoot: this.repoRoot,
        side,
        path,
        offset,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      });
      sha256 = String(res.sha256 ?? '');
      stale = stale || Boolean(res.stale);
      binary = Boolean(res.binary);
      oversize = Boolean(res.oversize);
      if (binary || oversize) break;
      if (typeof res.chunk === 'string') pieces.push(res.chunk);
      if (res.done) break;
      const next = Number(res.nextOffset ?? 0);
      if (!Number.isSafeInteger(next) || next <= offset) break;
      offset = next;
    }

    const text = pieces.join('');
    if (!binary && !oversize && sha256) {
      const actual = await sha256Hex(text);
      if (actual !== sha256) stale = true;
    }

    const result: FileReadResult = { text, sha256, stale, binary, ...(oversize ? { oversize: true } : {}) };
    const size = text.length * 2;
    if (this.cachedBytes + size <= MAX_LIVE_BYTES) {
      this.cache.set(key, result);
      this.cachedBytes += size;
    }
    return result;
  }

  getCachedText(side: Side, path: string): string | undefined {
    return this.cache.get(`${side}:${path}`)?.text;
  }

  async grep(ids: readonly string[]): Promise<GrepResult> {
    const res = await this.provider.requestRaw('git.grep', { repoRoot: this.repoRoot, ids });
    const hits = Array.isArray(res.hits)
      ? res.hits
          .filter((h): h is { path: string; line: number; text: string } => Boolean(h && typeof h.path === 'string' && typeof h.line === 'number' && typeof h.text === 'string'))
          .slice(0, 5000)
      : [];
    return { hits, truncated: Boolean(res.truncated) };
  }

  requestRaw(action: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.provider.requestRaw(action, { repoRoot: this.repoRoot, ...payload });
  }

  onEvent(listener: (event: HostEvent) => void): () => void {
    return this.provider.onEvent(listener);
  }

  close(): void {
    try {
      void this.provider.requestRaw('git.unwatch', { repoRoot: this.repoRoot }).catch(() => undefined);
    } catch {
      /* ignore */
    }
    this.provider.close();
  }
}
