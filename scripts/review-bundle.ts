import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { LocalDiffEngine } from '../native/diff-engine';
import { collectChanges, grepRepo, locateRepo } from '../native/git';
import { runZ3Obligation } from '../native/solvers';
import { diffFileContent } from '../src/diff/diff-worker';
import { buildChangeOverview, buildSemanticChangesExport } from '../src/diff/overview';
import { buildContractSmtObligations } from '../src/diff/smt-translator';
import { CANONICAL_ID_RE, DEFAULT_TRACE_CONFIG, extractTracesFromFile } from '../src/diff/traceability';
import { MAX_BUNDLE_BYTES, validateChangeSet } from '../src/diff/types';
import type { AlloyCommandOutcomeDiff, AlloySemanticVerdict, ChangeSet, PrecomputedAnalyses, SolverObligationResult, TraceIndex, TraceReference } from '../src/diff/types';
import { parseJavaDocument } from '../src/java-document';
import { parseJmlContract } from '../src/jml';

function option(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function multiOption(name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === name) {
      for (let j = i + 1; j < process.argv.length && !process.argv[j].startsWith('--'); j++) {
        values.push(process.argv[j]);
      }
    }
  }
  return values;
}

const repoArg = option('--repo') ?? '.';
const outArg = option('--out') ?? 'openspec-review.json';
const summaryOutArg = option('--summary-out');
const pathGlobs = multiOption('--paths');
const alloyJar = option('--alloy-jar');
const z3Path = option('--z3');

async function buildTraceIndex(repoRoot: string, changeSet: ChangeSet): Promise<TraceIndex> {
  // Gather canonical IDs from changed Markdown specs
  const ids = new Set<string>();
  for (const file of changeSet.files) {
    if (file.generated || file.binary || !file.path.toLowerCase().endsWith('.md')) continue;
    for (const side of [file.base?.text, file.target?.text]) {
      if (!side) continue;
      for (const m of side.matchAll(/\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\]/g)) {
        if (CANONICAL_ID_RE.test(m[1])) ids.add(m[1]);
      }
    }
  }
  if (!ids.size) return { references: [], config: DEFAULT_TRACE_CONFIG };

  const grepRes = await grepRepo(repoRoot, Array.from(ids));
  const candidatePaths = Array.from(new Set(grepRes.hits.map((h) => h.path))).slice(0, 500);
  const references: TraceReference[] = [];
  for (const relPath of candidatePaths) {
    try {
      const content = await readFile(resolve(repoRoot, relPath), 'utf8');
      for (const ref of extractTracesFromFile(content, relPath, DEFAULT_TRACE_CONFIG)) {
        if (ids.has(ref.id)) references.push(ref);
      }
    } catch {
      /* ignore deleted/unreadable candidate */
    }
  }
  return { references, truncated: grepRes.truncated, config: DEFAULT_TRACE_CONFIG };
}

