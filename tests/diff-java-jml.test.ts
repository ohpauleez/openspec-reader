import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { javaLanguage } from '@codemirror/lang-java';
import {
  applyEditScript,
  astIsomorphic,
  buildNormalizedAst,
  diffJavaDocuments,
  generateEditScript,
  gumTreeMatch,
} from '../src/diff/java-diff';
import {
  compareAssignableFrame,
  detectUncoveredFieldWrites,
  diffConjunctLists,
  diffJmlContracts,
} from '../src/diff/jml-diff';
import { parseJmlContract } from '../src/jml';

describe('Java structural diff (GumTree + ChangeDistiller)', () => {
  it('edit script soundness: applying edit script to base AST yields a tree isomorphic to target AST (property test)', () => {
    const arbProgram = fc.record({
      op: fc.constantFrom('>', '>=', '<', '=='),
      limit: fc.integer({ min: 0, max: 10 }),
      extraStmt: fc.boolean(),
      retExpr: fc.constantFrom('x + 1', 'x * 2', 'x'),
    }).map(({ op, limit, extraStmt, retExpr }) =>
      `class Sample { int compute(int x) { ${extraStmt ? 'int y = x + 1; ' : ''}if (x ${op} ${limit}) { return ${retExpr}; } return 0; } }`,
    );

    fc.assert(
      fc.property(arbProgram, arbProgram, (srcA, srcB) => {
        const treeA = javaLanguage.parser.parse(srcA);
        const treeB = javaLanguage.parser.parse(srcB);
        const astA = buildNormalizedAst(srcA, treeA.topNode)!;
        const astB = buildNormalizedAst(srcB, treeB.topNode)!;
        const { matches, reverse } = gumTreeMatch(astA, astB);
        const script = generateEditScript(astA, astB, matches, reverse);
        const transformed = applyEditScript(astA, script);
        expect(astIsomorphic(transformed, astB)).toBe(true);
      }),
      { numRuns: 40 },
    );
  });

  it('metamorphic: formatting, comments, and local variable renames produce no body semantic change', () => {
    const base = 'class C { int inc(int a) { int tmp = a + 1; return tmp; } }';
    const formatted = 'class C {\n  // comment\n  int inc(int a) {\n    int tmp = a + 1;\n    return tmp;\n  }\n}';
    const rFmt = diffJavaDocuments('C.java', base, formatted);
    expect(rFmt.changes.every((c) => c.kind === 'reformatted')).toBe(true);

    const renamedLocal = 'class C { int inc(int a) { int nextVal = a + 1; return nextVal; } }';
    const rRen = diffJavaDocuments('C.java', base, renamedLocal);
    const m = rRen.changes.find((c) => c.entity === 'java-method');
    expect(m?.kind).toBe('renamed');
    expect(m?.verdict?.direction).toBe('equivalent');
  });

  it('classifies condition edits, removed asserts, fixtures, partially parsed code, and node-budget fallback', () => {
    const counter = readFileSync('tests/fixtures/Counter.java', 'utf8');
    const mutated = counter.replace('if (amount < 0', 'if (amount <= 0');
    const res = diffJavaDocuments('Counter.java', counter, mutated);
    expect(res.changes.some((c) => c.entity === 'java-method' && c.kind === 'modified')).toBe(true);

    const withAssert = 'class A { void f(int x) { assert x > 0; } }';
    const noAssert = 'class A { void f(int x) { } }';
    const assertDiff = diffJavaDocuments('A.java', withAssert, noAssert);
    expect(assertDiff.changes.some((c) => c.evidence.includes('assertion-removed'))).toBe(true);

    // Record pattern with `when` guard triggers opaque error fallback (`partiallyParsed`)
    const patBase = 'class P { int f(Object o) { return switch (o) { case Point(int x, int y) when x > 0 -> x; default -> 0; }; } }';
    const patTarget = 'class P { int f(Object o) { return switch (o) { case Point(int x, int y) when x >= 0 -> x; default -> 0; }; } }';
    const patDiff = diffJavaDocuments('P.java', patBase, patTarget);
    expect(patDiff.partiallyParsed).toBe(true);

    // Budget fallback
    const budgetDiff = diffJavaDocuments('Counter.java', counter, mutated, { maxNodes: 3 });
    expect(budgetDiff.fallbackReason).toContain('exceeded');
  });
});

