import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseJavaDocument } from '../src/java-document';
import {
  checkFiniteRefinement,
  diffStateMachines,
  extractJavaStateMachines,
  extractMermaidStateMachine,
} from '../src/diff/state-machine';
import type { StateMachine } from '../src/diff/state-machine';

/** Brute-force trace enumeration up to length `maxLen` for differential testing of exact finite inclusion. */
function enumerateTraces(m: StateMachine, maxLen: number): Set<string> {
  const traces = new Set<string>(['']);
  const init = m.initial.length ? m.initial : m.states.slice(0, 1);
  const stack: { state: string; trace: string[] }[] = init.map((s) => ({ state: s, trace: [] }));
  while (stack.length) {
    const { state, trace } = stack.pop()!;
    if (trace.length >= maxLen) continue;
    for (const t of m.transitions) {
      if (t.from !== state) continue;
      const nextTrace = [...trace, t.event];
      traces.add(nextTrace.join(','));
      stack.push({ state: t.to, trace: nextTrace });
    }
  }
  return traces;
}

describe('State-machine extraction (Mermaid & Java patterns)', () => {
  it('extracts Mermaid stateDiagram-v2 including flattened composite states and guards', () => {
    const src = `
      stateDiagram-v2
      [*] --> Draft
      state Active {
        [*] --> Paid
        Paid --> Shipped : ship [inStock]
      }
      Draft --> Active.Paid : pay
      Active.Shipped --> [*]
    `;
    const sm = extractMermaidStateMachine(src, 'order', 'spec.md', 1);
    expect(sm).not.toBeNull();
    expect(sm!.states).toContain('Draft');
    expect(sm!.states).toContain('Active.Paid');
    expect(sm!.states).toContain('Active.Shipped');
    const shipTr = sm!.transitions.find((t) => t.event === 'ship');
    expect(shipTr?.guard).toBe('inStock');
  });

  it('extracts all Java state-machine patterns and flags packed-primitive machines as not recognized', () => {
    // 1. Enum constant-specific next() with throw terminal
    const enumSrc = `
      public class Order {
        enum State {
          DRAFT { State next() { return PAID; } },
          PAID { State next() { return SHIPPED; } },
          SHIPPED { State next() { throw new IllegalStateException(); } };
          abstract State next();
        }
      }
    `;
    const m1 = extractJavaStateMachines(parseJavaDocument(enumSrc, 'file:///Order.java'), 'Order.java');
    expect(m1.some((m) => m.pattern === 'enum-constant-methods' && m.final.includes('SHIPPED') && m.transitions.length === 2)).toBe(true);

    // 2. Typestate signatures
    const tsSrc = `
      public class TypestateOrder {
        public static Order<Draft> create() { return null; }
        public static Order<Paid> pay(Order<Draft> d) { return null; }
        public static Order<Shipped> ship(Order<Paid> p) { return null; }
      }
    `;
    const m2 = extractJavaStateMachines(parseJavaDocument(tsSrc, 'file:///TypestateOrder.java'), 'TypestateOrder.java');
    expect(m2.some((m) => m.pattern === 'typestate' && m.transitions.length === 2 && m.initial.includes('Draft'))).toBe(true);

    // 3. Sealed interface with records
    const sealedSrc = `
      public class SealedOrder {
        sealed interface OrderState permits Draft, Paid {}
        record Draft() implements OrderState { Paid pay() { return new Paid(); } }
        record Paid() implements OrderState {}
      }
    `;
    const m3 = extractJavaStateMachines(parseJavaDocument(sealedSrc, 'file:///SealedOrder.java'), 'SealedOrder.java');
    expect(m3.some((m) => m.pattern === 'sealed-records' && m.transitions.some((t) => t.from === 'Draft' && t.to === 'Paid'))).toBe(true);

    // 4. JML-guarded enum-field machine
    const jmlSrc = `
      public class JmlOrder {
        enum State { DRAFT, PAID }
        private State state;
        //@ ensures state == State.DRAFT;
        public JmlOrder() { state = State.DRAFT; }
        //@ requires state == State.DRAFT && amount > 0;
        //@ ensures state == State.PAID;
        public void pay(int amount) { state = State.PAID; }
      }
    `;
    const m4 = extractJavaStateMachines(parseJavaDocument(jmlSrc, 'file:///JmlOrder.java'), 'JmlOrder.java');
    const jmlMachine = m4.find((m) => m.pattern === 'jml-enum-field');
    expect(jmlMachine?.transitions[0]?.guard).toBe('amount > 0');

    // 5. Packed-primitive -> explicitly not recognized
    const packedSrc = `
      public class Packed {
        private long state;
        int phase() { return (int) ((state >>> 4) & 0x0f); }
      }
    `;
    const m5 = extractJavaStateMachines(parseJavaDocument(packedSrc, 'file:///Packed.java'), 'Packed.java');
    expect(m5.some((m) => Boolean(m.notRecognized))).toBe(true);
  });
});

