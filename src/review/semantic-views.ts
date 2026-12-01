import { computeInlineWordDiff } from '../diff/markdown-diff';
import type { FileDiffResult, SemanticChange, SolverObligationResult } from '../diff/types';
import { button, element, markdownFragment } from '../dom';
import { createDiagram } from '../mermaid';
import type { DiagramHandle } from '../mermaid';
import { parseDocument } from '../document';

export interface SemanticViewCallbacks {
  readonly onSelectChange?: (change: SemanticChange) => void;
  readonly onAddNote?: (change: SemanticChange) => void;
  readonly onConfirmMatch?: (change: SemanticChange) => void;
  readonly onJumpToLine?: (side: 'base' | 'target', line: number) => void;
  readonly onOpenAlloySemanticDiff?: () => void;
  readonly onRunSolvers?: () => void;
}

export interface SemanticViewHandle {
  readonly element: HTMLElement;
  destroy(): void;
}

function directionArrow(dir: string): string {
  if (dir === 'stronger') return '↑ stronger';
  if (dir === 'weaker') return '↓ weaker';
  if (dir === 'equivalent') return '= equivalent';
  if (dir === 'incomparable') return '⇅ incomparable';
  return '? unknown';
}

function renderInlineDiffParagraph(before: string, after: string): HTMLElement {
  const wrap = element('div', 'osr-inline-diff');
  const tokens = computeInlineWordDiff(before, after);
  if (!tokens) {
    const delBlock = element('div', 'osr-diff-block-removed', before);
    const addBlock = element('div', 'osr-diff-block-added', after);
    wrap.append(delBlock, addBlock);
    return wrap;
  }
  for (const tok of tokens) {
    if (tok.kind === 'equal') wrap.append(document.createTextNode(tok.text));
    else if (tok.kind === 'ins') wrap.append(element('ins', 'osr-diff-ins', tok.text));
    else wrap.append(element('del', 'osr-diff-del', tok.text));
  }
  return wrap;
}