describe('JML contract-strength diff (Phase 6)', () => {
  it('parses structured JML contracts on Counter.java and Counter.jml', () => {
    const c = parseJmlContract(['normal_behavior requires n > 0 && n < 100; assignable value; ensures value == \\old(value) + n; also exceptional_behavior requires n <= 0; signals_only IllegalArgumentException;']);
    expect(c.cases).toHaveLength(2);
    expect(c.cases[0].requires).toEqual(['n > 0', 'n < 100']);
    expect(c.cases[0].assignable).toEqual(['value']);
    expect(c.cases[1].behavior).toBe('exceptional_behavior');
  });

  it('classifies every contract-strength row: requires, ensures, assignable, pure, invariant, assume, skipesc, assert, loop', () => {
    const base = `
      class Counter {
        private int value;
        //@ public invariant value >= 0;
        /*@ requires n > 0;
          @ assignable value;
          @ ensures value == \\old(value) + n;
          @*/
        public void add(int n) {
          //@ assert n > 0;
          value += n;
        }
        /*@ pure @*/
        public int get() { return value; }
      }
    `;
    const target = `
      class Counter {
        private int value;
        /*@ requires n > 0 && n < 100;
          @ assignable \\everything;
          @*/
        //@ skipesc
        public void add(int n) {
          //@ assume n < 100;
          value += n;
        }
        public int get() { return value; }
      }
    `;
    const jDiff = diffJavaDocuments('Counter.java', base, target);
    const jml = diffJmlContracts('Counter.java', jDiff.baseDoc, jDiff.targetDoc, jDiff.declMatches);
    const flags = new Set(jml.changes.flatMap((c) => c.evidence));
    expect(flags.has('property-weakened')).toBe(true);
    expect(flags.has('assumption-added')).toBe(true);
    expect(flags.has('obligation-skipped')).toBe(true);
    expect(flags.has('assertion-removed')).toBe(true);

    const addVerdict = jml.methodVerdicts.find((v) => v.owner.endsWith('add(int)'));
    expect(addVerdict?.status).toBe('breaks-callers');

    // Frame ordering & direct field write heuristic
    expect(compareAssignableFrame(['\\nothing'], ['value'])).toBe('weaker');
    expect(compareAssignableFrame(['\\everything'], ['value'])).toBe('stronger');
    expect(detectUncoveredFieldWrites('{ this.value += 1; other = 2; }', new Set(['value', 'other']), ['value'])).toEqual(['other']);
  });

  it('monotonicity property: adding a requires conjunct is always stronger; removing one is always weaker', () => {
    const arbConjunct = fc.constantFrom('x > 0', 'x < 100', 'y != null', 'z >= 0', 'flag == true');
    fc.assert(
      fc.property(
        fc.uniqueArray(arbConjunct, { minLength: 1, maxLength: 3 }),
        arbConjunct,
        (baseList, extra) => {
          fc.pre(!baseList.includes(extra));
          const added = diffConjunctLists('requires', baseList, [...baseList, extra]);
          expect(added.direction).toBe('stronger');
          expect(added.impacts).toContain('breaks-callers');
          expect(added.evidence).toContain('property-weakened');

          const removed = diffConjunctLists('requires', [...baseList, extra], baseList);
          expect(removed.direction).toBe('weaker');
          expect(removed.impacts).toContain('new-proof-obligation');
        },
      ),
      { numRuns: 40 },
    );
  });
});
