import { describe, expect, it } from 'vitest';
import { buildContractSmtObligations, buildGuardSmtObligations, translateImplicationToSmt } from '../src/diff/smt-translator';
import {
  extractAlloyTraces,
  extractJavaTraces,
  extractTypeScriptTraces,
} from '../src/diff/traceability';
import { buildChangeOverview, buildSemanticChangesExport } from '../src/diff/overview';
import { diffMarkdownDocuments } from '../src/diff/markdown-diff';
import { validateChangeSet, validateSemanticChangesExport } from '../src/diff/types';
import type { ChangeSet, SemanticChange } from '../src/diff/types';
import { createEntityNote, createLineNote, exportNotesMarkdown } from '../src/review/notes';
import { BundleReviewSource } from '../src/review/bundle-source';
import {
  evaluateNoteStatus,
  isFileViewed,
  pruneStaleViewedMarks,
  setFileViewed,
  validateReviewNote,
} from '../src/review/storage-model';
import { parseJmlContract } from '../src/jml';

describe('SMT-LIB2 translator (Phase 8)', () => {
  it('translates booleans, bit-vectors, math ints, enums, null refs, fields/\\old, \\result, quantifiers, arrays, and pure UFs', () => {
    const bv = translateImplicationToSmt('n > 0 && n < 100', 'n >= 0', { arithmetic: 'java', paramTypes: { n: 'int' } });
    expect(bv.ok).toBe(true);
    if (bv.ok) {
      expect(bv.smtlib).toContain('(_ BitVec 32)');
      expect(bv.smtlib).toContain('bvsgt');
    }

    const math = translateImplicationToSmt(
      'state == State.DRAFT && arr != null && arr.length > 0 && (\\forall int i; 0 <= i && i < arr.length; arr[i] >= 0) && \\result == \\old(count) + helper(n)',
      '\\result >= 0',
      {
        arithmetic: 'bigint',
        enums: { State: ['DRAFT', 'PAID'] },
        fieldTypes: { state: 'State', count: 'int', arr: 'int[]' },
        paramTypes: { n: 'int' },
        returnType: 'int',
      },
    );
    expect(math.ok).toBe(true);
    if (math.ok) {
      expect(math.smtlib).toContain('(declare-datatypes ((State 0))');
      expect(math.smtlib).toContain('array_length');
      expect(math.smtlib).toContain('select (array_elem');
      expect(math.smtlib).toContain('old_count');
      expect(math.smtlib).toContain('jml_result');
      expect(math.smtlib).toContain('forall');
      expect(math.assumptions.some((a) => a.includes('uninterpreted functions'))).toBe(true);
    }

    const bc = parseJmlContract(['requires x > 0; ensures \\result >= x;']);
    const tc = parseJmlContract(['requires x >= 0; ensures \\result > x;']);
    const obs = buildContractSmtObligations(bc.cases, tc.cases, { arithmetic: 'bigint', paramTypes: { x: 'int' }, returnType: 'int' });
    expect(obs.preForward.ok).toBe(true);
    expect(obs.postForward.ok).toBe(true);

    const guards = buildGuardSmtObligations('amount > 0', 'amount >= 10', { arithmetic: 'bigint', paramTypes: { amount: 'int' } });
    expect(guards.noNewBehavior.ok).toBe(true);
    expect(guards.noLostBehavior.ok).toBe(true);
  });

  it('rejects unsupported constructs explicitly instead of dropping them silently', () => {
    for (const bad of ['"hello" == s', '\\fresh(obj)', 'x instanceof Foo', 'new Bar() != null', '1.5 > x']) {
      const res = translateImplicationToSmt(bad, 'true', { arithmetic: 'bigint' });
      expect(res.ok).toBe(false);
    }
  });
});

