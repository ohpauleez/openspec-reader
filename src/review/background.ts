import browser from 'webextension-polyfill';
import { NativeProvider } from '../alloy-viz/provider';
import type { HelloResult } from '../alloy-viz/types';
import { diffFileContent } from '../diff/diff-worker';
import { validateChangeSet } from '../diff/types';
import type { FileChange } from '../diff/types';

export interface ReviewLaunch {
  readonly path?: string;
  readonly filePath?: string;
  readonly capturedAt: number;
}

export interface AlloySemanticDiffLaunch {
  readonly title: string;
  readonly repoRoot?: string;
  readonly path: string;
  readonly baseSource: string;
  readonly targetSource: string;
  readonly capturedAt: number;
}

function validateReviewLaunch(value: unknown): ReviewLaunch | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const path = typeof v.path === 'string' && v.path.length <= 4096 ? v.path : undefined;
  const filePath = typeof v.filePath === 'string' && v.filePath.length <= 4096 ? v.filePath : undefined;
  return { ...(path ? { path } : {}), ...(filePath ? { filePath } : {}), capturedAt: Date.now() };
}

function validateSemanticDiffLaunch(value: unknown): AlloySemanticDiffLaunch | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.title !== 'string' || typeof v.path !== 'string') return null;
  if (typeof v.baseSource !== 'string' || typeof v.targetSource !== 'string') return null;
  if (v.baseSource.length + v.targetSource.length > 8 * 1024 * 1024) return null;
  return {
    title: v.title.slice(0, 512),
    ...(typeof v.repoRoot === 'string' ? { repoRoot: v.repoRoot.slice(0, 4096) } : {}),
    path: v.path.slice(0, 4096),
    baseSource: v.baseSource,
    targetSource: v.targetSource,
    capturedAt: Date.now(),
  };
}

async function prunePrefixedKeys(prefix: string, keepKey: string, max = 20): Promise<void> {
  const all = await browser.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(prefix));
  keys.sort((a, b) => Number((all[a] as { capturedAt?: number })?.capturedAt ?? 0) - Number((all[b] as { capturedAt?: number })?.capturedAt ?? 0));
  if (keys.length > max) {
    await browser.storage.local.remove(keys.filter((k) => k !== keepKey).slice(0, keys.length - max));
  }
}

