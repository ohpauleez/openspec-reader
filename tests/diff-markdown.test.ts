import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { earsStructure, extractEars } from '../src/ears';
import { computeFrontmatterDiff, extractFrontmatterBlock, parseYamlFrontmatter } from '../src/diff/frontmatter';
import { computeInlineWordDiff, diffMarkdownDocuments } from '../src/diff/markdown-diff';
import { resolveCrossFileRequirementMoves } from '../src/diff/overview';

describe('EARS structure and presentation agreement', () => {
  it('parses ubiquitous, event, state, optional, unwanted, and complex EARS clauses', () => {
    const ev = earsStructure('WHEN input arrives, THE reader SHALL parse it AND display sections.');
    expect(ev).not.toBeNull();
    expect(ev!.pattern).toBe('event');
    expect(ev!.trigger).toBe('input arrives');
    expect(ev!.system).toBe('reader');
    expect(ev!.modal).toBe('SHALL');
    expect(ev!.negated).toBe(false);
    expect(ev!.responseConjuncts).toEqual(['parse it', 'display sections']);

    const complex = earsStructure('WHILE active, WHEN error occurs, THE reader MUST NOT lose source.');
    expect(complex!.pattern).toBe('complex');
    expect(complex!.preconditions).toEqual(['active']);
    expect(complex!.negated).toBe(true);
    expect(complex!.modal).toBe('MUST');
  });

  it('agrees with extractEars presentation break offsets (property test)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('WHILE online, ', ''),
        fc.constantFrom('WHEN clicked, ', ''),
        fc.constantFrom('reader', 'tool', 'workspace'),
        fc.constantFrom('SHALL', 'MUST', 'SHOULD', 'MAY'),
        (pre, trig, sys, modal) => {
          const text = `${pre}${trig}THE ${sys} ${modal} respond.`;
          const ext = extractEars(text);
          const struct = earsStructure(text);
          expect(struct).not.toBeNull();
          expect(struct!.breaks).toEqual(ext.breaks);
          expect(struct!.system).toBe(sys);
          expect(struct!.modal).toBe(modal);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('Front-matter canonicalized diff', () => {
  it('treats reordered keys and equivalent ISO dates as unchanged, and diffs scalars/arrays/nested objects', () => {
    const base = '---\ntitle: Spec\nupdated: 2026-12-01\ntags: [a, b]\nmeta:\n  z: 1\n  a: 2\n---\n# Heading\n';
    const targetSame = '---\nmeta:\n  a: 2\n  z: 1\nupdated: 2026-12-01T00:00:00.000Z\ntitle: Spec\ntags: [a, b]\n---\n# Heading\n';
    const bData = parseYamlFrontmatter(extractFrontmatterBlock(base)!.raw);
    const tData = parseYamlFrontmatter(extractFrontmatterBlock(targetSame)!.raw);
    const sameDiff = computeFrontmatterDiff(bData, tData);
    expect(sameDiff.every((e) => e.status === 'unchanged')).toBe(true);

    const targetChanged = '---\ntitle: Spec v2\ntags: [a, c]\nextra: true\n---\n# Heading\n';
    const cData = parseYamlFrontmatter(extractFrontmatterBlock(targetChanged)!.raw);
    const changed = computeFrontmatterDiff(bData, cData);
    expect(changed.find((e) => e.key === 'title')?.status).toBe('modified');
    expect(changed.find((e) => e.key === 'tags')?.status).toBe('modified');
    expect(changed.find((e) => e.key === 'extra')?.status).toBe('added');
    expect(changed.find((e) => e.key === 'meta')?.status).toBe('removed');
  });
});

describe('OpenSpec and Markdown semantic diff', () => {
  it('classifies EARS modal weakening, strengthening, preconditions, response conjuncts, and prohibitions', () => {
    const base = `# Spec\n\n### Requirement: Mutual Exclusion [RING-MUTEX]\nWHILE running, THE ring SHALL prevent double entry.\n`;
    const weaker = `# Spec\n\n### Requirement: Mutual Exclusion [RING-MUTEX]\nWHILE running, THE ring SHOULD prevent double entry.\n`;
    const resWeak = diffMarkdownDocuments('openspec/specs/ring/spec.md', base, weaker);
    const req = resWeak.changes.find((c) => c.entity === 'requirement');
    expect(req?.verdict?.direction).toBe('weaker');
    expect(req?.evidence).toContain('property-weakened');

    const stronger = `# Spec\n\n### Requirement: Mutual Exclusion [RING-MUTEX]\nTHE ring SHALL prevent double entry AND log state.\n`;
    const resStrong = diffMarkdownDocuments('openspec/specs/ring/spec.md', base, stronger);
    const reqStrong = resStrong.changes.find((c) => c.entity === 'requirement');
    expect(reqStrong?.verdict?.direction).toBe('stronger');
  });

  it('satisfies identity, symmetry, and coverage invariants (property test)', () => {
    const arbSpec = fc.record({
      id: fc.constantFrom('REQ-ONE', 'REQ-TWO'),
      modal: fc.constantFrom('SHALL', 'SHOULD', 'MAY'),
      body: fc.constantFrom('preserve data', 'validate input', 'reject null'),
    }).map(({ id, modal, body }) => `# Spec\n\n### Requirement: Rule [${id}]\nTHE system ${modal} ${body}.\n`);

    fc.assert(
      fc.property(arbSpec, arbSpec, (a, b) => {
        // Identity
        expect(diffMarkdownDocuments('openspec/specs/a/spec.md', a, a).changes).toEqual([]);
        const ab = diffMarkdownDocuments('openspec/specs/a/spec.md', a, b);
        const ba = diffMarkdownDocuments('openspec/specs/a/spec.md', b, a);
        if (a !== b) {
          // Coverage: never hide an edit
          expect(ab.changes.length).toBeGreaterThan(0);
          expect(ba.changes.length).toBeGreaterThan(0);
        }
        // Symmetry of stronger <-> weaker on single requirement modal change
        const reqAB = ab.changes.find((c) => c.entity === 'requirement');
        const reqBA = ba.changes.find((c) => c.entity === 'requirement');
        if (reqAB?.verdict?.direction === 'stronger') expect(reqBA?.verdict?.direction).toBe('weaker');
        if (reqAB?.verdict?.direction === 'weaker') expect(reqBA?.verdict?.direction).toBe('stronger');
      }),
      { numRuns: 40 },
    );
  });

  it('metamorphic: whitespace/comment reflow produces reformatted, reordering sections produces moved, cross-file ID move is detected', () => {
    const a = '# Spec\n\n### Requirement: Alpha [SPEC-A]\nTHE tool SHALL work.\n\n### Requirement: Beta [SPEC-B]\nTHE tool SHALL log.\n';
    const reflow = '# Spec\n\n### Requirement: Alpha [SPEC-A]\n<!-- note -->\nTHE tool   SHALL   work.\n\n### Requirement: Beta [SPEC-B]\nTHE tool SHALL log.\n';
    const r1 = diffMarkdownDocuments('openspec/specs/x/spec.md', a, reflow);
    expect(r1.changes.every((c) => c.kind === 'reformatted')).toBe(true);

    const reordered = '# Spec\n\n### Requirement: Beta [SPEC-B]\nTHE tool SHALL log.\n\n### Requirement: Alpha [SPEC-A]\nTHE tool SHALL work.\n';
    const r2 = diffMarkdownDocuments('openspec/specs/x/spec.md', a, reordered);
    expect(r2.changes.some((c) => c.kind === 'moved')).toBe(true);

    // Cross-file [ID] move
    const d1 = diffMarkdownDocuments('openspec/specs/a/spec.md', '### Requirement: A [MOVE-ME]\nTHE x SHALL y.\n', '');
    const d2 = diffMarkdownDocuments('openspec/specs/b/spec.md', '', '### Requirement: A [MOVE-ME]\nTHE x SHALL y.\n');
    const resolved = resolveCrossFileRequirementMoves([d1, d2]);
    expect(resolved[0].changes.some((c) => c.key === 'MOVE-ME' && c.kind === 'moved')).toBe(true);
    expect(resolved[1].changes.some((c) => c.key === 'MOVE-ME' && c.kind === 'moved')).toBe(true);
  });

  it('uses plain Markdown diff preview mode for README.md and respects >=20% word-diff cutoff', () => {
    const res = diffMarkdownDocuments('README.md', '# Intro\nHello world.\n', '# Intro\nHello OpenSpec.\n');
    expect(res.differ).toBe('markdown');
    expect(res.changes.length).toBeGreaterThan(0);

    expect(computeInlineWordDiff('The quick brown fox jumps', 'The quick red fox jumps')).not.toBeNull();
    expect(computeInlineWordDiff('aaaaaaaaaaa', 'zzzzzzzzzzz')).toBeNull();
  });

  it('runs corpus tests on ../spec-check/openspec/specs documents with synthetic edits', () => {
    const specsRoot = '../spec-check/openspec/specs';
    if (!existsSync(specsRoot)) return;
    const dirs = readdirSync(specsRoot);
    let tested = 0;
    for (const dir of dirs) {
      const p = join(specsRoot, dir, 'spec.md');
      if (!existsSync(p)) continue;
      const src = readFileSync(p, 'utf8');
      expect(diffMarkdownDocuments(p, src, src).changes).toEqual([]);
      if (src.includes('SHALL')) {
        const weakened = src.replace('SHALL', 'SHOULD');
        const res = diffMarkdownDocuments(p, src, weakened);
        expect(res.changes.some((c) => c.evidence.includes('property-weakened'))).toBe(true);
        tested++;
      }
    }
    expect(tested).toBeGreaterThan(0);
  });
});
