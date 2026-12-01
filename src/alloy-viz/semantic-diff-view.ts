import { button, element } from '../dom';
import type { AlloyCommandOutcomeDiff, AlloySemanticVerdict } from '../diff/types';
import { NativeProvider } from './provider';

export interface SemanticDiffBundleData {
  readonly path: string;
  readonly baseSource: string;
  readonly targetSource: string;
  readonly vocabulary: 'closed' | 'projection';
  readonly scope: number;
  readonly steps: number;
  readonly outcomes: readonly AlloyCommandOutcomeDiff[];
  readonly verdicts: readonly AlloySemanticVerdict[];
  readonly witnessXml?: string;
  readonly vocabularyOrigin?: Readonly<Record<string, string>>;
}

export interface SemanticDiffCallbacks {
  readonly onWitnessXml: (xml: string, label: string) => void;
  readonly onStatus: (msg: string) => void;
}

/** Explorer 'Semantic diff' view supporting Tiers A, B, and C, violated-constraint explanations, and witness loading. */
export class SemanticDiffView {
  readonly root = element('section', 'semantic-diff-view');
  private provider: NativeProvider | null = null;
  private path = 'model.als';
  private repoRoot = '';
  private baseSource = '';
  private targetSource = '';
  private vocabulary: 'closed' | 'projection' = 'closed';
  private scope = 4;
  private steps = 10;
  private tier: 'auto' | 'B' | 'C' = 'auto';
  private outcomes: AlloyCommandOutcomeDiff[] = [];
  private verdicts: AlloySemanticVerdict[] = [];
  private violated: { label: string; side: string; filename?: string; line?: number; states?: number[] }[] = [];
  private vocabularyOrigin: Record<string, string> = {};
  private lastWitnessXml = '';
  private sharedVocab: boolean | null = null;
  private loaded = false;

  constructor(private readonly callbacks: SemanticDiffCallbacks) {}

  setSources(opts: { path: string; repoRoot?: string; baseSource: string; targetSource: string }): void {
    this.path = opts.path;
    this.repoRoot = opts.repoRoot ?? '';
    this.baseSource = opts.baseSource;
    this.targetSource = opts.targetSource;
    this.loaded = false;
    this.outcomes = [];
    this.verdicts = [];
    this.violated = [];
    this.render();
  }

  restoreBundle(data: SemanticDiffBundleData): void {
    this.path = data.path;
    this.baseSource = data.baseSource;
    this.targetSource = data.targetSource;
    this.vocabulary = data.vocabulary;
    this.scope = data.scope;
    this.steps = data.steps;
    this.outcomes = [...data.outcomes];
    this.verdicts = [...data.verdicts];
    this.lastWitnessXml = data.witnessXml ?? '';
    this.vocabularyOrigin = { ...(data.vocabularyOrigin ?? {}) };
    this.render();
  }

  toBundleData(): SemanticDiffBundleData | undefined {
    if (!this.baseSource && !this.targetSource && !this.verdicts.length && !this.outcomes.length) return undefined;
    return {
      path: this.path,
      baseSource: this.baseSource,
      targetSource: this.targetSource,
      vocabulary: this.vocabulary,
      scope: this.scope,
      steps: this.steps,
      outcomes: this.outcomes,
      verdicts: this.verdicts,
      ...(this.lastWitnessXml ? { witnessXml: this.lastWitnessXml } : {}),
      ...(Object.keys(this.vocabularyOrigin).length ? { vocabularyOrigin: this.vocabularyOrigin } : {}),
    };
  }

  private async ensureLoaded(): Promise<NativeProvider> {
    if (!this.provider) {
      this.provider = new NativeProvider();
      await this.provider.connect(false);
    }
    if (!this.loaded) {
      const payload: Record<string, unknown> = this.baseSource || this.targetSource
        ? { filename: this.path.split('/').pop() || 'model.als', baseSource: this.baseSource, targetSource: this.targetSource }
        : { repoRoot: this.repoRoot, path: this.path };
      const res = await this.provider.requestRaw('diff.load', payload);
      this.sharedVocab = Boolean(res.sharedVocabulary);
      this.loaded = true;
    }
    return this.provider;
  }