async function readChunkedSide(provider: NativeProvider, repoRoot: string, side: 'base' | 'target', relPath: string): Promise<{ text: string; binary: boolean; oversize: boolean; stale: boolean }> {
  let offset = 0;
  const pieces: string[] = [];
  let binary = false;
  let oversize = false;
  let stale = false;
  for (let i = 0; i < 64; i++) {
    const res = await provider.requestRaw('git.read', { repoRoot, side, path: relPath, offset });
    binary = Boolean(res.binary);
    oversize = Boolean(res.oversize);
    stale = stale || Boolean(res.stale);
    if (binary || oversize) break;
    if (typeof res.chunk === 'string') pieces.push(res.chunk);
    if (res.done) break;
    const next = Number(res.nextOffset ?? 0);
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  return { text: pieces.join(''), binary, oversize, stale };
}

const HANDLED_REVIEW_TYPES = new Set(['review-open', 'alloy-semantic-diff', 'review-file']);

async function handleReviewMessage(msg: Record<string, unknown>, sender: browser.Runtime.MessageSender): Promise<unknown> {
  if (sender.id !== browser.runtime.id) throw new Error('Unknown sender');

  if (msg.type === 'review-open') {
    const launch = validateReviewLaunch(msg.launch ?? {});
    if (!launch) throw new Error('Invalid review launch');
    const token = crypto.randomUUID();
    const key = `review-launch:${token}`;
    await browser.storage.local.set({ [key]: launch });
    await prunePrefixedKeys('review-launch:', key);
    await browser.tabs.create({ url: browser.runtime.getURL(`review.html#${token}`) });
    return { token };
  }

  if (msg.type === 'alloy-semantic-diff') {
    const launch = validateSemanticDiffLaunch(msg.launch);
    if (!launch) throw new Error('Invalid Alloy semantic diff launch');
    const token = crypto.randomUUID();
    const key = `alloy-semantic-launch:${token}`;
    await browser.storage.local.set({ [key]: launch });
    await prunePrefixedKeys('alloy-semantic-launch:', key);
    await browser.tabs.create({ url: browser.runtime.getURL(`alloy.html#semantic:${token}`) });
    return { token };
  }

  if (msg.type === 'review-file') {
    const url = typeof msg.url === 'string' ? msg.url : '';
    if (!url.startsWith('file:')) return { state: 'not-local' };
    const hasPerm = await browser.permissions.contains({ permissions: ['nativeMessaging'] });
    if (!hasPerm) return { state: 'permission-required' };

    const provider = new NativeProvider();
    try {
      const hello = (await provider.connect(true)) as unknown as HelloResult;
      if (!hello.capabilities.includes('git')) return { state: 'host-missing-git' };
      let loc: Record<string, unknown>;
      try {
        loc = await provider.requestRaw('git.locate', { path: url });
      } catch {
        return { state: 'not-in-repo' };
      }
      const repoRoot = String(loc.root ?? '');
      const head = String(loc.head ?? '');
      const repoName = String(loc.name ?? '');
      const changesRes = await provider.requestRaw('git.changes', { repoRoot });
      const changeSet = validateChangeSet(changesRes.changeSet);
      if (!changeSet) return { state: 'error', error: 'Invalid change set from host' };

      // Prefer realpath-resolved relPath from git.locate (handles symlinked directories), falling back to URL path
      let relPath = typeof loc.relPath === 'string' ? loc.relPath : '';
      if (!relPath) {
        const decoded = decodeURIComponent(new URL(url.split('#')[0]).pathname);
        const normRoot = repoRoot.replace(/\/+$/, '');
        relPath = decoded.startsWith(`${normRoot}/`) ? decoded.slice(normRoot.length + 1) : '';
      }
      if (!relPath) return { state: 'not-in-repo' };

      const entry: FileChange | undefined = changeSet.files.find((f) => f.path === relPath);
      if (!entry) {
        return { state: 'unchanged', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt };
      }
      if (entry.binary || entry.base?.oversize || entry.target?.oversize) {
        return { state: 'binary-or-oversize', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt, file: entry };
      }
      if (entry.generated) {
        return { state: 'generated', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt, file: entry };
      }

      let baseText: string | undefined;
      let targetText: string | undefined;
      let stale = false;
      if (entry.status !== 'added' && entry.status !== 'untracked') {
        const b = await readChunkedSide(provider, repoRoot, 'base', entry.oldPath ?? entry.path);
        if (b.binary || b.oversize) return { state: 'binary-or-oversize', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt, file: entry };
        baseText = b.text;
        stale = stale || b.stale;
      }
      if (entry.status !== 'deleted') {
        const t = await readChunkedSide(provider, repoRoot, 'target', entry.path);
        if (t.binary || t.oversize) return { state: 'binary-or-oversize', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt, file: entry };
        targetText = t.text;
        stale = stale || t.stale;
      }
      if (stale) {
        return { state: 'stale', repoRoot, repoName, relPath, head, capturedAt: changeSet.capturedAt, file: entry };
      }

      const diff = diffFileContent(entry.path, baseText, targetText);
      return {
        state: entry.status === 'untracked' || entry.status === 'added' ? 'untracked' : 'changed',
        repoRoot,
        repoName,
        relPath,
        head,
        capturedAt: changeSet.capturedAt,
        file: entry,
        baseText,
        targetText,
        diff,
      };
    } catch (err) {
      return { state: 'error', error: err instanceof Error ? err.message : String(err) };
    } finally {
      provider.close();
    }
  }

  return undefined;
}

/** Register background handlers for Review workspace launch, Alloy semantic diff launch, and Reader Changes mode (`review-file`). */
export function registerReviewWorkspace(): void {
  browser.runtime.onMessage.addListener((message: unknown, sender: browser.Runtime.MessageSender) => {
    if (!message || typeof message !== 'object' || !('type' in message)) return undefined;
    const msg = message as Record<string, unknown>;
    if (typeof msg.type !== 'string' || !HANDLED_REVIEW_TYPES.has(msg.type)) return undefined;
    return handleReviewMessage(msg, sender);
  });
}
