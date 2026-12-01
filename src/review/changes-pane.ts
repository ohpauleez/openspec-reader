import browser from 'webextension-polyfill';
import type { FileChange, FileDiffResult, ReviewNote, SemanticChange, Side } from '../diff/types';
import { button, element } from '../dom';
import { createLineDiffView } from './line-diff';
import type { LineDiffHandle } from './line-diff';
import { createEntityNote } from './notes';
import { renderSemanticFileView } from './semantic-views';
import type { SemanticViewHandle } from './semantic-views';
import { loadReviewNotes, notesStorageKey, saveReviewNotes } from './storage';

interface ReviewFileResponse {
  readonly state: 'changed' | 'untracked' | 'unchanged' | 'not-in-repo' | 'not-local' | 'permission-required' | 'host-missing-git' | 'binary-or-oversize' | 'generated' | 'stale' | 'error';
  readonly repoRoot?: string;
  readonly repoName?: string;
  readonly relPath?: string;
  readonly head?: string;
  readonly capturedAt?: string;
  readonly file?: FileChange;
  readonly baseText?: string;
  readonly targetText?: string;
  readonly diff?: FileDiffResult;
  readonly error?: string;
}

export interface ReaderChangesPane {
  readonly element: HTMLElement;
  load(dark: boolean): Promise<void>;
  setDark(dark: boolean): void;
  changedKeys(): ReadonlySet<string>;
  destroy(): void;
}

