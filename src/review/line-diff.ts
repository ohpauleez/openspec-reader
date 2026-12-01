import { Change, MergeView, presentableDiff, unifiedMergeView } from '@codemirror/merge';
import type { DiffConfig } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';
import { languageExtension } from '../code';

export interface LineDiffOptions {
  readonly baseText: string;
  readonly targetText: string;
  readonly path: string;
  readonly mode: 'split' | 'unified';
  readonly ignoreWhitespace: boolean;
  readonly collapseUnchanged: boolean;
  readonly dark: boolean;
  readonly onLineClick?: (side: 'base' | 'target', line: number) => void;
}

export interface LineDiffHandle {
  readonly element: HTMLElement;
  destroy(): void;
  revealLine(side: 'base' | 'target', line: number): void;
}

/**
 * Determine whether two paired lines are at least 20% similar so word-level highlights stay readable.
 * Threshold convention adopted from difit's `shouldComputeWordDiff`.
 */
export function shouldComputeWordDiff(a: string, b: string): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const maxLen = Math.max(ta.length, tb.length);
  if (maxLen === 0) return false;
  // Character bigram Dice similarity (fast and order-sensitive)
  if (ta.length < 2 || tb.length < 2) return ta === tb;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < ta.length - 1; i++) {
    const bg = ta.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < tb.length - 1; i++) {
    const bg = tb.slice(i, i + 2);
    const count = bigrams.get(bg) ?? 0;
    if (count > 0) {
      shared++;
      bigrams.set(bg, count - 1);
    }
  }
  const similarity = (2 * shared) / (ta.length - 1 + tb.length - 1);
  return similarity >= 0.2;
}

/** Map a file path to a language name accepted by `languageExtension`. */
export function languageForPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return ext;
}

/** Custom diff override supporting ignore-whitespace and the >=20% word-highlight similarity cutoff. */
export function buildLineDiffConfig(ignoreWhitespace: boolean): DiffConfig {
  return {
    scanLimit: 500,
    timeout: 1500,
    override: (a: string, b: string): readonly Change[] => {
      if (ignoreWhitespace && a.replace(/[ \t]+/g, ' ').trim() === b.replace(/[ \t]+/g, ' ').trim()) {
        return [];
      }
      const raw = presentableDiff(a, b, { scanLimit: 500, timeout: 1000 });
      if (raw.length <= 1) return raw;
      // For single-line chunks that are < 20% similar, collapse noisy fragmented word marks into one clean block change
      if (!a.includes('\n') && !b.includes('\n') && !shouldComputeWordDiff(a, b)) {
        return [new Change(0, a.length, 0, b.length)];
      }
      return raw;
    },
  };
}

/** Create a read-only CodeMirror merge view (split or unified) for any text file. */
export function createLineDiffView(options: LineDiffOptions): LineDiffHandle {
  const container = document.createElement('div');
  container.className = `osr-line-diff osr-line-diff-${options.mode}`;

  const lang = languageExtension(languageForPath(options.path));
  const commonExtensions = (side: 'base' | 'target'): Extension[] => [
    lang,
    lineNumbers(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    ...(options.dark ? [oneDark] : []),
    ...(options.onLineClick
      ? [
          EditorView.domEventHandlers({
            dblclick: (_event, view) => {
              const pos = view.state.selection.main.head;
              const line = view.state.doc.lineAt(pos).number;
              options.onLineClick!(side, line);
            },
          }),
        ]
      : []),
  ];

  const diffConfig = buildLineDiffConfig(options.ignoreWhitespace);
  const collapse = options.collapseUnchanged ? { margin: 3, minSize: 4 } : undefined;

  let mergeView: MergeView | null = null;
  let unifiedView: EditorView | null = null;

  if (options.mode === 'split') {
    mergeView = new MergeView({
      parent: container,
      a: { doc: options.baseText, extensions: commonExtensions('base') },
      b: { doc: options.targetText, extensions: commonExtensions('target') },
      highlightChanges: true,
      gutter: true,
      collapseUnchanged: collapse,
      diffConfig,
    });
  } else {
    unifiedView = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: options.targetText,
        extensions: [
          ...commonExtensions('target'),
          unifiedMergeView({
            original: options.baseText,
            highlightChanges: true,
            gutter: true,
            allowInlineDiffs: true,
            mergeControls: false,
            collapseUnchanged: collapse,
            diffConfig,
          }),
        ],
      }),
    });
  }

  return {
    element: container,
    destroy: () => {
      mergeView?.destroy();
      unifiedView?.destroy();
    },
    revealLine: (side, line) => {
      const targetView = mergeView ? (side === 'base' ? mergeView.a : mergeView.b) : unifiedView;
      if (!targetView) return;
      const clamped = Math.max(1, Math.min(line, targetView.state.doc.lines));
      const pos = targetView.state.doc.line(clamped).from;
      targetView.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      });
    },
  };
}