/** Shared semantic per-file view consumed by both the Review Workspace and the Reader Changes mode. */
export function renderSemanticFileView(
  diff: FileDiffResult,
  baseText: string | undefined,
  targetText: string | undefined,
  dark: boolean,
  confirmedIds: ReadonlySet<string>,
  solverResults: readonly SolverObligationResult[],
  callbacks: SemanticViewCallbacks = {},
): SemanticViewHandle {
  const root = element('div', 'osr-semantic-view');
  const diagrams: DiagramHandle[] = [];

  if (diff.inventory) {
    root.append(element('div', 'osr-banner osr-inventory', diff.inventory));
  }
  if (diff.partiallyParsed) {
    root.append(element('div', 'osr-banner osr-warn', 'Partially parsed: error-recovered Java regions were diffed as opaque token sequences.'));
  }
  if (diff.fallbackReason) {
    root.append(element('div', 'osr-banner osr-warn', diff.fallbackReason));
  }

  // Action bar for Alloy semantic diff (Phase 4) or Java/JML solvers (Phase 8)
  const actionBar = element('div', 'osr-semantic-actions');
  if (diff.differ === 'alloy' && callbacks.onOpenAlloySemanticDiff) {
    actionBar.append(button('Semantic diff… (Alloy 6)', callbacks.onOpenAlloySemanticDiff, 'Open Alloy Explorer Semantic diff view'));
  }
  if (diff.differ === 'java' && callbacks.onRunSolvers) {
    actionBar.append(button('Check refinement obligations (OpenJML / Z3)', callbacks.onRunSolvers, 'Discharge JML & guard obligations using local solver'));
  }
  let showReformatted = false;
  const reformattedCount = diff.changes.filter((c) => c.kind === 'reformatted').length;
  const listContainer = element('div', 'osr-change-cards');
  if (reformattedCount > 0) {
    const toggleBtn = button(`Show reformatted (${reformattedCount})`, () => {
      showReformatted = !showReformatted;
      toggleBtn.textContent = showReformatted ? `Hide reformatted (${reformattedCount})` : `Show reformatted (${reformattedCount})`;
      renderCards();
    });
    actionBar.append(toggleBtn);
  }
  if (actionBar.childElementCount > 0) root.append(actionBar);

  // Front-matter diff table (Phase 2)
  if (diff.frontmatter?.length) {
    const changedFm = diff.frontmatter.filter((f) => f.status !== 'unchanged');
    if (changedFm.length > 0) {
      const fmSection = element('section', 'osr-fm-section');
      fmSection.append(element('h3', '', 'YAML front matter'));
      const table = element('table', 'osr-fm-table');
      const thead = element('thead');
      const hr = element('tr');
      hr.append(element('th', '', 'Key'), element('th', '', 'Status'), element('th', '', 'Base'), element('th', '', 'Target'));
      thead.append(hr);
      table.append(thead);
      const tbody = element('tbody');
      for (const row of changedFm) {
        const tr = element('tr', `osr-fm-${row.status}`);
        tr.append(
          element('td', '', row.key),
          element('td', '', row.status),
          element('td', '', row.oldValue ?? ''),
          element('td', '', row.newValue ?? ''),
        );
        tbody.append(tr);
      }
      table.append(tbody);
      fmSection.append(table);
      root.append(fmSection);
    }
  }

  // Plain Markdown Diff Preview fallback (Phase 2)
  if (diff.differ === 'markdown' && (baseText !== undefined || targetText !== undefined)) {
    const preview = element('section', 'osr-md-preview');
    preview.append(element('h3', '', 'Markdown Diff preview'));
    const targetDoc = targetText !== undefined ? parseDocument(targetText, `file:///${diff.path}`, 'never', false) : null;
    if (targetDoc) {
      const html = targetDoc.parser.renderer.render(targetDoc.tokens, targetDoc.parser.options, {});
      const rendered = element('div', 'osr-md-preview-body');
      rendered.append(markdownFragment(html));
      // Render Mermaid fences through the strict sanitized pipeline
      for (const fence of targetDoc.fences) {
        const placeholder = rendered.querySelector(`[data-osr-fence="${fence.id}"]`);
        if (!placeholder) continue;
        if (fence.language === 'mermaid') {
          const handle = createDiagram(fence);
          diagrams.push(handle);
          placeholder.replaceWith(handle.element);
          void handle.render(dark);
        } else {
          placeholder.replaceWith(element('pre', 'osr-preview-code', fence.source));
        }
      }
      preview.append(rendered);
    }
    root.append(preview);
  }

  // State machine diff diagrams (Phase 7)
  if (diff.stateMachines?.length) {
    for (const sm of diff.stateMachines) {
      const smBox = element('section', 'osr-sm-card');
      const header = element('div', 'osr-sm-header');
      header.append(element('h3', '', `State machine · ${sm.id} (${sm.origin})`));
      if (sm.verdict) {
        header.append(element('span', `osr-chip osr-dir-${sm.verdict.direction}`, `${directionArrow(sm.verdict.direction)} · ${sm.verdict.basis}`));
      }
      smBox.append(header);

      if (sm.notRecognized) {
        smBox.append(element('p', 'osr-muted', sm.notRecognized));
      } else {
        if (sm.witness?.length) {
          smBox.append(element('div', 'osr-sm-witness', `Shortest distinguishing event trace: ${sm.witness.join(' → ')}`));
        }
        const meta: string[] = [];
        if (sm.addedStates.length) meta.push(`+ states: ${sm.addedStates.join(', ')}`);
        if (sm.removedStates.length) meta.push(`− states: ${sm.removedStates.join(', ')}`);
        if (sm.unreachableStates.length) meta.push(`unreachable: ${sm.unreachableStates.join(', ')}`);
        if (sm.deadEnds.length) meta.push(`new dead ends: ${sm.deadEnds.join(', ')}`);
        if (sm.tentativeRenames.length) meta.push(`◇ tentative renames: ${sm.tentativeRenames.map((r) => `${r.base} → ${r.target}`).join(', ')}`);
        if (meta.length) smBox.append(element('p', 'osr-muted', meta.join(' · ')));

        const toggleRow = element('div', 'osr-sm-toggle');
        const diagHost = element('div', 'osr-sm-diagram-host');
        let activeDiag: DiagramHandle | null = null;
        const mountMode = (mode: 'merged' | 'base' | 'target'): void => {
          activeDiag?.destroy();
          const src = mode === 'merged' ? sm.mergedMermaid : mode === 'base' ? sm.baseMermaid : sm.targetMermaid;
          activeDiag = createDiagram({ id: `sm-${sm.id}-${mode}`, language: 'mermaid', source: src, line: 1 });
          diagrams.push(activeDiag);
          diagHost.replaceChildren(activeDiag.element);
          void activeDiag.render(dark);
        };
        toggleRow.append(
          button('Merged', () => mountMode('merged')),
          button('Before', () => mountMode('base')),
          button('After', () => mountMode('target')),
        );
        smBox.append(toggleRow, diagHost);
        mountMode('merged');
      }
      root.append(smBox);
    }
  }

  // Solver results panel (Phase 8)
  if (solverResults.length > 0) {
    const sBox = element('section', 'osr-solver-results');
    sBox.append(element('h3', '', `Refinement obligation checks (${solverResults.length})`));
    for (const r of solverResults) {
      const card = element('div', `osr-solver-card osr-solver-${r.status}`);
      card.append(
        element('strong', '', `${r.owner} · ${r.kind} (${r.direction})`),
        element('span', `osr-chip osr-solver-badge-${r.status}`, `${r.status} · ${r.backend}${r.toolVersion ? ` ${r.toolVersion}` : ''}`),
      );
      if (r.counterexample) card.append(element('p', 'osr-solver-ce', `Counterexample: ${r.counterexample}`));
      if (r.failingClause) card.append(element('p', 'osr-muted', `Failing clause: ${r.failingClause}`));
      if (r.reason) card.append(element('p', 'osr-muted', r.reason));
      if (r.assumptions.length) card.append(element('p', 'osr-muted', `Assumptions: ${r.assumptions.join('; ')}`));
      if (r.smtlib) {
        const copyBtn = button('Copy SMT-LIB2', () => {
          void navigator.clipboard.writeText(r.smtlib!).then(() => { copyBtn.textContent = 'Copied'; }).catch(() => undefined);
        });
        card.append(copyBtn);
      }
      sBox.append(card);
    }
    root.append(sBox);
  }

  // Semantic change cards
  const renderCards = (): void => {
    listContainer.replaceChildren();
    const visible = diff.changes.filter((c) => showReformatted || c.kind !== 'reformatted');
    if (visible.length === 0) {
      listContainer.append(element('p', 'osr-muted', 'No semantic changes in this file (only formatting or comments changed).'));
      return;
    }

    for (const change of visible) {
      const isGhost = change.kind === 'removed';
      const card = element('article', `osr-change-card osr-kind-${change.kind}${isGhost ? ' osr-ghost-card' : ''}`);
      card.dataset.changeId = change.id;

      const head = element('div', 'osr-change-head');
      const kindBadge = element('span', `osr-badge osr-badge-${change.kind}`, change.kind);
      const entityBadge = element('span', 'osr-badge osr-badge-entity', change.entity);
      const title = element('strong', 'osr-change-title', change.label);
      head.append(kindBadge, entityBadge, title);

      if (change.match) {
        const isConfirmed = confirmedIds.has(change.id);
        const matchText = isConfirmed ? 'confirmed' : change.match === 'tentative' ? '◇ tentative' : 'key';
        head.append(element('span', `osr-chip osr-match-${isConfirmed ? 'confirmed' : change.match}`, matchText));
      }
      if (change.verdict) {
        head.append(element('span', `osr-chip osr-dir-${change.verdict.direction}`, `${directionArrow(change.verdict.direction)} (${change.verdict.basis})`));
      }
      for (const flag of change.evidence) {
        head.append(element('span', 'osr-chip osr-flag', flag));
      }
      card.append(head);

      // Facets / EARS slot table / JML clause diff rows / inline word diff
      if (change.facets.length > 0) {
        const facetTable = element('div', 'osr-facets');
        for (const f of change.facets) {
          const row = element('div', 'osr-facet-row');
          row.append(element('span', 'osr-facet-name', f.name));
          if (f.before !== undefined && f.after !== undefined) {
            row.append(renderInlineDiffParagraph(f.before, f.after));
          } else if (f.after !== undefined) {
            row.append(element('ins', 'osr-diff-ins', f.after));
          } else if (f.before !== undefined) {
            row.append(element('del', 'osr-diff-del', f.before));
          }
          facetTable.append(row);
        }
        card.append(facetTable);
      }

      // Card actions: jump to source, confirm tentative match, add note
      const foot = element('div', 'osr-change-actions');
      if (callbacks.onSelectChange) {
        foot.append(button('Inspect', () => callbacks.onSelectChange!(change)));
      }
      for (const anchor of change.anchors) {
        if (callbacks.onJumpToLine) {
          foot.append(button(`${anchor.side} L${anchor.line}`, () => callbacks.onJumpToLine!(anchor.side, anchor.line)));
        }
      }
      if (change.match === 'tentative' && !confirmedIds.has(change.id) && callbacks.onConfirmMatch) {
        foot.append(button('Confirm ◇ match', () => callbacks.onConfirmMatch!(change)));
      }
      if (callbacks.onAddNote) {
        foot.append(button('Add note', () => callbacks.onAddNote!(change)));
      }
      card.append(foot);

      card.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        callbacks.onSelectChange?.(change);
      });
      listContainer.append(card);
    }
  };

  renderCards();
  root.append(listContainer);

  return {
    element: root,
    destroy: () => {
      for (const d of diagrams) d.destroy();
    },
  };
}
