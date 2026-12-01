import type { JavaDocument } from '../java-document';
import { parseJmlContract } from '../jml';
import type {
  Anchor,
  Direction,
  Facet,
  Impact,
  SemanticChange,
  StateMachineDiffSummary,
  Verdict,
} from './types';

export interface StateMachineTransition {
  readonly from: string;
  readonly event: string;
  readonly to: string;
  readonly guard?: string;
  readonly anchor?: Anchor;
}

/** Shared StateMachine model (Phase 7 & LFM Proposal 3). */
export interface StateMachine {
  readonly id: string;
  readonly origin: 'mermaid' | 'java';
  readonly pattern?: string;
  readonly states: readonly string[];
  readonly initial: readonly string[];
  readonly final: readonly string[];
  readonly transitions: readonly StateMachineTransition[];
  readonly notRecognized?: string;
}

export interface FiniteRefinementResult {
  readonly baseSubsetTarget: boolean | 'unknown';
  readonly targetSubsetBase: boolean | 'unknown';
  readonly direction: Direction;
  readonly impact: readonly Impact[];
  readonly witness?: readonly string[];
  readonly witnessSide?: 'base' | 'target';
  readonly subsetStatesExplored: number;
  readonly budgetExceeded: boolean;
}

const MAX_SUBSET_STATES = 10_000;

/** Extract a StateMachine from a Mermaid `stateDiagram` or `stateDiagram-v2` fence (flattening composite states). */
export function extractMermaidStateMachine(source: string, id: string, path: string, baseLine = 1): StateMachine | null {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const firstNonEmpty = lines.find((l) => l.trim() && !l.trim().startsWith('%%'));
  if (!firstNonEmpty || !/^\s*stateDiagram(?:-v2)?\b/i.test(firstNonEmpty)) return null;

  const states = new Set<string>();
  const initial = new Set<string>();
  const finalStates = new Set<string>();
  const transitions: StateMachineTransition[] = [];
  const scopeStack: string[] = [];

  const qualify = (name: string): string => {
    const clean = name.trim();
    if (clean === '[*]') return '[*]';
    return scopeStack.length ? `${scopeStack.join('.')}.${clean}` : clean;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('%%') || /^stateDiagram/i.test(raw) || /^direction\b/i.test(raw) || /^note\b/i.test(raw) || /^classDef\b/i.test(raw) || /^class\b/i.test(raw)) {
      continue;
    }
    if (raw === '}') {
      scopeStack.pop();
      continue;
    }
    const compOpen = /^state\s+(?:"([^"]+)"\s+as\s+)?([A-Za-z0-9_.-]+)\s*\{$/.exec(raw);
    if (compOpen) {
      scopeStack.push(compOpen[2]);
      continue;
    }
    const trans = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(raw);
    if (trans) {
      const fromRaw = trans[1];
      const toRaw = trans[2];
      const label = (trans[3] ?? '').trim();
      const from = qualify(fromRaw);
      const to = qualify(toRaw);
      const guardMatch = /\[([^\]]+)\]/.exec(label);
      const guard = guardMatch ? guardMatch[1].trim() : undefined;
      const event = label.replace(/\[[^\]]+\]/g, '').trim() || 'step';
      const anchor: Anchor = { side: 'target', path, from: 0, to: 0, line: baseLine + i };

      if (from === '[*]' && to !== '[*]') {
        initial.add(to);
        states.add(to);
      } else if (to === '[*]' && from !== '[*]') {
        finalStates.add(from);
        states.add(from);
      } else if (from !== '[*]' && to !== '[*]') {
        states.add(from);
        states.add(to);
        transitions.push({ from, event, to, ...(guard ? { guard } : {}), anchor });
      }
      continue;
    }
    const stateDecl = /^state\s+(?:"[^"]+"\s+as\s+)?([A-Za-z0-9_.-]+)\s*$/.exec(raw);
    if (stateDecl) {
      states.add(qualify(stateDecl[1]));
    }
  }

  return {
    id,
    origin: 'mermaid',
    pattern: 'mermaid-stateDiagram',
    states: Array.from(states).sort(),
    initial: Array.from(initial).sort(),
    final: Array.from(finalStates).sort(),
    transitions,
  };
}

