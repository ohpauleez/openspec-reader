import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { OpenJmlRepoConfig, SolverObligationResult } from '../src/diff/types';

export const MAX_OBLIGATIONS_PER_RUN = 200;
const MAX_SOLVER_OUTPUT = 1024 * 1024;

export interface ActiveSolverController {
  cancel(): void;
}

/** Parse a Z3 `(get-model)` response into compact readable `name = value` assignments. */
export function formatZ3Counterexample(rawOutput: string): string {
  const pairs: string[] = [];
  // Match simple `(define-fun name () Sort value)` entries
  const defRe = /\(define-fun\s+([A-Za-z_][\w$]*)\s+\(\)\s+(?:Bool|Int|\(_\s+BitVec\s+\d+\)|[A-Za-z_][\w$]*)\s+([^)]+|\([^)]+\))\)/g;
  for (const m of rawOutput.matchAll(defRe)) {
    const name = m[1];
    let val = m[2].trim();
    // Convert SMT-LIB `(- 1)` -> `-1` and `#x00000001` / `#xffffffff` (signed 32-bit)
    const neg = /^\(\s*-\s+(\d+)\s*\)$/.exec(val);
    if (neg) val = `-${neg[1]}`;
    const hex = /^#x([0-9a-fA-F]+)$/.exec(val);
    if (hex) {
      const bits = hex[1].length * 4;
      let n = BigInt(`0x${hex[1]}`);
      const sign = 1n << BigInt(bits - 1);
      if (n >= sign) n -= 1n << BigInt(bits);
      val = n.toString();
    }
    pairs.push(`${name} = ${val}`);
    if (pairs.length >= 16) break;
  }
  return pairs.join(', ');
}

function killProcessGroup(child: ChildProcessWithoutNullStreams): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

/** Run Z3 on an SMT-LIB2 obligation with fixed args, no file access, bounded output, and cancellation. */
export function runZ3Obligation(
  z3Path: string,
  z3Version: string,
  obligation: {
    readonly id: string;
    readonly path: string;
    readonly owner: string;
    readonly kind: SolverObligationResult['kind'];
    readonly direction: SolverObligationResult['direction'];
    readonly smtlib: string;
    readonly assumptions: readonly string[];
  },
  options: { readonly timeoutSec?: number; readonly memoryMb?: number; readonly signal?: AbortSignal } = {},
): Promise<SolverObligationResult> {
  const timeoutSec = Math.max(1, Math.min(120, Math.floor(options.timeoutSec ?? 5)));
  const memoryMb = Math.max(64, Math.min(2048, Math.floor(options.memoryMb ?? 512)));

  return new Promise((resolveResult) => {
    const child = spawn(z3Path, ['-in', '-smt2', `-T:${timeoutSec}`, `-memory:${memoryMb}`], {
      stdio: 'pipe',
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (res: SolverObligationResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveResult(res);
    };

    const onAbort = (): void => {
      killProcessGroup(child);
      finish({
        id: obligation.id, path: obligation.path, owner: obligation.owner,
        kind: obligation.kind, direction: obligation.direction,
        status: 'unknown', backend: 'smt', toolVersion: z3Version,
        smtlib: obligation.smtlib, assumptions: obligation.assumptions, reason: 'cancelled',
      });
    };
    options.signal?.addEventListener('abort', onAbort);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, (timeoutSec + 2) * 1000);

    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_SOLVER_OUTPUT) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_SOLVER_OUTPUT) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      finish({
        id: obligation.id, path: obligation.path, owner: obligation.owner,
        kind: obligation.kind, direction: obligation.direction,
        status: 'unknown', backend: 'smt', toolVersion: z3Version,
        smtlib: obligation.smtlib, rawOutput: String(err),
        assumptions: obligation.assumptions, reason: String(err),
      });
    });
    child.on('close', () => {
      const firstLine = stdout.trim().split('\n')[0]?.trim() ?? '';
      if (timedOut || firstLine === 'timeout') {
        finish({
          id: obligation.id, path: obligation.path, owner: obligation.owner,
          kind: obligation.kind, direction: obligation.direction,
          status: 'unknown', backend: 'smt', toolVersion: z3Version,
          smtlib: obligation.smtlib, rawOutput: (stdout + stderr).slice(0, 8192),
          assumptions: obligation.assumptions, reason: `timeout (${timeoutSec}s)`,
        });
        return;
      }
      if (firstLine === 'unsat') {
        finish({
          id: obligation.id, path: obligation.path, owner: obligation.owner,
          kind: obligation.kind, direction: obligation.direction,
          status: 'proved', backend: 'smt', toolVersion: z3Version,
          smtlib: obligation.smtlib, rawOutput: stdout.slice(0, 8192),
          assumptions: obligation.assumptions,
        });
        return;
      }
      if (firstLine === 'sat') {
        const ce = formatZ3Counterexample(stdout);
        finish({
          id: obligation.id, path: obligation.path, owner: obligation.owner,
          kind: obligation.kind, direction: obligation.direction,
          status: 'refuted', backend: 'smt', toolVersion: z3Version,
          counterexample: ce || 'counterexample found (see raw model)',
          smtlib: obligation.smtlib, rawOutput: stdout.slice(0, 8192),
          assumptions: obligation.assumptions,
        });
        return;
      }
      finish({
        id: obligation.id, path: obligation.path, owner: obligation.owner,
        kind: obligation.kind, direction: obligation.direction,
        status: 'unknown', backend: 'smt', toolVersion: z3Version,
        smtlib: obligation.smtlib, rawOutput: (stdout + '\n' + stderr).trim().slice(0, 8192),
        assumptions: obligation.assumptions, reason: firstLine || 'solver returned unknown',
      });
    });

    child.stdin.end(obligation.smtlib);
  });
}

