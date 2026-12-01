import browser from 'webextension-polyfill';
import { parseAlloyDocument } from '../alloy-document';
import { parseDocument } from '../document';
import { diffFileContent } from '../diff/diff-worker';
import type { DiffWorkerRequest, DiffWorkerResponse } from '../diff/diff-worker';
import { buildChangeOverview, buildSemanticChangesExport } from '../diff/overview';
import type { ChangeOverview } from '../diff/overview';
import { buildContractSmtObligations } from '../diff/smt-translator';
import { CANONICAL_ID_RE, DEFAULT_TRACE_CONFIG, extractTracesFromFile } from '../diff/traceability';
import type {
  ChangeSet,
  FileChange,
  FileDiffResult,
  NoteStatus,
  OpenJmlRepoConfig,
  ReviewNote,
  SemanticChange,
  Side,
  SolverObligationResult,
  TraceReference,
} from '../diff/types';
import { button, element } from '../dom';
import { parseJavaDocument } from '../java-document';
import { parseJmlContract } from '../jml';
import { renderReader } from '../render';
import type { Reader, ReaderModel } from '../render';
import { loadSettings } from '../settings';
import type { Settings } from '../settings';
import { createLineDiffView } from './line-diff';
import type { LineDiffHandle } from './line-diff';
import { createEntityNote, createLineNote, exportNotesMarkdown, formatNoteLocation } from './notes';
import { renderSemanticFileView } from './semantic-views';
import type { SemanticViewHandle } from './semantic-views';
import { BundleReviewSource, LiveReviewSource } from './source';
import type { ReviewSource } from './source';
import {
  clearReviewNotes,
  evaluateNoteStatus,
  isFileViewed,
  loadOpenJmlRepoConfig,
  loadReviewNotes,
  loadReviewSessionState,
  pruneStaleViewedMarks,
  saveOpenJmlRepoConfig,
  saveReviewNotes,
  saveReviewSessionState,
  setFileViewed,
} from './storage';
import type { ViewedMark } from './storage';

type MainTab = 'semantic' | 'rendered' | 'line';

interface ActiveHandles {
  semantic?: SemanticViewHandle;
  lineDiff?: LineDiffHandle;
  readers: Reader[];
}

function statusLetter(status: FileChange['status']): string {
  switch (status) {
    case 'modified': return 'M';
    case 'added': return 'A';
    case 'deleted': return 'D';
    case 'renamed': return 'R';
    case 'untracked': return '?';
    case 'type-changed': return 'T';
  }
}

function fileGroupName(file: FileChange): string {
  if (file.generated) return 'Generated files';
  const specMatch = /^openspec\/specs\/([^/]+)\//.exec(file.path);
  if (specMatch) return `openspec/specs/${specMatch[1]}`;
  const changeMatch = /^openspec\/changes\/([^/]+)\//.exec(file.path);
  if (changeMatch) return `openspec/changes/${changeMatch[1]}`;
  const lower = file.path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'Spec / Markdown';
  if (lower.endsWith('.als')) return 'Alloy';
  if (lower.endsWith('.java') || lower.endsWith('.jml')) return 'Java / JML';
  return 'Other';
}

function hasSemanticDiffer(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.als') || lower.endsWith('.java') || lower.endsWith('.jml');
}