async function precomputeAnalyses(repoRoot: string, changeSet: ChangeSet): Promise<PrecomputedAnalyses | undefined> {
  const alloyResults: Record<string, { outcomes?: AlloyCommandOutcomeDiff[]; verdicts?: AlloySemanticVerdict[] }> = {};
  const solverResults: SolverObligationResult[] = [];

  if (alloyJar) {
    const engine = new LocalDiffEngine({
      jarPath: resolve(alloyJar),
      projectRoot: repoRoot,
      bridgeSource: resolve('native/AlloyBridge.java'),
      diffBridgeSource: resolve('native/AlloyDiffBridge.java'),
      cacheDir: resolve('native/build/classes'),
    });
    try {
      for (const file of changeSet.files) {
        if (file.generated || file.binary || !file.path.toLowerCase().endsWith('.als')) continue;
        if (file.status !== 'modified' && file.status !== 'renamed') continue;
        try {
          await engine.load({ repoRoot, path: file.path });
          const outcomesRes = await engine.action('diff.outcomes', {});
          const modelRes = await engine.action('diff.run', { tier: 'auto', mode: 'both', level: 'model', vocabulary: 'closed' });
          alloyResults[file.path] = {
            outcomes: Array.isArray(outcomesRes.outcomes) ? (outcomesRes.outcomes as AlloyCommandOutcomeDiff[]) : [],
            verdicts: [
              {
                level: 'model',
                tier: (modelRes.tier === 'B' || modelRes.tier === 'C' ? modelRes.tier : 'C'),
                vocabulary: 'closed',
                baseOnly: (modelRes.baseOnly as AlloySemanticVerdict['baseOnly']) ?? 'unknown',
                targetOnly: (modelRes.targetOnly as AlloySemanticVerdict['targetOnly']) ?? 'unknown',
                direction: (modelRes.direction as AlloySemanticVerdict['direction']) ?? 'unknown',
                scope: String(modelRes.scope ?? 'for 4'),
                ...(typeof modelRes.witnessXml === 'string' ? { witnessXml: modelRes.witnessXml } : {}),
              },
            ],
          };
        } catch {
          /* isolate per-file Alloy error */
        }
      }
    } finally {
      await engine.cancel('CLI bundle complete');
    }
  }

  if (z3Path) {
    for (const file of changeSet.files) {
      if (file.generated || file.binary || (!file.path.endsWith('.java') && !file.path.endsWith('.jml'))) continue;
      if (!file.base?.text || !file.target?.text) continue;
      const bDoc = parseJavaDocument(file.base.text, `file:///${file.path}`);
      const tDoc = parseJavaDocument(file.target.text, `file:///${file.path}`);
      for (const td of tDoc.declarations) {
        if (td.kind !== 'method' && td.kind !== 'constructor') continue;
        const bd = bDoc.declarations.find((d) => d.kind === td.kind && d.qualifiedName === td.qualifiedName);
        if (!bd) continue;
        const bBlocks = bDoc.blocks.filter((b) => b.kind === 'jml' && bDoc.blockOwners.get(b.from)?.qualifiedName === bd.qualifiedName);
        const tBlocks = tDoc.blocks.filter((b) => b.kind === 'jml' && tDoc.blockOwners.get(b.from)?.qualifiedName === td.qualifiedName);
        if (!bBlocks.length && !tBlocks.length) continue;
        const bc = parseJmlContract(bBlocks.map((b) => b.body));
        const tc = parseJmlContract(tBlocks.map((b) => b.body));
        if (!bc.cases.length && !tc.cases.length) continue;
        const obs = buildContractSmtObligations(bc.cases, tc.cases, { arithmetic: tc.mathMode ?? 'bigint' });
        if (obs.preForward.ok) {
          solverResults.push(await runZ3Obligation(resolve(z3Path), 'z3', {
            id: `${file.path}:${td.qualifiedName}:pre:fwd`,
            path: file.path, owner: td.qualifiedName, kind: 'pre', direction: 'forward',
            smtlib: obs.preForward.smtlib, assumptions: obs.preForward.assumptions,
          }));
        }
        if (obs.postForward.ok) {
          solverResults.push(await runZ3Obligation(resolve(z3Path), 'z3', {
            id: `${file.path}:${td.qualifiedName}:post:fwd`,
            path: file.path, owner: td.qualifiedName, kind: 'post', direction: 'forward',
            smtlib: obs.postForward.smtlib, assumptions: obs.postForward.assumptions,
          }));
        }
      }
    }
  }

  if (!Object.keys(alloyResults).length && !solverResults.length) return undefined;
  return {
    ...(Object.keys(alloyResults).length ? { alloy: alloyResults } : {}),
    ...(solverResults.length ? { solvers: solverResults } : {}),
  };
}

export async function generateReviewBundle(repoDir: string, outPath: string, opts: { pathGlobs?: string[]; summaryOut?: string } = {}): Promise<ChangeSet> {
  const loc = await locateRepo(repoDir);
  const raw = await collectChanges(loc.root, {
    inlineText: true,
    pathGlobs: opts.pathGlobs?.length ? opts.pathGlobs : undefined,
    maxInlineBytes: 20 * 1024 * 1024,
  });
  const traces = await buildTraceIndex(loc.root, raw);
  const analyses = await precomputeAnalyses(loc.root, raw);
  const combined: ChangeSet = {
    ...raw,
    traces,
    ...(analyses ? { analyses } : {}),
  };
  const validated = validateChangeSet(combined);
  if (!validated) throw new Error('Generated review bundle failed schema validation');
  const serialized = JSON.stringify(validated, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BUNDLE_BYTES) {
    throw new Error(`Bundle exceeds maximum ${MAX_BUNDLE_BYTES} byte limit; narrow scope with --paths`);
  }
  await writeFile(resolve(outPath), serialized, 'utf8');

  if (opts.summaryOut) {
    const diffs = validated.files
      .filter((f) => !f.generated && !f.binary && !f.submodule)
      .map((f) => diffFileContent(f.path, f.base?.text, f.target?.text));
    const { overview, enrichedDiffs } = buildChangeOverview(validated, diffs);
    const summary = buildSemanticChangesExport(validated, enrichedDiffs, overview);
    await writeFile(resolve(opts.summaryOut), JSON.stringify(summary, null, 2), 'utf8');
  }
  return validated;
}

// Run as CLI entrypoint when invoked directly
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const bundle = await generateReviewBundle(repoArg, outArg, { pathGlobs, summaryOut: summaryOutArg });
  console.log(`Wrote openspec-review bundle (${bundle.files.length} files, HEAD ${bundle.repository.head.slice(0, 7) || 'unborn'}) to ${outArg}`);
}