/** Validate a relative OpenJML path option stays inside repoRoot. */
function safeSubpath(repoRoot: string, sub: string): string | null {
  if (!sub || sub.startsWith('/') || sub.includes('\0') || sub.split('/').includes('..')) return null;
  const full = resolve(repoRoot, sub);
  const rel = relative(repoRoot, full);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) return null;
  return full;
}

/**
 * Generate the delegation-harness methods inside a temporary copy of the target Java class:
 *   /*@ <calleeSpec> @*\/ private R __osr_target_m(P p) { throw new IllegalStateException(); }
 *   /*@ <callerSpec> @*\/ private R __osr_refines_m(P p) { return __osr_target_m(p); }
 */
export function buildOpenJmlDelegationSource(
  targetJavaSource: string,
  methodName: string,
  returnType: string,
  paramsDecl: string,
  argNames: string,
  callerSpec: string,
  calleeSpec: string,
): string {
  const lastBrace = targetJavaSource.lastIndexOf('}');
  if (lastBrace < 0) return targetJavaSource;
  const isVoid = returnType.trim() === 'void';
  const safeName = methodName.replace(/[^A-Za-z0-9_]/g, '_');
  const helper = [
    '',
    `  /*@ ${calleeSpec} @*/`,
    `  private ${returnType} __osr_target_${safeName}(${paramsDecl}) { throw new IllegalStateException(); }`,
    `  /*@ ${callerSpec} @*/`,
    `  private ${returnType} __osr_refines_${safeName}(${paramsDecl}) { ${isVoid ? '' : 'return '}__osr_target_${safeName}(${argNames}); }`,
    '',
  ].join('\n');
  return targetJavaSource.slice(0, lastBrace) + helper + targetJavaSource.slice(lastBrace);
}

