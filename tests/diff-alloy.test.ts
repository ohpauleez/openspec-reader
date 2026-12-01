import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { existsSync, readFileSync } from 'node:fs';
import { formatAlloyScope, parseAlloyDocument, parseAlloyScope } from '../src/alloy-document';
import { compareMultiplicity, diffAlloyDocuments } from '../src/diff/alloy-diff';

describe('Alloy declaration model and scope round-tripping', () => {
  it('parses modifiers, parents, fields, params, scopes, and trace tags on fixtures and merge.als', () => {
    const reader = parseAlloyDocument(readFileSync('tests/fixtures/reader.als', 'utf8'), 'file:///reader.als');
    const leaf = reader.definitions.find((d) => d.kind === 'sig' && d.name === 'Leaf');
    expect(leaf?.fields?.length).toBeGreaterThan(0);
    const node = reader.definitions.find((d) => d.kind === 'sig' && d.name === 'Node');
    expect(node?.fields?.[0]?.name).toBe('next');
    const subDoc = parseAlloyDocument('abstract sig Base {}\nsig Child extends Base { f: lone Base }', 'file:///sub.als');
    expect(subDoc.definitions.find((d) => d.name === 'Child')?.parentKind).toBe('extends');
    expect(subDoc.definitions.find((d) => d.name === 'Child')?.parents).toEqual(['Base']);

    const temporal = parseAlloyDocument(readFileSync('tests/fixtures/temporal.als', 'utf8'), 'file:///temporal.als');
    expect(temporal.definitions.some((d) => d.kind === 'sig' && (d.modifiers?.mutable || d.fields?.some((f) => f.mutable)))).toBe(true);

    const mergePath = '../spec-check/openspec/changes/archive/2026-06-22-merge-delta-spec-logic/specs/merged-capability-analysis/alloy/merge.als';
    if (existsSync(mergePath)) {
      const merge = parseAlloyDocument(readFileSync(mergePath, 'utf8'), `file://${mergePath}`);
      expect(merge.definitions.some((d) => d.kind === 'check' && d.scope !== null)).toBe(true);
    }
  });

  it('round-trips generated Alloy scope strings', () => {
    const arbScope = fc.record({
      overall: fc.integer({ min: 1, max: 12 }),
      nodeCount: fc.integer({ min: 1, max: 8 }),
      exact: fc.boolean(),
      intBits: fc.integer({ min: 3, max: 6 }),
      minSteps: fc.integer({ min: 1, max: 4 }),
      maxSteps: fc.integer({ min: 5, max: 16 }),
    });
    fc.assert(
      fc.property(arbScope, ({ overall, nodeCount, exact, intBits, minSteps, maxSteps }) => {
        const raw = `for ${overall} but ${exact ? 'exactly ' : ''}${nodeCount} Node, ${intBits} Int, ${minSteps}..${maxSteps} steps`;
        const parsed = parseAlloyScope(raw);
        expect(parsed).not.toBeNull();
        const formatted = formatAlloyScope(parsed!);
        const reparsed = parseAlloyScope(formatted);
        expect(reparsed).toEqual(parsed);
      }),
      { numRuns: 50 },
    );
  });
});

describe('Alloy structural diff', () => {
  it('classifies multiplicity, abstract, var, facts, removed checks, and reduced bounds', () => {
    expect(compareMultiplicity('lone', 'one')).toBe('stronger');
    expect(compareMultiplicity('one', null)).toBe('weaker');
    expect(compareMultiplicity('lone', 'some')).toBe('incomparable');

    const base = `
      sig Node { next: lone Node }
      fact NonEmpty { some Node }
      assert Safe { all n: Node | n not in n.^next }
      check Safe for 5 but 1..10 steps
    `;
    const target = `
      abstract var sig Node { next: set Node }
      assert Safe { all n: Node | n not in n.^next }
      check Safe for 3 but 1..6 steps
    `;
    const res = diffAlloyDocuments('model.als', base, target);
    const sig = res.changes.find((c) => c.entity === 'alloy-sig' && c.label === 'sig Node');
    expect(sig?.facets.some((f) => f.name === 'abstract')).toBe(true);
    expect(sig?.facets.some((f) => f.name === 'var')).toBe(true);
    const factRemoved = res.changes.find((c) => c.entity === 'alloy-fact' && c.kind === 'removed');
    expect(factRemoved?.verdict?.direction).toBe('weaker');
    expect(factRemoved?.evidence).toContain('property-weakened');
    const cmd = res.changes.find((c) => c.entity === 'alloy-command');
    expect(cmd?.evidence).toContain('bound-reduced');

    // Removing a check raises check-removed
    const noCheck = diffAlloyDocuments('model.als', 'sig A {}\nassert P { some A }\ncheck P for 4', 'sig A {}\nassert P { some A }');
    expect(noCheck.changes.some((c) => c.evidence.includes('check-removed'))).toBe(true);
  });

  it('satisfies identity, symmetry, coverage, and declaration reordering -> moved', () => {
    const base = 'sig A {}\nsig B {}\nfact F { some A }\n';
    const reordered = 'sig B {}\nfact F { some A }\nsig A {}\n';
    const moved = diffAlloyDocuments('m.als', base, reordered);
    expect(moved.changes.length).toBeGreaterThan(0);
    expect(moved.changes.every((c) => c.kind === 'moved')).toBe(true);

    const arbModel = fc.record({
      mult: fc.constantFrom('', 'one ', 'lone ', 'some '),
      fact: fc.boolean(),
      scope: fc.integer({ min: 2, max: 6 }),
    }).map(({ mult, fact, scope }) => `${mult}sig A {}\n${fact ? 'fact F { some A }\n' : ''}check C { some A } for ${scope}\n`);

    fc.assert(
      fc.property(arbModel, arbModel, (a, b) => {
        expect(diffAlloyDocuments('m.als', a, a).changes).toEqual([]);
        const ab = diffAlloyDocuments('m.als', a, b);
        const ba = diffAlloyDocuments('m.als', b, a);
        if (a !== b) {
          expect(ab.changes.length).toBeGreaterThan(0);
          expect(ba.changes.length).toBeGreaterThan(0);
        }
        const sigAB = ab.changes.find((c) => c.entity === 'alloy-sig');
        const sigBA = ba.changes.find((c) => c.entity === 'alloy-sig');
        if (sigAB?.verdict?.direction === 'stronger') expect(sigBA?.verdict?.direction).toBe('weaker');
        if (sigAB?.verdict?.direction === 'weaker') expect(sigBA?.verdict?.direction).toBe('stronger');
      }),
      { numRuns: 40 },
    );
  });
});
