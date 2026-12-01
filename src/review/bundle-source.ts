import { validateChangeSet } from '../diff/types';
import type { ChangeSet, FileChange, Side } from '../diff/types';
import type { HelloResult, HostEvent } from '../alloy-viz/types';
import { notesStorageKey, reviewStorageKey } from './storage-model';

export interface FileReadResult {
  readonly text: string;
  readonly sha256: string;
  readonly stale: boolean;
  readonly binary: boolean;
  readonly oversize?: boolean;
}

export interface GrepResult {
  readonly hits: readonly { readonly path: string; readonly line: number; readonly text: string }[];
  readonly truncated: boolean;
}

/** Unified source interface so workspace code is identical for live native-host and imported CI bundles. */
export interface ReviewSource {
  readonly kind: 'live' | 'bundle';
  readonly repoRoot?: string;
  readonly capabilities: readonly string[];
  readonly hello?: HelloResult;
  readonly changeSet: ChangeSet;
  readonly storageKey: string;
  readonly notesKey: string;
  readFile(side: Side, path: string): Promise<FileReadResult>;
  getCachedText(side: Side, path: string): string | undefined;
  refresh?(): Promise<ChangeSet>;
  grep?(ids: readonly string[]): Promise<GrepResult>;
  requestRaw?(action: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  onEvent?(listener: (event: HostEvent) => void): () => void;
  close(): void;
}

/** Bundle-backed source (pure; no native host or browser extension runtime required). */
export class BundleReviewSource implements ReviewSource {
  readonly kind = 'bundle' as const;
  readonly capabilities: readonly string[] = [];
  readonly storageKey: string;
  readonly notesKey: string;
  private readonly fileMap = new Map<string, FileChange>();

  constructor(readonly changeSet: ChangeSet) {
    this.storageKey = reviewStorageKey('bundle', changeSet.repository.name, changeSet.repository.head);
    this.notesKey = notesStorageKey('bundle', changeSet.repository.name, changeSet.repository.head);
    for (const file of changeSet.files) {
      this.fileMap.set(file.path, file);
      if (file.oldPath) this.fileMap.set(file.oldPath, file);
    }
  }

  static fromJson(raw: unknown): BundleReviewSource {
    const parsed = validateChangeSet(raw);
    if (!parsed) throw new Error('Invalid openspec-review bundle');
    return new BundleReviewSource(parsed);
  }

  async readFile(side: Side, path: string): Promise<FileReadResult> {
    const file = this.fileMap.get(path);
    const info = side === 'base' ? file?.base : file?.target;
    if (!file || !info) throw new Error(`File ${side}:${path} not present in bundle`);
    if (file.binary) return { text: '', sha256: info.sha256, stale: false, binary: true };
    if (info.oversize) return { text: '', sha256: info.sha256, stale: false, binary: false, oversize: true };
    if (info.text === undefined) throw new Error(`Inline text omitted for ${side}:${path} (bundle size budget)`);
    return { text: info.text, sha256: info.sha256, stale: false, binary: false };
  }

  getCachedText(side: Side, path: string): string | undefined {
    const file = this.fileMap.get(path);
    return side === 'base' ? file?.base?.text : file?.target?.text;
  }

  close(): void {
    /* no resources */
  }
}