/** Single-file Changes mode pane inside the reader (Phase 10). Never requests permissions from a content script. */
export function createReaderChangesPane(onDiffLoaded?: (diff: FileDiffResult | null) => void): ReaderChangesPane {
  const container = element('section', 'osr-changes-pane');
  container.hidden = true;
  let dark = false;
  let semanticHandle: SemanticViewHandle | null = null;
  let lineDiffHandle: LineDiffHandle | null = null;
  let showLineDiff = false;
  let lastResponse: ReviewFileResponse | null = null;
  let notes: ReviewNote[] = [];
  let changedEntityKeys = new Set<string>();

  const cleanupViews = (): void => {
    semanticHandle?.destroy();
    semanticHandle = null;
    lineDiffHandle?.destroy();
    lineDiffHandle = null;
  };

  const openWorkspace = (pathHint?: string, filePath?: string): void => {
    void browser.runtime.sendMessage({
      type: 'review-open',
      launch: { ...(pathHint ? { path: pathHint } : {}), ...(filePath ? { filePath } : {}) },
    });
  };

  const render = (): void => {
    cleanupViews();
    container.replaceChildren();
    const res = lastResponse;
    if (!res) {
      container.append(element('p', 'osr-muted', 'Loading changes against HEAD…'));
      return;
    }

    if (res.state === 'not-local') {
      container.append(element('div', 'osr-banner', 'Changes mode is available for local file:// documents inside a git repository.'));
      return;
    }
    if (res.state === 'permission-required') {
      const box = element('div', 'osr-banner');
      box.append(
        element('p', '', 'Native messaging access has not been granted yet. Open the Review workspace to connect to the local native host.'),
        button('Open in Review workspace', () => openWorkspace(location.href)),
      );
      container.append(box);
      return;
    }
    if (res.state === 'host-missing-git') {
      container.append(element('div', 'osr-banner osr-warn', 'Installed native host lacks git capability. Reinstall with npm run native:install.'));
      return;
    }
    if (res.state === 'not-in-repo') {
      container.append(element('div', 'osr-banner', 'This file is not inside a git repository.'));
      return;
    }
    if (res.state === 'error') {
      container.append(element('div', 'osr-banner osr-warn', `Could not load changes: ${res.error ?? 'Unknown error'}`));
      return;
    }

    const shortHead = res.head ? res.head.slice(0, 7) : 'unborn';
    const timeStr = res.capturedAt ? res.capturedAt.slice(11, 16) : '';
    const header = element('div', 'osr-changes-header');
    header.append(
      element('strong', '', `vs HEAD ${shortHead}${timeStr ? ` · captured ${timeStr}` : ''}`),
      button('Refresh', () => { void load(dark); }),
      button(showLineDiff ? 'Semantic view' : 'Line diff', () => { showLineDiff = !showLineDiff; render(); }),
      button('Open in Review workspace', () => openWorkspace(res.repoRoot ?? location.href, res.relPath)),
    );
    container.append(header);

    if (res.state === 'unchanged') {
      container.append(element('div', 'osr-banner', 'Unchanged relative to HEAD.'));
      return;
    }
    if (res.state === 'binary-or-oversize') {
      container.append(element('div', 'osr-banner osr-warn', 'Binary or oversize file: open in the Review workspace for details.'));
      return;
    }
    if (res.state === 'generated') {
      container.append(element('div', 'osr-banner osr-warn', `Generated file (${res.file?.generated?.source}: ${res.file?.generated?.pattern}).`));
      return;
    }
    if (res.state === 'stale') {
      const box = element('div', 'osr-banner osr-warn');
      box.append(element('span', '', 'File changed during capture (stale). '), button('Refresh', () => { void load(dark); }));
      container.append(box);
      return;
    }

    if (showLineDiff) {
      lineDiffHandle = createLineDiffView({
        baseText: res.baseText ?? '',
        targetText: res.targetText ?? '',
        path: res.relPath ?? 'file',
        mode: 'split',
        ignoreWhitespace: false,
        collapseUnchanged: true,
        dark,
      });
      container.append(lineDiffHandle.element);
      return;
    }

    if (res.diff) {
      semanticHandle = renderSemanticFileView(
        res.diff,
        res.baseText,
        res.targetText,
        dark,
        new Set(),
        [],
        {
          onJumpToLine: () => { showLineDiff = true; render(); },
          onAddNote: (change: SemanticChange) => {
            if (!res.repoRoot || !res.relPath) return;
            const body = window.prompt(`Review note for ${change.label}:`);
            if (!body?.trim()) return;
            const side: Side = change.anchors.some((a) => a.side === 'target') ? 'target' : 'base';
            const src = side === 'target' ? res.targetText : res.baseText;
            const note = createEntityNote(body.trim(), change, side, res.relPath, src, {
              head: res.head ?? '',
              capturedAt: res.capturedAt ?? new Date().toISOString(),
            });
            notes = [note, ...notes];
            const key = notesStorageKey('live', res.repoRoot, res.head ?? '');
            void saveReviewNotes(key, notes);
            render();
          },
          onOpenAlloySemanticDiff: () => {
            if (!res.relPath) return;
            void browser.runtime.sendMessage({
              type: 'alloy-semantic-diff',
              launch: {
                title: res.relPath,
                repoRoot: res.repoRoot,
                path: res.relPath,
                baseSource: res.baseText ?? '',
                targetSource: res.targetText ?? '',
              },
            });
          },
        },
      );
      container.append(semanticHandle.element);

      // Show existing file review notes in place (shared storage with workspace)
      const fileNotes = notes.filter((n) => n.anchor.path === res.relPath);
      if (fileNotes.length > 0) {
        const notesBox = element('section', 'osr-changes-notes');
        notesBox.append(element('h3', '', `Review notes (${fileNotes.length})`));
        for (const n of fileNotes) {
          notesBox.append(element('p', '', `${n.anchor.kind === 'entity' ? n.anchor.key : `L${n.anchor.lines.start}`}: ${n.body}`));
        }
        container.append(notesBox);
      }
    }
  };

  const load = async (isDark: boolean): Promise<void> => {
    dark = isDark;
    lastResponse = null;
    render();
    try {
      const response = (await browser.runtime.sendMessage({ type: 'review-file', url: location.href })) as ReviewFileResponse | undefined;
      if (!response || typeof response !== 'object' || typeof response.state !== 'string') {
        lastResponse = { state: 'error', error: 'No valid response from extension background service.' };
        onDiffLoaded?.(null);
        render();
        return;
      }
      lastResponse = response;
      changedEntityKeys = new Set((response.diff?.changes ?? []).map((c) => c.key));
      if (response.repoRoot) {
        const key = notesStorageKey('live', response.repoRoot, response.head ?? '');
        notes = await loadReviewNotes(key);
      }
      onDiffLoaded?.(response.diff ?? null);
      render();
    } catch (err) {
      lastResponse = { state: 'error', error: err instanceof Error ? err.message : String(err) };
      onDiffLoaded?.(null);
      render();
    }
  };

  return {
    element: container,
    load,
    setDark: (next) => { dark = next; if (!container.hidden && lastResponse) render(); },
    changedKeys: () => changedEntityKeys,
    destroy: cleanupViews,
  };
}