function downloadFile(filename: string, content: string, mime = 'application/json'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseForReader(path: string, source: string): ReaderModel | null {
  const url = `file:///${path.replace(/^\/+/, '')}`;
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return parseDocument(source, url);
  if (lower.endsWith('.als')) return parseAlloyDocument(source, url);
  if (lower.endsWith('.java') || lower.endsWith('.jml')) return parseJavaDocument(source, url);
  return null;
}

/** Worker pool helper with per-file deadline and capture-epoch cancellation. */
class DiffWorkerClient {
  private worker: Worker | null = null;
  private serial = 0;
  private pending = new Map<string, { resolve: (r: FileDiffResult) => void; timer: ReturnType<typeof setTimeout> }>();

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const url = typeof browser !== 'undefined' && browser.runtime?.getURL ? browser.runtime.getURL('diff-worker.js') : 'diff-worker.js';
      this.worker = new Worker(url, { type: 'module' });
      this.worker.addEventListener('message', (event: MessageEvent<DiffWorkerResponse>) => {
        const msg = event.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg.result);
      });
      this.worker.addEventListener('error', () => {
        this.reset();
      });
      return this.worker;
    } catch {
      return null;
    }
  }

  diff(path: string, baseText: string | undefined, targetText: string | undefined, deadlineMs = 4500): Promise<FileDiffResult> {
    const w = this.ensureWorker();
    if (!w) return Promise.resolve(diffFileContent(path, baseText, targetText));
    const id = `diff-${++this.serial}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.reset();
        resolve({
          path,
          differ: 'line',
          changes: [{ id: `timeout-${path}`, entity: 'file', key: path, label: `Diff worker timed out (${deadlineMs} ms)`, kind: 'unclassified', anchors: [], facets: [], evidence: [], children: [] }],
          fallbackReason: `Semantic differ timed out after ${deadlineMs} ms; showing line diff`,
        });
      }, deadlineMs);
      this.pending.set(id, { resolve, timer });
      const req: DiffWorkerRequest = { id, path, baseText, targetText };
      w.postMessage(req);
    });
  }

  reset(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ path: id, differ: 'line', changes: [], fallbackReason: 'Cancelled' });
    }
    this.pending.clear();
  }
}

export class ReviewWorkspace {
  private source: ReviewSource | null = null;
  private unsubWatch: (() => void) | null = null;
  private worker = new DiffWorkerClient();
  private captureEpoch = 0;
  private selectedPath: string | null = null; // null => Overview
  private activeTab: MainTab = 'semantic';
  private lineMode: 'split' | 'unified' = 'split';
  private ignoreWhitespace = false;
  private collapseUnchanged = true;
  private dark = false;
  private settings!: Settings;
  private diffsByPath = new Map<string, FileDiffResult>();
  private overview: ChangeOverview | null = null;
  private viewedMarks: ViewedMark[] = [];
  private confirmedMatches = new Set<string>();
  private collapsedGroups = new Set<string>(['Generated files']);
  private notes: ReviewNote[] = [];
  private noteFilter: 'all' | NoteStatus = 'all';
  private includeExcerpts = true;
  private selectedChange: SemanticChange | null = null;
  private solverResultsByPath = new Map<string, SolverObligationResult[]>();
  private openJmlConfig: OpenJmlRepoConfig | null = null;
  private handles: ActiveHandles = { readers: [] };
  private watchBanner!: HTMLElement;
  private sidebarEl!: HTMLElement;
  private mainEl!: HTMLElement;
  private inspectorEl!: HTMLElement;
  private pathInput!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private shortcutsModal: HTMLElement | null = null;

  constructor(private readonly root: HTMLElement) {}

  async init(): Promise<void> {
    this.settings = await loadSettings();
    this.dark = this.settings.theme === 'dark' || (this.settings.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
    this.root.classList.toggle('dark', this.dark);
    this.buildShell();
    this.installKeyboard();

    window.addEventListener('beforeunload', () => this.destroy());

    // Check launch token in location.hash (`review.html#<token>`)
    const token = location.hash.replace(/^#/, '');
    if (token) {
      try {
        const key = `review-launch:${token}`;
        const raw = (await browser.storage.local.get(key))[key] as { path?: string; filePath?: string } | undefined;
        if (raw?.path) {
          this.pathInput.value = raw.path;
          const hasPerm = await browser.permissions.contains({ permissions: ['nativeMessaging'] });
          if (hasPerm) {
            await this.connectLive(raw.path, true, raw.filePath);
          } else {
            this.statusEl.textContent = 'Click Connect to grant native messaging access and capture working-tree changes.';
          }
        }
      } catch {
        /* ignore launch token failure */
      }
    }
  }

  private buildShell(): void {
    this.root.replaceChildren();
    const header = element('header', 'rw-header');
    header.append(element('h1', '', '◈ Semantic change review'));

    this.pathInput = element('input', 'rw-path-input') as HTMLInputElement;
    this.pathInput.type = 'text';
    this.pathInput.placeholder = 'Repository path or file:// URL…';
    this.pathInput.setAttribute('aria-label', 'Repository path');

    const connectBtn = button('Connect', () => { void this.connectLive(this.pathInput.value.trim(), false); }, 'Connect to local native host');
    const refreshBtn = button('Refresh', () => { void this.refreshLive(); }, 'Re-capture working tree against HEAD');

    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.hidden = true;
    importInput.addEventListener('change', () => {
      const file = importInput.files?.[0];
      if (!file) return;
      void file.text().then((text) => this.loadBundle(JSON.parse(text))).catch((err) => {
        this.statusEl.textContent = `Import failed: ${err instanceof Error ? err.message : String(err)}`;
      });
      importInput.value = '';
    });
    const importBtn = button('Import bundle', () => importInput.click(), 'Import an openspec-review JSON bundle (works without native host)');
    const helpBtn = button('?', () => this.toggleShortcuts(), 'Keyboard shortcuts');
    const themeBtn = button(this.dark ? 'Light' : 'Dark', () => {
      this.dark = !this.dark;
      this.root.classList.toggle('dark', this.dark);
      themeBtn.textContent = this.dark ? 'Light' : 'Dark';
      this.renderMain();
    });

    this.statusEl = element('span', 'osr-muted', 'Connect a repository or import a review bundle.');
    this.statusEl.setAttribute('role', 'status');
    header.append(this.pathInput, connectBtn, refreshBtn, importBtn, importInput, themeBtn, helpBtn, this.statusEl);

    this.watchBanner = element('div', 'rw-watch-banner');
    this.watchBanner.hidden = true;

    this.sidebarEl = element('aside', 'rw-sidebar');
    this.mainEl = element('section', 'rw-main');
    this.inspectorEl = element('aside', 'rw-inspector');

    this.root.append(header, this.watchBanner, this.sidebarEl, this.mainEl, this.inspectorEl);
    this.renderEmpty();
  }

  private renderEmpty(): void {
    this.sidebarEl.replaceChildren(element('p', 'osr-muted', 'No changes captured yet.'));
    this.mainEl.replaceChildren(
      element('div', 'osr-banner', 'Enter a local git repository path and click Connect, or click Import bundle to review an offline openspec-review JSON bundle.'),
    );
    this.inspectorEl.replaceChildren(element('h2', '', 'Inspector'), element('p', 'osr-muted', 'Select a file or change to inspect details and attach review notes.'));
  }

  async connectLive(pathHint: string, skipPermissionRequest: boolean, initialFile?: string): Promise<void> {
    if (!pathHint) { this.statusEl.textContent = 'Enter a repository path or file URL first.'; return; }
    this.statusEl.textContent = 'Connecting to local native host…';
    try {
      this.closeSource();
      const live = await LiveReviewSource.connect(pathHint, skipPermissionRequest);
      this.source = live;
      this.openJmlConfig = await loadOpenJmlRepoConfig(live.repoRoot);
      this.unsubWatch = live.onEvent((ev) => {
        if (ev.event === 'git.changed') {
          this.showWatchBanner(
            ev.kind === 'head'
              ? 'Repository HEAD changed since capture — Refresh to re-capture.'
              : 'Working tree changed since capture — Refresh to re-capture.',
            true,
          );
        } else if (ev.event === 'git.watch-unavailable') {
          this.showWatchBanner('Automatic file watching is unavailable (watch limit reached); use Refresh manually.', false);
        }
      });
      await this.activateCapture(initialFile ?? null);
    } catch (err) {
      this.statusEl.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  async loadBundle(raw: unknown): Promise<void> {
    try {
      this.closeSource();
      this.source = BundleReviewSource.fromJson(raw);
      await this.activateCapture(null);
    } catch (err) {
      this.statusEl.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private async refreshLive(): Promise<void> {
    if (!this.source?.refresh) return;
    this.statusEl.textContent = 'Refreshing capture…';
    try {
      await this.source.refresh();
      this.watchBanner.hidden = true;
      // Confirmations belong to a capture; clear on new snapshot
      this.confirmedMatches.clear();
      await this.activateCapture(this.selectedPath);
    } catch (err) {
      this.statusEl.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private showWatchBanner(message: string, withRefresh: boolean): void {
    this.watchBanner.replaceChildren(element('span', '', message));
    if (withRefresh) this.watchBanner.append(button('Refresh', () => { void this.refreshLive(); }));
    this.watchBanner.hidden = false;
  }

  private async activateCapture(initialFile: string | null): Promise<void> {
    if (!this.source) return;
    const epoch = ++this.captureEpoch;
    this.worker.reset();
    this.diffsByPath.clear();
    this.solverResultsByPath.clear();
    this.selectedChange = null;
    this.watchBanner.hidden = true;

    const cs = this.source.changeSet;
    const shortHead = cs.repository.head ? cs.repository.head.slice(0, 7) : 'unborn';
    this.statusEl.textContent = `${cs.repository.name} (${cs.repository.branch ?? 'detached'} @ ${shortHead}) · ${cs.files.length} changed file${cs.files.length === 1 ? '' : 's'}`;

    // Restore persisted viewed marks, collapsed groups, and review notes
    const savedState = await loadReviewSessionState(this.source.storageKey);
    if (epoch !== this.captureEpoch) return;
    this.viewedMarks = savedState ? pruneStaleViewedMarks(savedState.viewed, cs.files) : [];
    this.collapsedGroups = new Set(savedState?.collapsedGroups ?? ['Generated files']);
    this.confirmedMatches = savedState && savedState.capturedAt === cs.capturedAt ? new Set(savedState.confirmedMatches) : new Set();
    this.notes = await loadReviewNotes(this.source.notesKey);
    if (epoch !== this.captureEpoch) return;

    // Load precomputed solver results from bundle if present
    if (cs.analyses?.solvers) {
      for (const r of cs.analyses.solvers) {
        const list = this.solverResultsByPath.get(r.path) ?? [];
        list.push(r);
        this.solverResultsByPath.set(r.path, list);
      }
    }

    this.selectedPath = initialFile && cs.files.some((f) => f.path === initialFile) ? initialFile : null;
    this.renderSidebar();
    this.renderMain();
    this.renderInspector();

    // Compute semantic diffs lazily across non-generated, non-binary files in the diff worker
    void this.runSemanticDiffs(epoch);
  }

  private async runSemanticDiffs(epoch: number): Promise<void> {
    if (!this.source) return;
    const cs = this.source.changeSet;
    const rawDiffs: FileDiffResult[] = [];
    const specIds = new Set<string>();

    for (const file of cs.files) {
      if (epoch !== this.captureEpoch) return;
      if (file.generated || file.binary || file.submodule) continue;
      try {
        let baseText: string | undefined;
        let targetText: string | undefined;
        if (file.status !== 'added' && file.status !== 'untracked' && !file.base?.oversize) {
          const b = await this.source.readFile('base', file.oldPath ?? file.path);
          if (!b.binary && !b.oversize) baseText = b.text;
        }
        if (file.status !== 'deleted' && !file.target?.oversize) {
          const t = await this.source.readFile('target', file.path);
          if (!t.binary && !t.oversize) targetText = t.text;
        }
        if (epoch !== this.captureEpoch) return;

        const diff = await this.worker.diff(file.path, baseText, targetText);
        if (epoch !== this.captureEpoch) return;

        this.diffsByPath.set(file.path, diff);
        rawDiffs.push(diff);
        if (file.path.toLowerCase().endsWith('.md')) {
          for (const c of diff.changes) if (CANONICAL_ID_RE.test(c.key)) specIds.add(c.key);
        }
      } catch {
        /* isolated per-file failure */
      }
    }

    // Live traceability via git.grep if live session and traces not precomputed
    let effectiveCs: ChangeSet = cs;
    if (this.source.kind === 'live' && this.source.grep && specIds.size > 0 && !cs.traces) {
      try {
        const grepRes = await this.source.grep(Array.from(specIds));
        if (epoch !== this.captureEpoch) return;
        const candidatePaths = Array.from(new Set(grepRes.hits.map((h) => h.path))).slice(0, 300);
        const refs: TraceReference[] = [];
        for (const p of candidatePaths) {
          try {
            const read = await this.source.readFile('target', p);
            if (!read.binary && !read.oversize) {
              for (const r of extractTracesFromFile(read.text, p, DEFAULT_TRACE_CONFIG)) {
                if (specIds.has(r.id)) refs.push(r);
              }
            }
          } catch { /* skip unreadable */ }
        }
        if (epoch !== this.captureEpoch) return;
        effectiveCs = { ...cs, traces: { references: refs, truncated: grepRes.truncated, config: DEFAULT_TRACE_CONFIG } };
      } catch { /* ignore grep failure */ }
    }

    const { overview, enrichedDiffs } = buildChangeOverview(effectiveCs, rawDiffs);
    if (epoch !== this.captureEpoch) return;
    this.overview = overview;
    for (const d of enrichedDiffs) this.diffsByPath.set(d.path, d);

    this.renderSidebar();
    this.renderMain();
    this.renderInspector();
  }

  private persistSession(): void {
    if (!this.source) return;
    void saveReviewSessionState(this.source.storageKey, {
      version: 1,
      selectedPath: this.selectedPath,
      collapsedGroups: Array.from(this.collapsedGroups),
      viewed: this.viewedMarks,
      confirmedMatches: Array.from(this.confirmedMatches),
      captureHead: this.source.changeSet.repository.head,
      capturedAt: this.source.changeSet.capturedAt,
    });
  }

  private renderSidebar(): void {
    if (!this.source) return;
    const cs = this.source.changeSet;
    const nonGen = cs.files.filter((f) => !f.generated);
    const viewedCount = nonGen.filter((f) => isFileViewed(this.viewedMarks, f.path, f.base?.sha256 ?? '', f.target?.sha256 ?? '')).length;

    const nodes: HTMLElement[] = [];
    const prog = element('div', 'rw-progress');
    prog.append(
      element('strong', '', `${viewedCount} / ${nonGen.length} viewed`),
      element('span', '', cs.truncated ? `+${cs.truncated.files} truncated` : ''),
    );
    nodes.push(prog);

    // Overview button
    const ovRow = element('div', `rw-file-row${this.selectedPath === null ? ' selected' : ''}`);
    ovRow.append(element('span', 'rw-status-letter', '◈'), element('span', 'rw-file-name', 'Change overview'));
    if (this.overview?.evidenceFlags.length) {
      ovRow.append(element('span', 'rw-flag-dot', `${this.overview.evidenceFlags.length} ⚑`));
    }
    ovRow.addEventListener('click', () => { this.selectFile(null); });
    nodes.push(ovRow);

    // Group files: OpenSpec structure first, then artifact kind, then Generated files last
    const groups = new Map<string, FileChange[]>();
    for (const file of cs.files) {
      const g = fileGroupName(file);
      const list = groups.get(g) ?? [];
      list.push(file);
      groups.set(g, list);
    }
    const groupOrder = Array.from(groups.keys()).sort((a, b) => {
      if (a === 'Generated files') return 1;
      if (b === 'Generated files') return -1;
      const aSpec = a.startsWith('openspec/') ? 0 : 1;
      const bSpec = b.startsWith('openspec/') ? 0 : 1;
      return aSpec - bSpec || a.localeCompare(b);
    });

    for (const gName of groupOrder) {
      const files = groups.get(gName)!;
      const details = element('details', 'rw-group') as HTMLDetailsElement;
      details.open = !this.collapsedGroups.has(gName);
      details.addEventListener('toggle', () => {
        if (details.open) this.collapsedGroups.delete(gName);
        else this.collapsedGroups.add(gName);
        this.persistSession();
      });
      details.append(element('summary', '', `${gName} (${files.length})`));

      for (const file of files) {
        const viewed = isFileViewed(this.viewedMarks, file.path, file.base?.sha256 ?? '', file.target?.sha256 ?? '');
        const diff = this.diffsByPath.get(file.path);
        const semCount = file.generated ? 0 : (diff?.changes.filter((c) => c.kind !== 'reformatted').length ?? 0);
        const flagCount = file.generated ? 0 : (diff?.changes.reduce((n, c) => n + c.evidence.length, 0) ?? 0);
        const noteCount = this.notes.filter((n) => n.anchor.path === file.path).length;

        const row = element('div', `rw-file-row${this.selectedPath === file.path ? ' selected' : ''}${viewed ? ' viewed' : ''}`);
        row.dataset.filePath = file.path;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = viewed;
        cb.title = 'Mark file as viewed';
        cb.addEventListener('click', (e) => {
          e.stopPropagation();
          this.viewedMarks = setFileViewed(this.viewedMarks, file.path, file.base?.sha256 ?? '', file.target?.sha256 ?? '', cb.checked);
          this.persistSession();
          this.renderSidebar();
        });
        const letter = statusLetter(file.status);
        const statusSpan = element('span', `rw-status-letter rw-status-${letter === '?' ? 'U' : letter}`, letter);
        const nameSpan = element('span', 'rw-file-name', file.path);
        nameSpan.title = file.oldPath ? `${file.oldPath} → ${file.path}${file.renameMatch === 'tentative' ? ' (◇ tentative)' : ''}` : file.path;
        row.append(cb, statusSpan, nameSpan);
        if (semCount > 0) row.append(element('span', 'rw-count-pill', String(semCount)));
        if (flagCount > 0) row.append(element('span', 'rw-flag-dot', `${flagCount}⚑`));
        if (noteCount > 0) row.append(element('span', 'rw-count-pill', `✎${noteCount}`));
        row.addEventListener('click', () => { this.selectFile(file.path); });
        details.append(row);
      }
      nodes.push(details);
    }

    this.sidebarEl.replaceChildren(...nodes);
  }

  private selectFile(path: string | null): void {
    this.selectedPath = path;
    this.selectedChange = null;
    if (path) {
      this.activeTab = hasSemanticDiffer(path) ? 'semantic' : 'line';
    }
    this.persistSession();
    this.renderSidebar();
    this.renderMain();
    this.renderInspector();
  }

  private destroyActiveHandles(): void {
    this.handles.semantic?.destroy();
    this.handles.lineDiff?.destroy();
    for (const r of this.handles.readers) r.destroy();
    this.handles = { readers: [] };
  }

  private renderMain(): void {
    this.destroyActiveHandles();
    if (!this.source) { this.renderEmpty(); return; }
    if (this.selectedPath === null) {
      this.renderOverview();
      return;
    }
    const file = this.source.changeSet.files.find((f) => f.path === this.selectedPath);
    if (!file) { this.renderOverview(); return; }
    void this.renderFileView(file);
  }

  private renderOverview(): void {
    if (!this.source) return;
    const cs = this.source.changeSet;
    const ov = this.overview;
    const wrap = element('div', 'rw-overview');

    if (cs.truncated) {
      wrap.append(element('div', 'osr-banner osr-warn', `Truncated: ${cs.truncated.files} additional changed files were omitted (${cs.truncated.reason}).`));
    }

    // Export actions bar
    const exportBar = element('div', 'osr-semantic-actions');
    exportBar.append(
      button('Export review bundle (.json)', () => { void this.exportBundle(); }),
      button('Export semantic-changes.json', () => {
        if (!ov) return;
        const enriched = Array.from(this.diffsByPath.values());
        const exp = buildSemanticChangesExport(cs, enriched, ov);
        downloadFile('semantic-changes.json', JSON.stringify(exp, null, 2));
      }),
      button('Copy all notes (Markdown)', () => { void this.copyAllNotes(); }),
      button('Download notes.md', () => { this.downloadNotes(); }),
    );
    wrap.append(exportBar);

    if (!ov) {
      wrap.append(element('p', 'osr-muted', 'Computing semantic overview across changed files…'));
      this.mainEl.replaceChildren(wrap);
      return;
    }

    const grid = element('div', 'rw-overview-grid');

    // Card 1: What changed in meaning
    const meaningCard = element('section', 'rw-overview-card');
    meaningCard.append(element('h3', '', `What changed in meaning (${ov.totalSemanticChanges} changes across ${ov.totalSemanticFiles} files)`));
    const mList = element('ul', 'rw-overview-list');
    const addLinkItem = (list: HTMLElement, text: string, path: string): void => {
      const li = element('li');
      const btn = button(text, () => this.selectFile(path));
      li.append(btn);
      list.append(li);
    };
    for (const item of ov.meaning.requirementsWeaker) addLinkItem(mList, `↓ Weaker requirement: ${item.change.label} (${item.path})`, item.path);
    for (const item of ov.meaning.requirementsRemoved) addLinkItem(mList, `− Removed requirement: ${item.change.label} (${item.path})`, item.path);
    for (const item of ov.meaning.requirementsStronger) addLinkItem(mList, `↑ Stronger requirement: ${item.change.label} (${item.path})`, item.path);
    for (const item of ov.meaning.breakingContracts) addLinkItem(mList, `⚠ Breaking contract: ${item.change.label} (${item.path})`, item.path);
    for (const item of ov.meaning.alloyFindings.slice(0, 12)) addLinkItem(mList, `◇ Alloy: ${item.change.label} (${item.path})`, item.path);
    for (const item of ov.meaning.stateMachineChanges.slice(0, 12)) addLinkItem(mList, `⇄ State machine: ${item.change.label} (${item.path})`, item.path);
    for (const inv of ov.meaning.inventories) addLinkItem(mList, `+ ${inv.inventory} (${inv.path})`, inv.path);
    if (!mList.childElementCount) mList.append(element('li', 'osr-muted', 'No classified semantic changes detected.'));
    meaningCard.append(mList);
    grid.append(meaningCard);

    // Card 2: What changed in evidence
    const evCard = element('section', 'rw-overview-card');
    evCard.append(element('h3', '', `Evidence impact flags (${ov.evidenceFlags.length})`));
    const eList = element('ul', 'rw-overview-list');
    for (const flag of ov.evidenceFlags) {
      addLinkItem(eList, `[${flag.flag}] ${flag.label} — ${flag.path}`, flag.path);
    }
    if (!eList.childElementCount) eList.append(element('li', 'osr-muted', 'No evidence weakening or debt flags raised.'));
    evCard.append(eList);
    grid.append(evCard);

    // Card 3: Unclassified changes (coverage invariant)
    const uncCard = element('section', 'rw-overview-card');
    uncCard.append(element('h3', '', `Unclassified changes (${ov.unclassified.length})`));
    const uList = element('ul', 'rw-overview-list');
    for (const item of ov.unclassified.slice(0, 30)) {
      addLinkItem(uList, `${item.path}: ${item.change.label}`, item.path);
    }
    if (!uList.childElementCount) uList.append(element('li', 'osr-muted', 'All changed tokens in semantic files were classified.'));
    uncCard.append(uList);
    grid.append(uncCard);

    // Card 4: Generated files (collapsed / excluded from semantic counts)
    if (ov.generatedFiles.length > 0) {
      const genCard = element('section', 'rw-overview-card');
      genCard.append(element('h3', '', `Generated files (${ov.generatedFiles.length}, excluded from semantic counts)`));
      const gList = element('ul', 'rw-overview-list');
      for (const gf of ov.generatedFiles) {
        addLinkItem(gList, `${statusLetter(gf.status)} ${gf.path} (${gf.generated?.source}: ${gf.generated?.pattern})`, gf.path);
      }
      genCard.append(gList);
      grid.append(genCard);
    }

    wrap.append(grid);
    this.mainEl.replaceChildren(wrap);
  }

  private async renderFileView(file: FileChange): Promise<void> {
    if (!this.source) return;
    const epoch = this.captureEpoch;
    const wrap = element('div', 'rw-file-view');

    // Tabs bar
    const tabs = element('div', 'rw-tabs');
    const canSemantic = hasSemanticDiffer(file.path) && !file.binary && !file.submodule;
    const canRendered = canSemantic;
    if (canSemantic) {
      const b = button('Semantic', () => { this.activeTab = 'semantic'; this.renderMain(); });
      if (this.activeTab === 'semantic') b.classList.add('active');
      tabs.append(b);
    }
    if (canRendered) {
      const b = button('Rendered side by side', () => { this.activeTab = 'rendered'; this.renderMain(); });
      if (this.activeTab === 'rendered') b.classList.add('active');
      tabs.append(b);
    }
    const lineBtn = button('Line diff', () => { this.activeTab = 'line'; this.renderMain(); });
    if (this.activeTab === 'line' || !canSemantic) lineBtn.classList.add('active');
    tabs.append(lineBtn);

    const meta = element('span', 'rw-file-meta', file.oldPath ? `${file.oldPath} → ${file.path} (${file.status})` : `${file.path} (${file.status})`);
    tabs.append(meta);
    wrap.append(tabs);

    if (file.binary) {
      wrap.append(element('div', 'osr-banner', `Binary file (${file.status}): line and semantic diffs are not shown for binary files.`));
      this.mainEl.replaceChildren(wrap);
      return;
    }
    if (file.submodule) {
      wrap.append(element('div', 'osr-banner', `Submodule entry (${file.status}): submodules are listed and never entered.`));
      this.mainEl.replaceChildren(wrap);
      return;
    }
    if (file.base?.oversize || file.target?.oversize) {
      wrap.append(element('div', 'osr-banner osr-warn', 'Oversize file (> 8 MiB): full content is omitted to keep review bounded.'));
      this.mainEl.replaceChildren(wrap);
      return;
    }
    if (file.generated) {
      wrap.append(element('div', 'osr-banner osr-warn', `Generated file (${file.generated.source}: ${file.generated.pattern}) — excluded from semantic counts.`));
    }

    const contentHost = element('div', 'rw-file-content', 'Loading file content…');
    wrap.append(contentHost);
    this.mainEl.replaceChildren(wrap);

    let baseText: string | undefined;
    let targetText: string | undefined;
    let stale = false;
    try {
      if (file.status !== 'added' && file.status !== 'untracked') {
        const b = await this.source.readFile('base', file.oldPath ?? file.path);
        baseText = b.text;
        stale = stale || b.stale;
      }
      if (file.status !== 'deleted') {
        const t = await this.source.readFile('target', file.path);
        targetText = t.text;
        stale = stale || t.stale;
      }
    } catch (err) {
      contentHost.textContent = `Could not read file: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    if (epoch !== this.captureEpoch || this.selectedPath !== file.path) return;

    if (stale) {
      wrap.insertBefore(element('div', 'osr-banner osr-warn', 'Stale file: content changed on disk since capture. Click Refresh to re-capture.'), contentHost);
    }

    contentHost.replaceChildren();
    const tab: MainTab = canSemantic ? this.activeTab : 'line';

    if (tab === 'semantic') {
      let diff = this.diffsByPath.get(file.path);
      if (!diff) {
        diff = await this.worker.diff(file.path, baseText, targetText);
        if (epoch !== this.captureEpoch) return;
        this.diffsByPath.set(file.path, diff);
      }
      const handle = renderSemanticFileView(
        diff,
        baseText,
        targetText,
        this.dark,
        this.confirmedMatches,
        this.solverResultsByPath.get(file.path) ?? [],
        {
          onSelectChange: (change) => { this.selectedChange = change; this.renderInspector(); },
          onAddNote: (change) => { this.promptAddEntityNote(change, file.path); },
          onConfirmMatch: (change) => { this.confirmedMatches.add(change.id); this.persistSession(); this.renderMain(); this.renderInspector(); },
          onJumpToLine: (side, line) => {
            this.activeTab = 'line';
            this.renderMain();
            setTimeout(() => this.handles.lineDiff?.revealLine(side, line), 40);
          },
          onOpenAlloySemanticDiff: () => {
            void browser.runtime.sendMessage({
              type: 'alloy-semantic-diff',
              launch: {
                title: file.path,
                repoRoot: this.source?.repoRoot,
                path: file.path,
                baseSource: baseText ?? '',
                targetSource: targetText ?? '',
              },
            });
          },
          onRunSolvers: () => { void this.runSolversForFile(file.path, baseText, targetText); },
        },
      );
      this.handles.semantic = handle;
      contentHost.append(handle.element);
      return;
    }

    if (tab === 'rendered') {
      const grid = element('div', 'osr-side-by-side');
      const basePane = element('div', 'osr-side-pane');
      const targetPane = element('div', 'osr-side-pane');
      basePane.append(element('h3', '', `Base (HEAD)`));
      targetPane.append(element('h3', '', `Target (working tree)`));
      const bModel = baseText !== undefined ? parseForReader(file.oldPath ?? file.path, baseText) : null;
      const tModel = targetText !== undefined ? parseForReader(file.path, targetText) : null;
      if (bModel) {
        const r = renderReader(bModel, this.settings, null, () => undefined);
        this.handles.readers.push(r);
        basePane.append(r.root);
      } else basePane.append(element('p', 'osr-muted', 'File did not exist at HEAD.'));
      if (tModel) {
        const r = renderReader(tModel, this.settings, null, () => undefined);
        this.handles.readers.push(r);
        targetPane.append(r.root);
      } else targetPane.append(element('p', 'osr-muted', 'File was deleted.'));
      grid.append(basePane, targetPane);
      contentHost.append(grid);
      return;
    }

    // Line diff tab (@codemirror/merge)
    const controls = element('div', 'osr-semantic-actions');
    const modeBtn = button(`Mode: ${this.lineMode}`, () => {
      this.lineMode = this.lineMode === 'split' ? 'unified' : 'split';
      this.renderMain();
    });
    const wsBtn = button(`Ignore whitespace: ${this.ignoreWhitespace ? 'on' : 'off'}`, () => {
      this.ignoreWhitespace = !this.ignoreWhitespace;
      this.renderMain();
    });
    const ctxBtn = button(`Collapse unchanged: ${this.collapseUnchanged ? 'on' : 'off'}`, () => {
      this.collapseUnchanged = !this.collapseUnchanged;
      this.renderMain();
    });
    const addLineNoteBtn = button('Add line note', () => {
      this.promptAddLineNote(file.path, 'target', 1, 1);
    });
    controls.append(modeBtn, wsBtn, ctxBtn, addLineNoteBtn, element('span', 'osr-muted', 'Double-click any line to attach a line note'));
    contentHost.append(controls);

    const handle = createLineDiffView({
      baseText: baseText ?? '',
      targetText: targetText ?? '',
      path: file.path,
      mode: this.lineMode,
      ignoreWhitespace: this.ignoreWhitespace,
      collapseUnchanged: this.collapseUnchanged,
      dark: this.dark,
      onLineClick: (side, line) => this.promptAddLineNote(file.path, side, line, line),
    });
    this.handles.lineDiff = handle;
    contentHost.append(handle.element);
  }

  private async runSolversForFile(path: string, baseText: string | undefined, targetText: string | undefined): Promise<void> {
    if (!this.source?.requestRaw || !baseText || !targetText) {
      this.statusEl.textContent = 'Connect to the native host with Z3 or OpenJML configured to run refinement checks.';
      return;
    }
    const caps = this.source.capabilities;
    if (!caps.includes('smt') && !caps.includes('openjml')) {
      this.statusEl.textContent = 'Neither Z3 nor OpenJML is configured in the native host.';
      return;
    }
    this.statusEl.textContent = `Running refinement obligation checks on ${path}…`;
    const bDoc = parseJavaDocument(baseText, `file:///${path}`);
    const tDoc = parseJavaDocument(targetText, `file:///${path}`);
    const obligations: Record<string, unknown>[] = [];
    const arithmetic = this.openJmlConfig?.arithmetic ?? 'bigint';

    for (const td of tDoc.declarations) {
      if (td.kind !== 'method' && td.kind !== 'constructor') continue;
      const bd = bDoc.declarations.find((d) => d.kind === td.kind && d.qualifiedName === td.qualifiedName);
      if (!bd) continue;
      const bBlocks = bDoc.blocks.filter((b) => b.kind === 'jml' && bDoc.blockOwners.get(b.from)?.qualifiedName === bd.qualifiedName);
      const tBlocks = tDoc.blocks.filter((b) => b.kind === 'jml' && tDoc.blockOwners.get(b.from)?.qualifiedName === td.qualifiedName);
      if (!bBlocks.length && !tBlocks.length) continue;
      const bc = parseJmlContract(bBlocks.map((b) => b.body));
      const tc = parseJmlContract(tBlocks.map((b) => b.body));
      const obs = buildContractSmtObligations(bc.cases, tc.cases, { arithmetic: tc.mathMode ?? arithmetic });
      const entries: [string, 'pre' | 'post', 'forward' | 'reverse', typeof obs.preForward][] = [
        ['pre:fwd', 'pre', 'forward', obs.preForward],
        ['pre:rev', 'pre', 'reverse', obs.preReverse],
        ['post:fwd', 'post', 'forward', obs.postForward],
        ['post:rev', 'post', 'reverse', obs.postReverse],
      ];
      for (const [suffix, kind, direction, tr] of entries) {
        if (tr.ok) {
          obligations.push({ id: `${path}:${td.qualifiedName}:${suffix}`, path, owner: td.qualifiedName, kind, direction, smtlib: tr.smtlib, assumptions: tr.assumptions });
        }
      }
    }

    if (!obligations.length) {
      this.statusEl.textContent = 'No translatable JML obligations found in this file.';
      return;
    }
    try {
      const res = await this.source.requestRaw('smt.check', { obligations, timeoutSec: this.openJmlConfig?.timeoutSec ?? 5 });
      const results = Array.isArray(res.results) ? (res.results as SolverObligationResult[]) : [];
      this.solverResultsByPath.set(path, results);
      this.statusEl.textContent = `Checked ${results.length} refinement obligation${results.length === 1 ? '' : 's'} with Z3.`;
      this.renderMain();
    } catch (err) {
      this.statusEl.textContent = `Solver check failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private renderInspector(): void {
    const nodes: HTMLElement[] = [element('h2', '', 'Inspector')];

    if (this.selectedChange) {
      const c = this.selectedChange;
      nodes.push(element('p', '', `${c.entity} · ${c.label}`));
      nodes.push(element('p', 'osr-muted', `Kind: ${c.kind}${c.match ? ` · Match: ${this.confirmedMatches.has(c.id) ? 'confirmed' : c.match}` : ''}`));
      if (c.verdict) {
        nodes.push(element('p', '', `Verdict: ${c.verdict.direction} (${c.verdict.basis})`));
        if (c.verdict.impact.length) nodes.push(element('p', 'osr-muted', `Impact: ${c.verdict.impact.join(', ')}`));
        if (c.verdict.scope) nodes.push(element('p', 'osr-muted', `Scope: ${c.verdict.scope}`));
        if (c.verdict.assumptions.length) nodes.push(element('p', 'osr-muted', `Assumptions: ${c.verdict.assumptions.join('; ')}`));
      }
      if (c.evidence.length) nodes.push(element('p', '', `Evidence flags: ${c.evidence.join(', ')}`));
      const act = element('div', 'osr-change-actions');
      if (this.selectedPath) act.append(button('Add note to entity', () => this.promptAddEntityNote(c, this.selectedPath!)));
      nodes.push(act);
    } else {
      nodes.push(element('p', 'osr-muted', 'Click any change card to inspect its verdict basis, assumptions, and source anchors.'));
    }

    // Review Notes panel (Phase 11)
    nodes.push(element('h3', '', `Review notes (${this.notes.length})`));
    const filterRow = element('div', 'osr-change-actions');
    for (const f of ['all', 'current', 'outdated', 'orphaned'] as const) {
      const b = button(f, () => { this.noteFilter = f; this.renderInspector(); });
      if (this.noteFilter === f) b.classList.add('active');
      filterRow.append(b);
    }
    nodes.push(filterRow);

    const exportRow = element('div', 'osr-change-actions');
    exportRow.append(
      button('Copy all', () => { void this.copyAllNotes(); }),
      button('Download notes.md', () => { this.downloadNotes(); }),
      button('Clear', () => {
        if (!this.source) return;
        this.notes = [];
        void clearReviewNotes(this.source.notesKey);
        this.renderSidebar();
        this.renderInspector();
      }),
    );
    const excLabel = element('label', 'osr-muted');
    const excBox = document.createElement('input');
    excBox.type = 'checkbox';
    excBox.checked = this.includeExcerpts;
    excBox.addEventListener('change', () => { this.includeExcerpts = excBox.checked; });
    excLabel.append(excBox, document.createTextNode(' Include excerpts'));
    exportRow.append(excLabel);
    nodes.push(exportRow);

    const changesMap = this.changesByPathMap();
    const getText = (side: Side, p: string): string | undefined => this.source?.getCachedText(side, p);

    for (const note of this.notes) {
      const ev = evaluateNoteStatus(note, changesMap, getText);
      if (this.noteFilter !== 'all' && ev.status !== this.noteFilter) continue;
      const card = element('div', `rw-note-card status-${ev.status}`);
      const loc = formatNoteLocation(ev.currentPath ?? note.anchor.path, note.anchor.side, ev.currentLines ?? (note.anchor.kind === 'lines' ? note.anchor.lines : note.anchor.lines));
      card.append(
        element('strong', '', loc),
        element('div', 'osr-muted', `Status: ${ev.status}${ev.status === 'outdated' ? ' — changed since this note was written' : ''}`),
        element('p', '', note.body),
      );
      const btns = element('div', 'osr-change-actions');
      btns.append(
        button('Copy note', () => {
          if (!this.source) return;
          const md = exportNotesMarkdown([note], this.source.changeSet, changesMap, getText, { includeExcerpts: this.includeExcerpts });
          void navigator.clipboard.writeText(md).catch(() => undefined);
        }),
        button('Delete', () => {
          this.notes = this.notes.filter((n) => n.id !== note.id);
          if (this.source) void saveReviewNotes(this.source.notesKey, this.notes);
          this.renderSidebar();
          this.renderInspector();
        }),
      );
      card.append(btns);
      nodes.push(card);
    }

    // OpenJML / Z3 verification settings (live repo)
    if (this.source?.kind === 'live' && this.source.repoRoot && this.openJmlConfig) {
      const cfg = this.openJmlConfig;
      const details = element('details');
      details.append(element('summary', '', 'Verification settings (OpenJML / Z3)'));
      const form = element('div', 'rw-note-form');
      const spIn = document.createElement('input'); spIn.value = cfg.sourcePath; spIn.placeholder = 'Source path (e.g. src)';
      const cpIn = document.createElement('input'); cpIn.value = cfg.classPath; cpIn.placeholder = 'Class path (relative)';
      const specIn = document.createElement('input'); specIn.value = cfg.specPath; specIn.placeholder = 'Spec path (relative)';
      const mathSel = document.createElement('select');
      for (const m of ['java', 'safe', 'bigint'] as const) {
        const opt = document.createElement('option'); opt.value = m; opt.textContent = `Arithmetic: ${m}`;
        if (m === cfg.arithmetic) opt.selected = true;
        mathSel.append(opt);
      }
      const saveBtn = button('Save settings', () => {
        const next: OpenJmlRepoConfig = {
          sourcePath: spIn.value.trim(),
          classPath: cpIn.value.trim(),
          specPath: specIn.value.trim(),
          arithmetic: mathSel.value as OpenJmlRepoConfig['arithmetic'],
          nullness: cfg.nullness,
          timeoutSec: cfg.timeoutSec,
        };
        this.openJmlConfig = next;
        void saveOpenJmlRepoConfig(this.source!.repoRoot!, next);
        this.statusEl.textContent = 'Saved verification settings for this repository.';
      });
      form.append(spIn, cpIn, specIn, mathSel, saveBtn);
      details.append(form);
      nodes.push(details);
    }

    this.inspectorEl.replaceChildren(...nodes);
  }

  private promptAddEntityNote(change: SemanticChange, path: string): void {
    if (!this.source) return;
    const body = window.prompt(`Review note for ${change.label}:`);
    if (!body?.trim()) return;
    const side: Side = change.anchors.some((a) => a.side === 'target') ? 'target' : 'base';
    const text = this.source.getCachedText(side, path);
    const note = createEntityNote(body.trim(), change, side, path, text, {
      head: this.source.changeSet.repository.head,
      capturedAt: this.source.changeSet.capturedAt,
    });
    this.notes = [note, ...this.notes];
    void saveReviewNotes(this.source.notesKey, this.notes);
    this.renderSidebar();
    this.renderInspector();
  }

  private promptAddLineNote(path: string, side: Side, startLine: number, endLine: number): void {
    if (!this.source) return;
    const rangeStr = window.prompt(`Line range for ${path} (${side}):`, `${startLine}-${endLine}`);
    if (!rangeStr) return;
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(rangeStr.trim());
    if (!m) return;
    const start = Number(m[1]);
    const end = Math.max(start, Number(m[2] ?? m[1]));
    const body = window.prompt(`Review note for ${path}:L${start}-L${end}:`);
    if (!body?.trim()) return;
    const text = this.source.getCachedText(side, path) ?? '';
    const note = createLineNote(body.trim(), side, path, { start, end }, text, {
      head: this.source.changeSet.repository.head,
      capturedAt: this.source.changeSet.capturedAt,
    });
    this.notes = [note, ...this.notes];
    void saveReviewNotes(this.source.notesKey, this.notes);
    this.renderSidebar();
    this.renderInspector();
  }

  private changesByPathMap(): Map<string, readonly SemanticChange[]> {
    const map = new Map<string, readonly SemanticChange[]>();
    for (const [p, d] of this.diffsByPath) map.set(p, d.changes);
    return map;
  }

  private async copyAllNotes(): Promise<void> {
    if (!this.source) return;
    const md = exportNotesMarkdown(
      this.notes,
      this.source.changeSet,
      this.changesByPathMap(),
      (side, p) => this.source?.getCachedText(side, p),
      { includeExcerpts: this.includeExcerpts },
    );
    try {
      await navigator.clipboard.writeText(md);
      this.statusEl.textContent = `Copied ${this.notes.length} review note${this.notes.length === 1 ? '' : 's'} as Markdown.`;
    } catch {
      this.statusEl.textContent = 'Clipboard unavailable; use Download notes.md.';
    }
  }

  private downloadNotes(): void {
    if (!this.source) return;
    const md = exportNotesMarkdown(
      this.notes,
      this.source.changeSet,
      this.changesByPathMap(),
      (side, p) => this.source?.getCachedText(side, p),
      { includeExcerpts: this.includeExcerpts },
    );
    downloadFile('notes.md', md, 'text/markdown');
  }

  private async exportBundle(): Promise<void> {
    if (!this.source) return;
    const cs = this.source.changeSet;
    const files: FileChange[] = [];
    for (const f of cs.files) {
      let base = f.base;
      let target = f.target;
      if (!f.binary && !f.submodule) {
        if (base && base.text === undefined && !base.oversize) {
          try { const r = await this.source.readFile('base', f.oldPath ?? f.path); base = { ...base, text: r.text }; } catch { /* omit */ }
        }
        if (target && target.text === undefined && !target.oversize) {
          try { const r = await this.source.readFile('target', f.path); target = { ...target, text: r.text }; } catch { /* omit */ }
        }
      }
      files.push({ ...f, ...(base ? { base } : {}), ...(target ? { target } : {}) });
    }
    const bundle: ChangeSet = { ...cs, files };
    downloadFile(`${cs.repository.name || 'openspec'}-review.json`, JSON.stringify(bundle, null, 2));
  }

  private installKeyboard(): void {
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === '?') { e.preventDefault(); this.toggleShortcuts(); return; }
      if (e.key === 'Escape' && this.shortcutsModal) { this.toggleShortcuts(); return; }
      if (!this.source) return;
      const paths = this.source.changeSet.files.map((f) => f.path);
      if (!paths.length) return;

      if (e.key === 'j') {
        e.preventDefault();
        const idx = this.selectedPath ? paths.indexOf(this.selectedPath) : -1;
        this.selectFile(paths[(idx + 1) % paths.length]);
      } else if (e.key === 'k') {
        e.preventDefault();
        const idx = this.selectedPath ? paths.indexOf(this.selectedPath) : 0;
        this.selectFile(paths[(idx - 1 + paths.length) % paths.length]);
      } else if (e.key === 'v' && this.selectedPath) {
        e.preventDefault();
        const f = this.source.changeSet.files.find((x) => x.path === this.selectedPath);
        if (f) {
          const cur = isFileViewed(this.viewedMarks, f.path, f.base?.sha256 ?? '', f.target?.sha256 ?? '');
          this.viewedMarks = setFileViewed(this.viewedMarks, f.path, f.base?.sha256 ?? '', f.target?.sha256 ?? '', !cur);
          this.persistSession();
          this.renderSidebar();
        }
      } else if ((e.key === 'n' || e.key === 'p') && this.selectedPath) {
        const diff = this.diffsByPath.get(this.selectedPath);
        if (!diff?.changes.length) return;
        e.preventDefault();
        const curIdx = this.selectedChange ? diff.changes.findIndex((c) => c.id === this.selectedChange!.id) : -1;
        const nextIdx = e.key === 'n' ? (curIdx + 1) % diff.changes.length : (curIdx - 1 + diff.changes.length) % diff.changes.length;
        this.selectedChange = diff.changes[nextIdx];
        this.renderInspector();
        const card = this.mainEl.querySelector(`[data-change-id="${CSS.escape(this.selectedChange.id)}"]`);
        card?.scrollIntoView({ block: 'center' });
      } else if (e.key === 'c' && this.selectedPath) {
        e.preventDefault();
        if (this.selectedChange) this.promptAddEntityNote(this.selectedChange, this.selectedPath);
        else this.promptAddLineNote(this.selectedPath, 'target', 1, 1);
      }
    });
  }

  private toggleShortcuts(): void {
    if (this.shortcutsModal) {
      this.shortcutsModal.remove();
      this.shortcutsModal = null;
      return;
    }
    const overlay = element('div', 'rw-shortcuts-modal');
    const dlg = element('div', 'rw-shortcuts-dialog');
    dlg.append(
      element('h2', '', 'Keyboard shortcuts'),
      element('p', '', 'j / k — Next / previous file'),
      element('p', '', 'n / p — Next / previous semantic change'),
      element('p', '', 'v — Toggle current file viewed'),
      element('p', '', 'c — Add review note'),
      element('p', '', '? — Show / hide this help'),
      button('Close', () => this.toggleShortcuts()),
    );
    overlay.addEventListener('click', (e) => { if (e.target === overlay) this.toggleShortcuts(); });
    overlay.append(dlg);
    document.body.append(overlay);
    this.shortcutsModal = overlay;
  }

  private closeSource(): void {
    this.unsubWatch?.();
    this.unsubWatch = null;
    this.source?.close();
    this.source = null;
  }

  destroy(): void {
    this.destroyActiveHandles();
    this.worker.reset();
    this.closeSource();
  }
}

const mount = document.querySelector<HTMLElement>('#review-workspace');
if (mount) {
  const ws = new ReviewWorkspace(mount);
  void ws.init();
}