/** Run OpenJML ESC on a temporary copy of the target class (never modifies repository files). */
export async function runOpenJmlObligation(
  openjmlPath: string,
  openjmlVersion: string,
  repoRoot: string,
  repoConfig: OpenJmlRepoConfig,
  obligation: {
    readonly id: string;
    readonly path: string;
    readonly owner: string;
    readonly kind: SolverObligationResult['kind'];
    readonly direction: SolverObligationResult['direction'];
    readonly javaSource: string;
    readonly verifyMethod: string;
    readonly siblingJml?: { readonly filename: string; readonly source: string };
  },
  signal?: AbortSignal,
): Promise<SolverObligationResult> {
  const workDir = await mkdtemp(join(tmpdir(), 'openspec-openjml-'));
  const assumptions = ['checked under target class invariants', `arithmetic: ${repoConfig.arithmetic}`, `nullness: ${repoConfig.nullness}`];
  try {
    const targetFile = join(workDir, obligation.path.split('/').pop() || 'Target.java');
    await mkdir(dirname(targetFile), { recursive: true });
    await writeFile(targetFile, obligation.javaSource, 'utf8');
    if (obligation.siblingJml) {
      await writeFile(join(workDir, obligation.siblingJml.filename), obligation.siblingJml.source, 'utf8');
    }

    const args: string[] = [
      '--esc',
      `--method=${obligation.verifyMethod}`,
      `--timeout=${Math.max(1, Math.min(120, repoConfig.timeoutSec))}`,
      `--arithmetic-failure=${repoConfig.arithmetic === 'safe' ? 'quiet' : 'quiet'}`,
      `--code-math=${repoConfig.arithmetic}`,
      `--spec-math=${repoConfig.arithmetic}`,
      repoConfig.nullness === 'nullable' ? '--nullable-by-default' : '--nonnull-by-default',
      '--counterexample',
    ];

    const cp = safeSubpath(repoRoot, repoConfig.classPath);
    if (cp) args.push('--classpath', cp);
    const sp = safeSubpath(repoRoot, repoConfig.specPath);
    if (sp) args.push('--specs-path', `${workDir}:${sp}`);
    else args.push('--specs-path', workDir);
    args.push(targetFile);

    const { code, stdout, stderr, timedOut, cancelled } = await new Promise<{
      code: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean;
    }>((resolveRun) => {
      const child = spawn(openjmlPath, args, {
        cwd: workDir,
        stdio: 'pipe',
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      let out = '';
      let err = '';
      let done = false;
      let to = false;
      let canc = false;

      const finish = (exitCode: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolveRun({ code: exitCode, stdout: out, stderr: err, timedOut: to, cancelled: canc });
      };
      const onAbort = (): void => { canc = true; killProcessGroup(child); finish(null); };
      signal?.addEventListener('abort', onAbort);
      const timer = setTimeout(() => { to = true; killProcessGroup(child); }, (repoConfig.timeoutSec + 10) * 1000);

      child.stdout.on('data', (d: Buffer) => { if (out.length < MAX_SOLVER_OUTPUT) out += d.toString('utf8'); });
      child.stderr.on('data', (d: Buffer) => { if (err.length < MAX_SOLVER_OUTPUT) err += d.toString('utf8'); });
      child.on('error', (e) => { err += String(e); finish(-1); });
      child.on('close', (exitCode) => finish(exitCode));
    });

    const combined = `${stdout}\n${stderr}`.trim();
    if (cancelled) {
      return { id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction, status: 'unknown', backend: 'openjml', toolVersion: openjmlVersion, rawOutput: combined.slice(0, 8192), assumptions, reason: 'cancelled' };
    }
    if (timedOut || /timed out|timeout/i.test(combined)) {
      return { id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction, status: 'unknown', backend: 'openjml', toolVersion: openjmlVersion, rawOutput: combined.slice(0, 8192), assumptions, reason: `timeout (${repoConfig.timeoutSec}s)` };
    }
    if (/cannot find symbol|incompatible types|error:/i.test(combined) && !/verify:/i.test(combined)) {
      return { id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction, status: 'unsupported', backend: 'openjml', toolVersion: openjmlVersion, rawOutput: combined.slice(0, 8192), assumptions, reason: 'unsupported (vocabulary changed or target does not compile)' };
    }
    if (/verify:|warning:|Precondition|Postcondition|Assignable|Assertion|Invariant/i.test(combined) && code !== 0) {
      const failingLine = combined.split('\n').find((l) => /verify:|Precondition|Postcondition|Assignable|Assertion|Invariant/i.test(l));
      return {
        id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction,
        status: 'refuted', backend: 'openjml', toolVersion: openjmlVersion,
        failingClause: failingLine?.trim(), counterexample: combined.slice(0, 1000),
        rawOutput: combined.slice(0, 8192), assumptions,
      };
    }
    if (code === 0) {
      return { id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction, status: 'proved', backend: 'openjml', toolVersion: openjmlVersion, rawOutput: combined.slice(0, 8192), assumptions };
    }
    return { id: obligation.id, path: obligation.path, owner: obligation.owner, kind: obligation.kind, direction: obligation.direction, status: 'unknown', backend: 'openjml', toolVersion: openjmlVersion, rawOutput: combined.slice(0, 8192), assumptions, reason: `exit code ${code}` };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
