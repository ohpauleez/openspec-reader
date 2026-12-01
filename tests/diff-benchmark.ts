import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectChanges } from '../native/git';
import { diffFileContent } from '../src/diff/diff-worker';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

async function runBenchmark(fileCount: number): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `osr-bench-${fileCount}-`));
  try {
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.email', 'bench@example.com');
    git(dir, 'config', 'user.name', 'Bench');

    await mkdir(join(dir, 'openspec/specs/bench'), { recursive: true });
    await mkdir(join(dir, 'src'), { recursive: true });

    for (let i = 0; i < fileCount; i++) {
      const mod = i % 3;
      if (mod === 0) {
        await writeFile(join(dir, `openspec/specs/bench/s${i}.md`), `# Spec ${i}\n\n### Requirement: R${i} [REQ-${i}]\nTHE system SHALL handle ${i}.\n`, 'utf8');
      } else if (mod === 1) {
        await writeFile(join(dir, `src/C${i}.java`), `class C${i} {\n  //@ requires x > 0;\n  int f(int x) { return x + ${i}; }\n}\n`, 'utf8');
      } else {
        await writeFile(join(dir, `src/m${i}.als`), `sig Node${i} { next: lone Node${i} }\ncheck P${i} { some Node${i} } for 4\n`, 'utf8');
      }
    }
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');

    // Mutate all files
    for (let i = 0; i < fileCount; i++) {
      const mod = i % 3;
      if (mod === 0) {
        await writeFile(join(dir, `openspec/specs/bench/s${i}.md`), `# Spec ${i}\n\n### Requirement: R${i} [REQ-${i}]\nTHE system SHOULD handle ${i}.\n`, 'utf8');
      } else if (mod === 1) {
        await writeFile(join(dir, `src/C${i}.java`), `class C${i} {\n  //@ requires x > 0 && x < 100;\n  int f(int x) { return x + ${i + 1}; }\n}\n`, 'utf8');
      } else {
        await writeFile(join(dir, `src/m${i}.als`), `sig Node${i} { next: set Node${i} }\ncheck P${i} { some Node${i} } for 3\n`, 'utf8');
      }
    }

    const t0 = performance.now();
    const cs = await collectChanges(dir, { inlineText: true });
    const captureMs = Math.round(performance.now() - t0);

    const t1 = performance.now();
    let totalChanges = 0;
    for (const f of cs.files) {
      const res = diffFileContent(f.path, f.base?.text, f.target?.text);
      totalChanges += res.changes.length;
    }
    const diffMs = Math.round(performance.now() - t1);

    console.log(`[bench ${fileCount} files] capture: ${captureMs} ms, semantic diff: ${diffMs} ms, changes: ${totalChanges}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await runBenchmark(100);
await runBenchmark(1000);