  private async runTierA(): Promise<void> {
    try {
      this.callbacks.onStatus('Running Tier A command-outcome diff…');
      const p = await this.ensureLoaded();
      const res = await p.requestRaw('diff.outcomes', {});
      this.outcomes = Array.isArray(res.outcomes) ? (res.outcomes as AlloyCommandOutcomeDiff[]) : [];
      this.callbacks.onStatus(`Tier A completed: ${this.outcomes.length} command pair${this.outcomes.length === 1 ? '' : 's'}.`);
      this.render();
    } catch (err) {
      this.callbacks.onStatus(`Tier A failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async runSemanticModel(): Promise<void> {
    try {
      this.callbacks.onStatus(`Running Alloy 6 semantic diff (${this.tier}, ${this.vocabulary}, scope ${this.scope})…`);
      const p = await this.ensureLoaded();
      const res = await p.requestRaw('diff.run', {
        tier: this.tier,
        mode: 'both',
        level: 'model',
        vocabulary: this.vocabulary,
        scope: this.scope,
        steps: this.steps,
      });
      const verdict: AlloySemanticVerdict = {
        level: 'model',
        tier: res.tier === 'B' ? 'B' : 'C',
        vocabulary: this.vocabulary,
        baseOnly: (res.baseOnly as AlloySemanticVerdict['baseOnly']) ?? 'unknown',
        targetOnly: (res.targetOnly as AlloySemanticVerdict['targetOnly']) ?? 'unknown',
        direction: (res.direction as AlloySemanticVerdict['direction']) ?? 'unknown',
        scope: String(res.scope ?? `for ${this.scope}`),
        bitwidth: typeof res.bitwidth === 'number' ? res.bitwidth : undefined,
        steps: typeof res.steps === 'string' ? res.steps : undefined,
        solver: typeof res.solver === 'string' ? res.solver : undefined,
        witnessXml: typeof res.witnessXml === 'string' ? res.witnessXml : undefined,
      };
      this.verdicts = [verdict, ...this.verdicts.filter((v) => v.level !== 'model')];
      this.violated = Array.isArray(res.violated) ? (res.violated as typeof this.violated) : [];
      if (res.vocabularyOrigin && typeof res.vocabularyOrigin === 'object') {
        this.vocabularyOrigin = res.vocabularyOrigin as Record<string, string>;
      }
      if (verdict.witnessXml) {
        this.lastWitnessXml = verdict.witnessXml;
        this.callbacks.onWitnessXml(verdict.witnessXml, `Semantic diff witness (${verdict.scope})`);
      }
      const msg = verdict.baseOnly === 'unsat' && verdict.targetOnly === 'unsat'
        ? `No distinguishing instance in scope (${verdict.scope}).`
        : `Verdict: ${verdict.direction} (${verdict.scope}, Tier ${verdict.tier}).`;
      this.callbacks.onStatus(msg);
      this.render();
    } catch (err) {
      this.callbacks.onStatus(`Semantic diff failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async nextWitness(): Promise<void> {
    if (!this.provider) return;
    try {
      const res = await this.provider.requestRaw('diff.next', {});
      if (res.outcome === 'exhausted') {
        this.callbacks.onStatus('No more distinguishing witnesses within this scope.');
        return;
      }
      if (typeof res.witnessXml === 'string') {
        this.lastWitnessXml = res.witnessXml;
        this.violated = Array.isArray(res.violated) ? (res.violated as typeof this.violated) : [];
        this.callbacks.onWitnessXml(res.witnessXml, 'Next semantic diff witness');
        this.render();
      }
    } catch (err) {
      this.callbacks.onStatus(`Next witness failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  render(): void {
    const nodes: HTMLElement[] = [element('h2', '', `Semantic diff · ${this.path}`)];

    // Controls
    const controls = element('div', 'actions');
    const tierSel = element('select') as HTMLSelectElement;
    for (const [val, lbl] of [['auto', 'Tier: Auto (B if shared, else C)'], ['B', 'Tier B (shared vocab)'], ['C', 'Tier C (vocab merge)']]) {
      const opt = element('option', '', lbl) as HTMLOptionElement;
      opt.value = val;
      if (val === this.tier) opt.selected = true;
      tierSel.append(opt);
    }
    tierSel.addEventListener('change', () => { this.tier = tierSel.value as 'auto' | 'B' | 'C'; });

    const vocabSel = element('select') as HTMLSelectElement;
    for (const [val, lbl] of [['closed', 'Closed world (default)'], ['projection', 'Projection (shared only)']]) {
      const opt = element('option', '', lbl) as HTMLOptionElement;
      opt.value = val;
      if (val === this.vocabulary) opt.selected = true;
      vocabSel.append(opt);
    }
    vocabSel.addEventListener('change', () => { this.vocabulary = vocabSel.value as 'closed' | 'projection'; });

    const scopeIn = element('input') as HTMLInputElement;
    scopeIn.type = 'number'; scopeIn.min = '1'; scopeIn.max = '20'; scopeIn.value = String(this.scope);
    scopeIn.title = 'Overall scope bound';
    scopeIn.style.width = '70px';
    scopeIn.addEventListener('change', () => { this.scope = Math.max(1, Math.min(20, Number(scopeIn.value) || 4)); });

    controls.append(
      tierSel,
      vocabSel,
      scopeIn,
      button('Run Tier A (command outcomes)', () => { void this.runTierA(); }),
      button('Run Semantic Diff (Tier B/C)', () => { void this.runSemanticModel(); }),
      button('Another witness', () => { void this.nextWitness(); }),
    );
    nodes.push(controls);

    if (this.sharedVocab !== null) {
      nodes.push(element('p', 'muted', this.sharedVocab ? 'Base and target share identical signature/field vocabulary (Tier B eligible).' : 'Signature/field vocabulary changed across versions (Tier C merge required).'));
    }

    // Editable base/target source pair for ad-hoc exploration
    const srcDetails = element('details') as HTMLDetailsElement;
    srcDetails.open = !this.verdicts.length && !this.outcomes.length;
    srcDetails.append(element('summary', '', 'Base & Target Alloy sources'));
    const pair = element('div', 'comparison');
    const bArea = element('textarea') as HTMLTextAreaElement; bArea.value = this.baseSource; bArea.rows = 10; bArea.placeholder = 'Base (HEAD) Alloy source…';
    bArea.addEventListener('input', () => { this.baseSource = bArea.value; this.loaded = false; });
    const tArea = element('textarea') as HTMLTextAreaElement; tArea.value = this.targetSource; tArea.rows = 10; tArea.placeholder = 'Target (working tree) Alloy source…';
    tArea.addEventListener('input', () => { this.targetSource = tArea.value; this.loaded = false; });
    const bBox = element('section'); bBox.append(element('h3', '', 'Base (HEAD)'), bArea);
    const tBox = element('section'); tBox.append(element('h3', '', 'Target (working tree)'), tArea);
    pair.append(bBox, tBox);
    srcDetails.append(pair);
    nodes.push(srcDetails);

    // Verdict matrix
    if (this.verdicts.length > 0) {
      nodes.push(element('h3', '', 'Semantic verdict matrix'));
      const table = element('table');
      const thead = element('thead');
      const hr = element('tr');
      for (const h of ['Level', 'Tier', 'Base-only', 'Target-only', 'Verdict', 'Scope & bounds', 'Witness']) hr.append(element('th', '', h));
      thead.append(hr);
      table.append(thead);
      const tbody = element('tbody');
      for (const v of this.verdicts) {
        const tr = element('tr');
        const label = v.baseOnly === 'unsat' && v.targetOnly === 'unsat'
          ? `no distinguishing instance (${v.scope})`
          : v.direction === 'stronger' ? 'specialization (target stronger)'
          : v.direction === 'weaker' ? 'generalization (target weaker)'
          : v.direction;
        const wCell = element('td');
        if (v.witnessXml) wCell.append(button('View witness in Graph/Timeline', () => this.callbacks.onWitnessXml(v.witnessXml!, `Witness (${v.scope})`)));
        else wCell.textContent = '—';
        tr.append(
          element('td', '', v.target ? `${v.level}: ${v.target}` : v.level),
          element('td', '', `Tier ${v.tier} (${v.vocabulary})`),
          element('td', '', v.baseOnly),
          element('td', '', v.targetOnly),
          element('td', '', label),
          element('td', '', `${v.scope}${v.steps ? ` · ${v.steps}` : ''}`),
          wCell,
        );
        tbody.append(tr);
      }
      table.append(tbody);
      nodes.push(table);
    }

    // Tier A command outcome diffs
    if (this.outcomes.length > 0) {
      nodes.push(element('h3', '', 'Tier A: Command outcomes'));
      const table = element('table');
      const thead = element('thead');
      const hr = element('tr');
      for (const h of ['Command', 'Kind', 'Base', 'Target', 'Scopes', 'Classification', 'Witness']) hr.append(element('th', '', h));
      thead.append(hr);
      table.append(thead);
      const tbody = element('tbody');
      for (const o of this.outcomes) {
        const tr = element('tr');
        const wCell = element('td');
        if (o.witnessXml) wCell.append(button('Open witness', () => this.callbacks.onWitnessXml(o.witnessXml!, o.label)));
        else wCell.textContent = '—';
        tr.append(
          element('td', '', o.label),
          element('td', '', o.check ? 'check' : 'run'),
          element('td', '', o.baseOutcome ?? '—'),
          element('td', '', o.targetOutcome ?? '—'),
          element('td', '', `${o.baseScope ?? '—'} → ${o.targetScope ?? '—'}`),
          element('td', '', o.classification),
          wCell,
        );
        tbody.append(tr);
      }
      table.append(tbody);
      nodes.push(table);
    }

    // Vocabulary origin annotations (Tier C)
    const originEntries = Object.entries(this.vocabularyOrigin).filter(([, v]) => v !== 'shared');
    if (originEntries.length > 0) {
      const box = element('section');
      box.append(element('h3', '', 'Vocabulary origin (non-shared elements)'));
      for (const [name, origin] of originEntries) {
        box.append(element('span', 'osr-badge', `${origin === 'target-only' ? '+' : '−'} ${name} (${origin}) `));
      }
      nodes.push(box);
    }

    // Violated-constraint panel
    if (this.violated.length > 0) {
      const box = element('section');
      box.append(element('h3', '', `Violated constraints in witness (${this.violated.length})`));
      for (const v of this.violated) {
        const statesStr = v.states?.length ? ` · failing states: [${v.states.join(', ')}]` : '';
        box.append(element('p', '', `[${v.side}] ${v.label}${v.line ? ` (L${v.line})` : ''}${statesStr}`));
      }
      nodes.push(box);
    }

    this.root.replaceChildren(...nodes);
  }

  close(): void {
    this.provider?.close();
    this.provider = null;
  }
}