describe('Traceability and overview (Phase 9)', () => {
  it('recognizes Java @SpecTrace, TS traceSpec, Alloy command tags, custom names, and ignores strings/comments', () => {
    const javaSrc = `
      // @SpecTrace("FAKE-COMMENT")
      class T {
        String s = "@SpecTrace(\\"FAKE-STRING\\")";
        @SpecTrace("RING-MUTEX")
        @SpecTrace({"REQ-ONE", "REQ-TWO"})
        @SpecTrace(value = "REQ-THREE")
        void testMutex() {}
        @CustomTrace("CUST-1")
        void testCustom() {}
      }
    `;
    const jRefs = extractJavaTraces(javaSrc, 'src/test/RingTest.java');
    expect(jRefs.map((r) => r.id)).toEqual(['RING-MUTEX', 'REQ-ONE', 'REQ-TWO', 'REQ-THREE']);
    expect(extractJavaTraces(javaSrc, 'src/test/RingTest.java', 'CustomTrace').map((r) => r.id)).toEqual(['CUST-1']);

    const tsSrc = `
      // traceSpec("FAKE-COMMENT")
      const msg = 'traceSpec("FAKE-STRING")';
      function traceSpec(id: string) { return id; }
      traceSpec("SPEC-A", () => {});
      traceSpec(["SPEC-B", "SPEC-C"]);
      customTrace("CUST-2");
    `;
    expect(extractTypeScriptTraces(tsSrc, 'tests/ring.test.ts').map((r) => r.id)).toEqual(['SPEC-A', 'SPEC-B', 'SPEC-C']);
    expect(extractTypeScriptTraces(tsSrc, 'tests/ring.test.ts', 'customTrace').map((r) => r.id)).toEqual(['CUST-2']);

    const alsSrc = `
      sig Node {}
      // [RING-MUTEX]
      check NoTwoCritical for 4
      fact { some " // [FAKE-IN-STRING] " }
    `;
    expect(extractAlloyTraces(alsSrc, 'model/ring.als').map((r) => r.id)).toEqual(['RING-MUTEX']);
  });

  it('raises trace-stale, trace-missing, trace-dangling and round-trips semantic-changes.json', () => {
    const baseSpec = `# Ring\n\n### Requirement: Mutex [RING-MUTEX]\nTHE ring SHALL hold one token.\n\n### Requirement: Old [RING-OLD]\nTHE ring SHALL stop.\n`;
    const targetSpec = `# Ring\n\n### Requirement: Mutex [RING-MUTEX]\nTHE ring SHOULD hold one token.\n\n### Requirement: New [RING-NEW]\nTHE ring SHALL recover.\n`;
    const mdDiff = diffMarkdownDocuments('openspec/specs/ring/spec.md', baseSpec, targetSpec);

    const cs: ChangeSet = {
      format: 'openspec-review',
      version: 1,
      repository: { name: 'demo', head: 'a1b2c3d4', branch: 'main' },
      capturedAt: '2026-12-01T14:02:00.000Z',
      files: [
        { path: 'openspec/specs/ring/spec.md', status: 'modified', binary: false, base: { sha256: '1', size: baseSpec.length, text: baseSpec }, target: { sha256: '2', size: targetSpec.length, text: targetSpec } },
        { path: 'package-lock.json', status: 'modified', binary: false, generated: { source: 'path', pattern: 'exact-filename' } },
      ],
      traces: {
        references: [
          { id: 'RING-MUTEX', path: 'tests/RingTest.java', line: 10, kind: 'java-annotation', isTest: true },
          { id: 'RING-OLD', path: 'tests/RingTest.java', line: 20, kind: 'java-annotation', isTest: true },
        ],
      },
    };
    const { overview, enrichedDiffs } = buildChangeOverview(cs, [mdDiff]);
    const flags = new Set(overview.evidenceFlags.map((f) => f.flag));
    expect(flags.has('property-weakened')).toBe(true);
    expect(flags.has('trace-stale')).toBe(true);
    expect(flags.has('trace-missing')).toBe(true);
    expect(flags.has('trace-dangling')).toBe(true);
    expect(overview.generatedFiles).toHaveLength(1);
    expect(overview.totalSemanticFiles).toBe(1);

    const exp = buildSemanticChangesExport(cs, enrichedDiffs, overview);
    const roundTripped = validateSemanticChangesExport(JSON.parse(JSON.stringify(exp)));
    expect(roundTripped).not.toBeNull();
    expect(roundTripped!.evidenceFlags.length).toBe(exp.evidenceFlags.length);
  });
});