describe('Exact finite refinement and state-machine diff', () => {
  it('differential test: exact finite inclusion agrees with brute-force trace enumeration on random small LTSs', () => {
    const arbTransitions = fc.array(
      fc.record({
        from: fc.constantFrom('S0', 'S1', 'S2'),
        event: fc.constantFrom('a', 'b'),
        to: fc.constantFrom('S0', 'S1', 'S2'),
      }),
      { minLength: 0, maxLength: 6 },
    );

    fc.assert(
      fc.property(arbTransitions, arbTransitions, (trA, trB) => {
        const make = (id: string, tr: typeof trA): StateMachine => ({
          id,
          origin: 'mermaid',
          states: ['S0', 'S1', 'S2'],
          initial: ['S0'],
          final: [],
          transitions: tr,
        });
        const mA = make('A', trA);
        const mB = make('B', trB);
        const res = checkFiniteRefinement(mA, mB);
        const tracesA = enumerateTraces(mA, 6);
        const tracesB = enumerateTraces(mB, 6);
        const bruteAInB = Array.from(tracesA).every((t) => tracesB.has(t));
        const bruteBInA = Array.from(tracesB).every((t) => tracesA.has(t));

        if (res.baseSubsetTarget === true) expect(bruteAInB).toBe(true);
        if (res.targetSubsetBase === true) expect(bruteBInA).toBe(true);
        if (res.witness) {
          const wKey = res.witness.join(',');
          if (res.witnessSide === 'base') {
            expect(tracesA.has(wKey)).toBe(true);
            expect(tracesB.has(wKey)).toBe(false);
          } else {
            expect(tracesB.has(wKey)).toBe(true);
            expect(tracesA.has(wKey)).toBe(false);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it('produces merged Mermaid classes, shortest witness, unreachable/dead-end findings, and holds unknown for guard edits', () => {
    const base = extractMermaidStateMachine('stateDiagram-v2\n[*] --> A\nA --> B : go\nB --> [*]', 'm', 's.md')!;
    const target = extractMermaidStateMachine('stateDiagram-v2\n[*] --> A\nA --> B : go\nB --> C : extra\nD --> C : orphan', 'm', 's.md')!;
    const { summary } = diffStateMachines('s.md', base, target);
    expect(summary.verdict?.direction).toBe('weaker'); // generalization (more behaviors)
    expect(summary.witness).toEqual(['go', 'extra']);
    expect(summary.unreachableStates).toContain('D');
    expect(summary.deadEnds).toContain('C');
    expect(summary.mergedMermaid).toContain('class C osrAdded');

    const gBase = extractMermaidStateMachine('stateDiagram-v2\n[*] --> A\nA --> B : pay [amount > 0]', 'g', 's.md')!;
    const gTarget = extractMermaidStateMachine('stateDiagram-v2\n[*] --> A\nA --> B : pay [amount >= 10]', 'g', 's.md')!;
    const gDiff = diffStateMachines('s.md', gBase, gTarget);
    expect(gDiff.summary.guardedChanges).toHaveLength(1);
    expect(gDiff.summary.verdict?.direction).toBe('unknown');
  });
});