/**
 * Extract StateMachines from Java source following `.opencode/steering/java_state_machines.md` patterns:
 * 1. Enum with constant-specific `next()` methods (`throw` marks terminal state)
 * 2. Enum `switch` transition function
 * 3. Sealed interface + records where methods on a state type return another state type
 * 4. Typestate signatures (`Order<Paid> pay(Order<Draft>)`) & singleton typestate
 * 5. Enum-field machines guarded by JML (`requires state == State.DRAFT` / `ensures state == State.PAID`)
 * 6. Packed-primitive bit-shift state machines -> explicitly reported as `notRecognized`
 */
export function extractJavaStateMachines(doc: JavaDocument, path: string): StateMachine[] {
  const source = doc.codeSource;
  const machines: StateMachine[] = [];

  // Detect packed-primitive state machines (bit-packing shifts/masks on int/long state field)
  if (/\b(?:private|protected|public)?\s*(?:final\s+)?(?:int|long)\s+\w*state\w*\b/i.test(source) && /<<|>>>|&\s*0x[0-9a-f]+/i.test(source)) {
    machines.push({
      id: `${doc.title}:packed-primitive`,
      origin: 'java',
      pattern: 'packed-primitive',
      states: [],
      initial: [],
      final: [],
      transitions: [],
      notRecognized: 'Packed-primitive bit-field state machine is not recognized for structural extraction',
    });
  }

  // Pattern 1: Enum with constant-specific transition methods (e.g. `DRAFT { OrderState next() { return PAID; } }`)
  for (const decl of doc.declarations) {
    if (decl.kind !== 'enum') continue;
    const enumSrc = source.slice(decl.rangeFrom, decl.rangeTo);
    const bodyStart = enumSrc.indexOf('{');
    if (bodyStart < 0) continue;
    const constants = doc.declarations.filter(
      (d) => d.kind === 'constant' && d.rangeFrom > decl.rangeFrom && d.rangeTo < decl.rangeTo,
    );
    const constNames = new Set(constants.map((c) => c.name));
    if (constNames.size < 2) continue;

    const transitions: StateMachineTransition[] = [];
    const finalStates = new Set<string>();
    for (const c of constants) {
      const cSrc = source.slice(c.rangeFrom, c.rangeTo);
      if (!cSrc.includes('{')) continue;
      // Find methods inside constant body
      const methodRe = /(\w+)\s*\([^)]*\)\s*\{([^}]*)\}/g;
      for (const mm of cSrc.matchAll(methodRe)) {
        const event = mm[1];
        const body = mm[2];
        if (/\bthrow\b/.test(body)) {
          finalStates.add(c.name);
        }
        for (const ret of body.matchAll(/\breturn\s+(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\s*;/g)) {
          if (constNames.has(ret[1])) {
            transitions.push({ from: c.name, event, to: ret[1], anchor: { side: 'target', path, from: c.rangeFrom, to: c.rangeTo, line: c.line } });
          }
        }
      }
    }
    if (transitions.length > 0) {
      machines.push({
        id: decl.qualifiedName,
        origin: 'java',
        pattern: 'enum-constant-methods',
        states: Array.from(constNames).sort(),
        initial: [constants[0].name],
        final: Array.from(finalStates).sort(),
        transitions,
      });
      continue;
    }

    // Pattern 2: Enum switch transition function anywhere in the file
    const switchTransitions: StateMachineTransition[] = [];
    const switchFinals = new Set<string>();
    const switchRe = /\bswitch\s*\([^)]*\)\s*\{([\s\S]*?)\}/g;
    for (const sw of source.matchAll(switchRe)) {
      const body = sw[1];
      const caseRe = /\bcase\s+(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\s*(?:->|:)([^;]*;|\{[^}]*\})/g;
      for (const cm of body.matchAll(caseRe)) {
        const from = cm[1];
        if (!constNames.has(from)) continue;
        const rhs = cm[2];
        if (/\bthrow\b/.test(rhs)) switchFinals.add(from);
        for (const targetMatch of rhs.matchAll(/\b(?:return\s+|yield\s+)?(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\b/g)) {
          const to = targetMatch[1];
          if (constNames.has(to) && to !== from || (constNames.has(to) && /\breturn\b|->/.test(rhs))) {
            switchTransitions.push({ from, event: 'transition', to, anchor: { side: 'target', path, from: decl.rangeFrom, to: decl.rangeTo, line: decl.line } });
            break;
          }
        }
      }
    }
    if (switchTransitions.length > 0) {
      machines.push({
        id: decl.qualifiedName,
        origin: 'java',
        pattern: 'enum-switch',
        states: Array.from(constNames).sort(),
        initial: [constants[0].name],
        final: Array.from(switchFinals).sort(),
        transitions: switchTransitions,
      });
    }
  }

  // Pattern 3: Sealed interface with records / permitted state types
  const sealedRe = /\bsealed\s+interface\s+([A-Za-z_$][\w$]*)[^{]*?(?:\bpermits\s+([^{]+))?\{/g;
  for (const sm of source.matchAll(sealedRe)) {
    const iface = sm[1];
    const permitted = sm[2]
      ? sm[2].split(',').map((s) => s.trim().split('.').pop()!).filter(Boolean)
      : doc.declarations
          .filter((d) => (d.kind === 'record' || d.kind === 'class') && new RegExp(`\\bimplements\\b[^{]*\\b${iface}\\b`).test(source.slice(d.rangeFrom, Math.min(d.rangeTo, d.rangeFrom + 200))))
          .map((d) => d.name);
    const stateSet = new Set(permitted);
    if (stateSet.size < 2) continue;
    const transitions: StateMachineTransition[] = [];
    for (const decl of doc.declarations) {
      if (decl.kind !== 'method') continue;
      const ownerType = decl.qualifiedName.includes('.') ? decl.qualifiedName.slice(0, decl.qualifiedName.lastIndexOf('.')).split('.').pop()! : '';
      const methodHeader = source.slice(decl.rangeFrom, Math.min(decl.rangeTo, decl.rangeFrom + 200)).split('{')[0] ?? '';
      for (const toState of stateSet) {
        if (new RegExp(`\\b${toState}\\b\\s+${decl.name}\\s*\\(`).test(methodHeader)) {
          if (stateSet.has(ownerType)) {
            transitions.push({ from: ownerType, event: decl.name, to: toState, anchor: { side: 'target', path, from: decl.rangeFrom, to: decl.rangeTo, line: decl.line } });
          } else {
            // Static transition taking a state type parameter
            const paramMatch = /\(([^)]*)\)/.exec(methodHeader);
            if (paramMatch) {
              for (const fromState of stateSet) {
                if (new RegExp(`\\b${fromState}\\b`).test(paramMatch[1])) {
                  transitions.push({ from: fromState, event: decl.name, to: toState, anchor: { side: 'target', path, from: decl.rangeFrom, to: decl.rangeTo, line: decl.line } });
                }
              }
            }
          }
        }
      }
    }
    if (transitions.length > 0) {
      const hasOut = new Set(transitions.map((t) => t.from));
      const hasIn = new Set(transitions.map((t) => t.to));
      const states = Array.from(stateSet).sort();
      machines.push({
        id: iface,
        origin: 'java',
        pattern: 'sealed-records',
        states,
        initial: states.filter((s) => !hasIn.has(s)),
        final: states.filter((s) => !hasOut.has(s)),
        transitions,
      });
    }
  }

  // Pattern 4: Typestate signatures `Wrapper<TargetState> method(Wrapper<SourceState> ...)` & singleton typestate
  const typestateByWrapper = new Map<string, StateMachineTransition[]>();
  const typestateInitials = new Map<string, Set<string>>();
  for (const decl of doc.declarations) {
    if (decl.kind !== 'method') continue;
    const header = source.slice(decl.rangeFrom, Math.min(decl.rangeTo, decl.rangeFrom + 240)).split('{')[0] ?? '';
    const retMatch = /\b([A-Za-z_$][\w$]*)\s*<\s*([A-Za-z_$][\w$]*)\s*>\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/.exec(header);
    if (!retMatch) continue;
    const [, wrapper, toState, methodName, params] = retMatch;
    const paramRe = new RegExp(`\\b${wrapper}\\s*<\\s*([A-Za-z_$][\\w$]*)\\s*>`, 'g');
    const fromStates: string[] = [];
    for (const pm of params.matchAll(paramRe)) fromStates.push(pm[1]);
    if (fromStates.length > 0) {
      const list = typestateByWrapper.get(wrapper) ?? [];
      for (const fromState of fromStates) {
        list.push({ from: fromState, event: methodName, to: toState, anchor: { side: 'target', path, from: decl.rangeFrom, to: decl.rangeTo, line: decl.line } });
      }
      typestateByWrapper.set(wrapper, list);
    } else {
      const initSet = typestateInitials.get(wrapper) ?? new Set<string>();
      initSet.add(toState);
      typestateInitials.set(wrapper, initSet);
    }
  }
  for (const [wrapper, transitions] of typestateByWrapper) {
    const states = Array.from(new Set(transitions.flatMap((t) => [t.from, t.to]))).sort();
    const hasOut = new Set(transitions.map((t) => t.from));
    const hasIn = new Set(transitions.map((t) => t.to));
    const init = Array.from(typestateInitials.get(wrapper) ?? []);
    machines.push({
      id: `${doc.title}:${wrapper}`,
      origin: 'java',
      pattern: 'typestate',
      states,
      initial: init.length ? init.sort() : states.filter((s) => !hasIn.has(s)),
      final: states.filter((s) => !hasOut.has(s)),
      transitions,
    });
  }

  // Pattern 5: Enum-field machines guarded by JML (`requires state == State.DRAFT` / `ensures state == State.PAID`)
  const jmlTransitions: StateMachineTransition[] = [];
  const jmlStates = new Set<string>();
  const jmlInitial = new Set<string>();
  const stateEqRe = /^(?:this\.)?\w*state\w*\s*==\s*(?:[A-Za-z_$][\w$]*\.)?([A-Z][A-Z0-9_]*)$/;
  for (const decl of doc.declarations) {
    if (decl.kind !== 'method' && decl.kind !== 'constructor') continue;
    const owned = doc.blocks.filter((b) => b.kind === 'jml' && doc.blockOwners.get(b.from)?.qualifiedName === decl.qualifiedName);
    if (!owned.length) continue;
    const contract = parseJmlContract(owned.map((b) => b.body));
    for (const sc of contract.cases) {
      let fromState: string | null = null;
      let toState: string | null = null;
      const guards: string[] = [];
      for (const req of sc.requires) {
        const m = stateEqRe.exec(req);
        if (m) fromState = m[1];
        else if (req !== 'true') guards.push(req);
      }
      for (const ens of sc.ensures) {
        const m = stateEqRe.exec(ens);
        if (m) toState = m[1];
      }
      if (decl.kind === 'constructor' && toState) {
        jmlStates.add(toState);
        jmlInitial.add(toState);
      } else if (fromState && toState) {
        jmlStates.add(fromState);
        jmlStates.add(toState);
        jmlTransitions.push({
          from: fromState,
          event: decl.name,
          to: toState,
          ...(guards.length ? { guard: guards.join(' && ') } : {}),
          anchor: { side: 'target', path, from: decl.rangeFrom, to: decl.rangeTo, line: decl.line },
        });
      }
    }
  }
  if (jmlTransitions.length > 0) {
    const states = Array.from(jmlStates).sort();
    const hasOut = new Set(jmlTransitions.map((t) => t.from));
    const hasIn = new Set(jmlTransitions.map((t) => t.to));
    machines.push({
      id: `${doc.title}:jml-state-machine`,
      origin: 'java',
      pattern: 'jml-enum-field',
      states,
      initial: jmlInitial.size ? Array.from(jmlInitial).sort() : states.filter((s) => !hasIn.has(s)),
      final: states.filter((s) => !hasOut.has(s)),
      transitions: jmlTransitions,
    });
  }

  return machines;
}

/** Check whether machine A's finite trace language is included in machine B's (L(A) ⊆ L(B)). */
function checkTraceInclusion(
  a: StateMachine,
  b: StateMachine,
): { readonly included: boolean | 'unknown'; readonly witness?: readonly string[]; readonly explored: number; readonly budgetExceeded: boolean } {
  const buildAdj = (m: StateMachine): Map<string, Map<string, Set<string>>> => {
    const adj = new Map<string, Map<string, Set<string>>>();
    for (const t of m.transitions) {
      let evMap = adj.get(t.from);
      if (!evMap) { evMap = new Map(); adj.set(t.from, evMap); }
      let nexts = evMap.get(t.event);
      if (!nexts) { nexts = new Set(); evMap.set(t.event, nexts); }
      nexts.add(t.to);
    }
    return adj;
  };

  const adjA = buildAdj(a);
  const adjB = buildAdj(b);
  const initA = a.initial.length ? a.initial : a.states.slice(0, 1);
  const initB = b.initial.length ? b.initial : b.states.slice(0, 1);
  if (!initA.length) return { included: true, explored: 0, budgetExceeded: false };
  if (!initB.length) {
    // A has initial states while B has none -> empty trace or first event distinguishes
    const firstEv = a.transitions.find((t) => initA.includes(t.from))?.event;
    return firstEv
      ? { included: false, witness: [firstEv], explored: 1, budgetExceeded: false }
      : { included: true, explored: 1, budgetExceeded: false };
  }

  const keyOf = (sA: string, setB: readonly string[]): string => `${sA}||${setB.join(',')}`;
  const startB = Array.from(new Set(initB)).sort();

  interface QueueNode {
    readonly sA: string;
    readonly setB: readonly string[];
    readonly trace: readonly string[];
  }
  const visited = new Set<string>();
  const queue: QueueNode[] = [];
  for (const s0 of initA) {
    const k = keyOf(s0, startB);
    if (!visited.has(k)) {
      visited.add(k);
      queue.push({ sA: s0, setB: startB, trace: [] });
    }
  }

  let head = 0;
  while (head < queue.length) {
    if (visited.size > MAX_SUBSET_STATES) {
      return { included: 'unknown', explored: visited.size, budgetExceeded: true };
    }
    const { sA, setB, trace } = queue[head++];
    const outA = adjA.get(sA);
    if (!outA) continue;
    const events = Array.from(outA.keys()).sort();
    for (const ev of events) {
      const nextA = Array.from(outA.get(ev)!).sort();
      const nextBSet = new Set<string>();
      for (const sb of setB) {
        const bTargets = adjB.get(sb)?.get(ev);
        if (bTargets) for (const t of bTargets) nextBSet.add(t);
      }
      if (nextBSet.size === 0) {
        // Shortest distinguishing event sequence!
        return { included: false, witness: [...trace, ev], explored: visited.size, budgetExceeded: false };
      }
      const nextB = Array.from(nextBSet).sort();
      for (const na of nextA) {
        const k = keyOf(na, nextB);
        if (!visited.has(k)) {
          visited.add(k);
          queue.push({ sA: na, setB: nextB, trace: [...trace, ev] });
        }
      }
    }
  }
  return { included: true, explored: visited.size, budgetExceeded: false };
}

/** Exact finite trace-refinement verdict in both directions (product/subset construction up to 10,000 states). */
export function checkFiniteRefinement(base: StateMachine, target: StateMachine): FiniteRefinementResult {
  const bInT = checkTraceInclusion(base, target);
  const tInB = checkTraceInclusion(target, base);
  const explored = bInT.explored + tInB.explored;
  const budgetExceeded = bInT.budgetExceeded || tInB.budgetExceeded;

  if (bInT.included === 'unknown' || tInB.included === 'unknown') {
    return { baseSubsetTarget: bInT.included, targetSubsetBase: tInB.included, direction: 'unknown', impact: [], subsetStatesExplored: explored, budgetExceeded };
  }
  if (bInT.included && tInB.included) {
    return { baseSubsetTarget: true, targetSubsetBase: true, direction: 'equivalent', impact: [], subsetStatesExplored: explored, budgetExceeded: false };
  }
  if (tInB.included && !bInT.included) {
    // Target traces ⊂ Base traces: specialization (fewer behaviors)
    return { baseSubsetTarget: false, targetSubsetBase: true, direction: 'stronger', impact: ['fewer-behaviors'], witness: bInT.witness, witnessSide: 'base', subsetStatesExplored: explored, budgetExceeded: false };
  }
  if (bInT.included && !tInB.included) {
    // Base traces ⊂ Target traces: generalization (more behaviors)
    return { baseSubsetTarget: true, targetSubsetBase: false, direction: 'weaker', impact: ['more-behaviors'], witness: tInB.witness, witnessSide: 'target', subsetStatesExplored: explored, budgetExceeded: false };
  }
  return {
    baseSubsetTarget: false,
    targetSubsetBase: false,
    direction: 'incomparable',
    impact: ['fewer-behaviors', 'more-behaviors'],
    witness: tInB.witness ?? bInT.witness,
    witnessSide: tInB.witness ? 'target' : 'base',
    subsetStatesExplored: explored,
    budgetExceeded: false,
  };
}

function reachableStates(m: StateMachine): Set<string> {
  const visited = new Set<string>(m.initial.length ? m.initial : m.states.slice(0, 1));
  const queue = Array.from(visited);
  for (let i = 0; i < queue.length; i++) {
    const s = queue[i];
    for (const t of m.transitions) {
      if (t.from === s && !visited.has(t.to)) {
        visited.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return visited;
}

function deadEndStates(m: StateMachine): Set<string> {
  const hasOut = new Set(m.transitions.map((t) => t.from));
  const finals = new Set(m.final);
  return new Set(m.states.filter((s) => !hasOut.has(s) && !finals.has(s)));
}

function renderMermaidSingle(m: StateMachine): string {
  const lines = ['stateDiagram-v2'];
  for (const s of m.initial) lines.push(`  [*] --> ${sanitizeId(s)}`);
  for (const t of m.transitions) {
    const lbl = t.guard ? `${t.event} [${t.guard}]` : t.event;
    lines.push(`  ${sanitizeId(t.from)} --> ${sanitizeId(t.to)} : ${lbl}`);
  }
  for (const f of m.final) lines.push(`  ${sanitizeId(f)} --> [*]`);
  return lines.join('\n');
}

function sanitizeId(state: string): string {
  return state.replace(/[^A-Za-z0-9_]/g, '_');
}

/** Diff two StateMachines: states, transitions, reachability, dead ends, tentative renames, exact finite refinement, merged Mermaid. */
export function diffStateMachines(
  path: string,
  base: StateMachine | null,
  target: StateMachine | null,
): { readonly summary: StateMachineDiffSummary; readonly changes: SemanticChange[] } {
  const id = target?.id ?? base?.id ?? 'state-machine';
  const origin = target?.origin ?? base?.origin ?? 'mermaid';
  if (target?.notRecognized || base?.notRecognized) {
    const reason = target?.notRecognized ?? base?.notRecognized ?? 'Not recognized';
    return {
      summary: {
        id, origin, mergedMermaid: '', baseMermaid: '', targetMermaid: '',
        addedStates: [], removedStates: [], addedTransitions: [], removedTransitions: [],
        retargetedTransitions: [], unreachableStates: [], deadEnds: [], tentativeRenames: [], guardedChanges: [],
        notRecognized: reason,
      },
      changes: [{
        id: `sm-unrecognized-${id}`, entity: 'sm-state', key: id, label: `${id}: ${reason}`, kind: 'unclassified',
        anchors: [], facets: [{ name: 'pattern', after: reason }], evidence: [], children: [],
      }],
    };
  }

  const b: StateMachine = base ?? { id, origin, states: [], initial: [], final: [], transitions: [] };
  const t: StateMachine = target ?? { id, origin, states: [], initial: [], final: [], transitions: [] };

  const bStateSet = new Set(b.states);
  const tStateSet = new Set(t.states);
  const addedStates = t.states.filter((s) => !bStateSet.has(s));
  const removedStates = b.states.filter((s) => !tStateSet.has(s));

  // Tentative state renames based on adjacency similarity
  const adjSig = (m: StateMachine, st: string): Set<string> => {
    const sig = new Set<string>();
    for (const tr of m.transitions) {
      if (tr.from === st) sig.add(`out:${tr.event}:${tr.to}`);
      if (tr.to === st) sig.add(`in:${tr.event}:${tr.from}`);
    }
    return sig;
  };
  const tentativeRenames: { base: string; target: string; similarity: number }[] = [];
  const usedRenamedTarget = new Set<string>();
  for (const rs of removedStates) {
    const bSig = adjSig(b, rs);
    if (!bSig.size) continue;
    let best: { ts: string; sim: number } | null = null;
    for (const as of addedStates) {
      if (usedRenamedTarget.has(as)) continue;
      const tSig = adjSig(t, as);
      if (!tSig.size) continue;
      let shared = 0;
      for (const x of bSig) if (tSig.has(x)) shared++;
      const sim = (2 * shared) / (bSig.size + tSig.size);
      if (sim >= 0.5 && (!best || sim > best.sim)) best = { ts: as, sim };
    }
    if (best) {
      usedRenamedTarget.add(best.ts);
      tentativeRenames.push({ base: rs, target: best.ts, similarity: Math.round(best.sim * 100) / 100 });
    }
  }

  // Transition diffs (exact match by from|event|to, retargeting by from|event)
  const trKey = (tr: StateMachineTransition): string => `${tr.from} -> ${tr.to} : ${tr.event}`;
  const bTrMap = new Map(b.transitions.map((tr) => [trKey(tr), tr]));
  const tTrMap = new Map(t.transitions.map((tr) => [trKey(tr), tr]));
  const addedTransitions: string[] = [];
  const removedTransitions: string[] = [];
  const retargetedTransitions: string[] = [];
  const guardedChanges: { from: string; event: string; to: string; baseGuard?: string; targetGuard?: string }[] = [];

  for (const [k, tr] of tTrMap) {
    const prev = bTrMap.get(k);
    if (!prev) {
      const sameFromEv = b.transitions.find((x) => x.from === tr.from && x.event === tr.event && !tTrMap.has(trKey(x)));
      if (sameFromEv) retargetedTransitions.push(`${tr.from} --${tr.event}--> ${sameFromEv.to} ⇒ ${tr.to}`);
      else addedTransitions.push(k);
    } else if ((prev.guard ?? '') !== (tr.guard ?? '')) {
      guardedChanges.push({ from: tr.from, event: tr.event, to: tr.to, baseGuard: prev.guard, targetGuard: tr.guard });
    }
  }
  for (const [k, tr] of bTrMap) {
    if (!tTrMap.has(k)) {
      const wasRetargeted = t.transitions.some((x) => x.from === tr.from && x.event === tr.event && !bTrMap.has(trKey(x)));
      if (!wasRetargeted) removedTransitions.push(k);
    }
  }

  // Newly unreachable states & new dead ends
  const bReach = reachableStates(b);
  const tReach = reachableStates(t);
  const unreachableStates = t.states.filter((s) => !tReach.has(s) && (!bStateSet.has(s) || bReach.has(s)));
  const bDead = deadEndStates(b);
  const tDead = deadEndStates(t);
  const deadEnds = Array.from(tDead).filter((s) => !bDead.has(s));

  // Exact finite refinement (guarded changes hold direction at `unknown` until Phase 8 discharges guards)
  let verdict: Verdict;
  let witness: readonly string[] | undefined;
  if (guardedChanges.length > 0) {
    const rawFin = checkFiniteRefinement(b, t);
    witness = rawFin.witness;
    verdict = {
      direction: rawFin.direction === 'equivalent' ? 'unknown' : rawFin.direction,
      impact: rawFin.impact,
      basis: 'exact-finite',
      assumptions: ['Transition guards changed; guard implication requires Phase 8 solver (OpenJML/Z3)'],
    };
  } else {
    const fin = checkFiniteRefinement(b, t);
    witness = fin.witness;
    verdict = {
      direction: fin.direction,
      impact: fin.impact,
      basis: 'exact-finite',
      assumptions: fin.budgetExceeded
        ? [`Subset construction exceeded ${MAX_SUBSET_STATES} states`]
        : [`Exact finite trace inclusion (${fin.subsetStatesExplored} states explored)`],
    };
  }

  // Build merged Mermaid diagram with CSS classes for added, removed, changed, and witness edges
  const mergedLines = [
    'stateDiagram-v2',
    '  classDef osrAdded fill:#d4f4e4,stroke:#0d8a5f,stroke-width:2px',
    '  classDef osrRemoved fill:#fde2e4,stroke:#c23b4a,stroke-dasharray:5 3',
    '  classDef osrChanged fill:#fff3cd,stroke:#b87d14,stroke-width:2px',
  ];
  const allInit = new Set([...b.initial, ...t.initial]);
  for (const s of allInit) mergedLines.push(`  [*] --> ${sanitizeId(s)}`);
  const seenEdges = new Set<string>();
  for (const tr of t.transitions) {
    const k = trKey(tr);
    seenEdges.add(k);
    const isAdded = !bTrMap.has(k);
    const isGuardChanged = guardedChanges.some((g) => g.from === tr.from && g.event === tr.event && g.to === tr.to);
    const prefix = isAdded ? '+ ' : isGuardChanged ? '~ ' : '';
    const lbl = `${prefix}${tr.event}${tr.guard ? ` [${tr.guard}]` : ''}`;
    mergedLines.push(`  ${sanitizeId(tr.from)} --> ${sanitizeId(tr.to)} : ${lbl}`);
  }
  for (const tr of b.transitions) {
    const k = trKey(tr);
    if (seenEdges.has(k)) continue;
    const lbl = `- ${tr.event}${tr.guard ? ` [${tr.guard}]` : ''}`;
    mergedLines.push(`  ${sanitizeId(tr.from)} --> ${sanitizeId(tr.to)} : ${lbl}`);
  }
  for (const f of new Set([...b.final, ...t.final])) mergedLines.push(`  ${sanitizeId(f)} --> [*]`);
  for (const s of addedStates) mergedLines.push(`  class ${sanitizeId(s)} osrAdded`);
  for (const s of removedStates) mergedLines.push(`  class ${sanitizeId(s)} osrRemoved`);
  for (const s of [...unreachableStates, ...deadEnds]) mergedLines.push(`  class ${sanitizeId(s)} osrChanged`);

  const summary: StateMachineDiffSummary = {
    id,
    origin,
    verdict,
    ...(witness ? { witness } : {}),
    mergedMermaid: mergedLines.join('\n'),
    baseMermaid: renderMermaidSingle(b),
    targetMermaid: renderMermaidSingle(t),
    addedStates,
    removedStates,
    addedTransitions,
    removedTransitions,
    retargetedTransitions,
    unreachableStates,
    deadEnds,
    tentativeRenames,
    guardedChanges,
  };

  // Emit SemanticChange entries for states & transitions
  const changes: SemanticChange[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `sm-${prefix}-${id}-${++seq}`;
  for (const s of addedStates) {
    changes.push({ id: nextId('state'), entity: 'sm-state', key: `${id}:${s}`, label: `State ${s} added (${id})`, kind: 'added', anchors: [{ side: 'target', path, from: 0, to: 0, line: 1 }], facets: [], evidence: [], children: [] });
  }
  for (const s of removedStates) {
    changes.push({ id: nextId('state'), entity: 'sm-state', key: `${id}:${s}`, label: `State ${s} removed (${id})`, kind: 'removed', anchors: [{ side: 'base', path, from: 0, to: 0, line: 1 }], facets: [], evidence: [], children: [] });
  }
  for (const tr of addedTransitions) {
    changes.push({ id: nextId('tr'), entity: 'sm-transition', key: `${id}:${tr}`, label: `Transition added: ${tr}`, kind: 'added', anchors: [{ side: 'target', path, from: 0, to: 0, line: 1 }], facets: [], verdict, evidence: [], children: [] });
  }
  for (const tr of removedTransitions) {
    changes.push({ id: nextId('tr'), entity: 'sm-transition', key: `${id}:${tr}`, label: `Transition removed: ${tr}`, kind: 'removed', anchors: [{ side: 'base', path, from: 0, to: 0, line: 1 }], facets: [], verdict, evidence: [], children: [] });
  }
  for (const tr of retargetedTransitions) {
    changes.push({ id: nextId('tr'), entity: 'sm-transition', key: `${id}:${tr}`, label: `Transition retargeted: ${tr}`, kind: 'modified', anchors: [{ side: 'target', path, from: 0, to: 0, line: 1 }], facets: [{ name: 'retarget', after: tr }], verdict, evidence: [], children: [] });
  }
  for (const g of guardedChanges) {
    changes.push({
      id: nextId('guard'), entity: 'sm-transition', key: `${id}:${g.from}:${g.event}:${g.to}:guard`,
      label: `Transition guard changed: ${g.from} --${g.event}--> ${g.to}`, kind: 'modified', match: 'key',
      anchors: [{ side: 'target', path, from: 0, to: 0, line: 1 }],
      facets: [{ name: 'guard', before: g.baseGuard ?? 'true', after: g.targetGuard ?? 'true' }],
      verdict, evidence: [], children: [],
    });
  }
  if (changes.length > 0 && (unreachableStates.length || deadEnds.length)) {
    const facets: Facet[] = [];
    if (unreachableStates.length) facets.push({ name: 'unreachable-states', after: unreachableStates.join(', ') });
    if (deadEnds.length) facets.push({ name: 'new-dead-ends', after: deadEnds.join(', ') });
    changes.push({
      id: nextId('reach'), entity: 'sm-state', key: `${id}:reachability`,
      label: `State machine ${id}: ${facets.map((f) => `${f.name}: ${f.after}`).join('; ')}`,
      kind: 'modified', anchors: [{ side: 'target', path, from: 0, to: 0, line: 1 }],
      facets, verdict, evidence: [], children: [],
    });
  }

  return { summary, changes };
}