describe('Viewed marks, review notes, anchor lifecycle, and Markdown export (Phases 1 & 11)', () => {
  it('clears viewed marks when either side SHA-256 changes and preserves them when unchanged', () => {
    let marks = setFileViewed([], 'a.md', 'base1', 'target1', true);
    expect(isFileViewed(marks, 'a.md', 'base1', 'target1')).toBe(true);
    expect(isFileViewed(marks, 'a.md', 'base1', 'target2')).toBe(false);
    marks = pruneStaleViewedMarks(marks, [{ path: 'a.md', base: { sha256: 'base1' }, target: { sha256: 'target1' } }]);
    expect(marks).toHaveLength(1);
    marks = pruneStaleViewedMarks(marks, [{ path: 'a.md', base: { sha256: 'base1' }, target: { sha256: 'target2' } }]);
    expect(marks).toHaveLength(0);
  });

  it('tracks entity note status across line shifts, moves, edits, and removals, stores no source text, and exports Markdown', () => {
    const spec1 = '# Spec\n\n### Requirement: Mutex [RING-MUTEX]\nTHE ring SHOULD prevent double entry.\n';
    const d1 = diffMarkdownDocuments('openspec/specs/ring/spec.md', '# Spec\n\n### Requirement: Mutex [RING-MUTEX]\nTHE ring SHALL prevent double entry.\n', spec1);
    const reqChange = d1.changes.find((c) => c.entity === 'requirement')!;

    const note = createEntityNote('The weaker modal needs a justification in design.md.', reqChange, 'target', 'openspec/specs/ring/spec.md', spec1, {
      head: 'a1b2c3d', capturedAt: '2026-12-01T14:02:00.000Z',
    });

    // Storage holds NO source text
    const serializedNote = JSON.stringify(validateReviewNote(note));
    expect(serializedNote).not.toContain('THE ring SHOULD prevent double entry');

    // Survives line shifts (prepend blank lines) AND cross-file move
    const shifted = '\n\n\n\n' + spec1;
    const dShifted = diffMarkdownDocuments('openspec/specs/moved/spec.md', '', shifted);
    const movedMap = new Map<string, readonly SemanticChange[]>([['openspec/specs/moved/spec.md', dShifted.changes]]);
    const evCurrent = evaluateNoteStatus(note, movedMap, () => shifted);
    expect(evCurrent.status).toBe('current');

    // Becomes outdated when entity content changes
    const edited = spec1.replace('double entry', 'triple entry');
    const dEdited = diffMarkdownDocuments('openspec/specs/ring/spec.md', '', edited);
    const evOutdated = evaluateNoteStatus(note, new Map([['openspec/specs/ring/spec.md', dEdited.changes]]), () => edited);
    expect(evOutdated.status).toBe('outdated');

    // Becomes orphaned when entity is removed
    const evOrphaned = evaluateNoteStatus(note, new Map(), () => '');
    expect(evOrphaned.status).toBe('orphaned');

    // Line note ignores trailing whitespace and includes (base) suffix when on base side
    const baseNote = createLineNote('Check removed line.', 'base', 'src/App.java', { start: 1, end: 2 }, 'int a = 1;\nint b = 2;\n', {
      head: 'a1b2c3d', capturedAt: '2026-12-01T14:02:00.000Z',
    });
    expect(evaluateNoteStatus(baseNote, new Map(), () => 'int a = 1;   \nint b = 2;  \n').status).toBe('current');
    expect(evaluateNoteStatus(baseNote, new Map(), () => 'int a = 9;\nint b = 2;\n').status).toBe('outdated');

    // Export format matches spec
    const cs: ChangeSet = {
      format: 'openspec-review', version: 1,
      repository: { name: 'openspec-reader', head: 'a1b2c3d4e5', branch: 'main' },
      capturedAt: '2026-12-01T14:02:00.000Z', files: [],
    };
    const md = exportNotesMarkdown(
      [note, baseNote],
      cs,
      new Map([['openspec/specs/ring/spec.md', d1.changes]]),
      (side, p) => (side === 'target' && p === 'openspec/specs/ring/spec.md' ? spec1 : 'int a = 1;\nint b = 2;\n'),
    );
    expect(md).toContain('# Review notes: openspec-reader (working tree vs HEAD a1b2c3d');
    expect(md).toContain('## openspec/specs/ring/spec.md:L');
    expect(md).toContain('property-weakened');
    expect(md).toContain('Status: current');
    expect(md).toContain('## src/App.java:L1-L2 (base)');

    // BundleReviewSource round-trip
    const validCs = validateChangeSet({
      ...cs,
      files: [{ path: 'openspec/specs/ring/spec.md', status: 'modified', binary: false, target: { sha256: 'abc', size: spec1.length, text: spec1 } }],
    })!;
    const src = new BundleReviewSource(validCs);
    expect(src.storageKey).toContain('bundle:openspec-reader:a1b2c3d4e5');
  });
});
