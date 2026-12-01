import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { LocalDiffEngine } from './diff-engine';
import { LocalEngine } from './engine';
import type { EngineConfig } from './engine';
import { GitWatcher, collectChanges, grepRepo, locateRepo, readFileChunk } from './git';
import { MAX_OBLIGATIONS_PER_RUN, runOpenJmlObligation, runZ3Obligation } from './solvers';
import { validateOpenJmlRepoConfig } from '../src/review/storage-model';
import type { Side, SolverObligationResult } from '../src/diff/types';
import { NativeFrames, nativeFrame } from './protocol';

export interface HostConfig extends EngineConfig {
  readonly openjmlPath?: string;
  readonly openjmlVersion?: string;
  readonly z3Path?: string;
  readonly z3Version?: string;
}

const index = process.argv.indexOf('--config');
const configPath = index >= 0 ? resolve(process.argv[index + 1]) : resolve('native/config.json');
let configuration: Partial<HostConfig> = {};
try {
  configuration = JSON.parse(await readFile(configPath, 'utf8')) as Partial<HostConfig>;
} catch {
  /* empty defaults allow connection/setup */
}
const config: HostConfig = {
  ...configuration,
  bridgeSource: configuration.bridgeSource ?? resolve(dirname(configPath), '../AlloyBridge.java'),
  cacheDir: configuration.cacheDir ?? resolve(dirname(configPath), 'cache'),
};

const engine = new LocalEngine(config);
const diffEngine = new LocalDiffEngine({
  ...config,
  diffBridgeSource: resolve(dirname(config.bridgeSource), 'AlloyDiffBridge.java'),
});
const frames = new NativeFrames();
let engineBusy = false;
let solverAbort: AbortController | null = null;
let activeRepoRoot = config.projectRoot ?? '';
const watcher = new GitWatcher((event) => {
  sendEvent(event);
});

/** stdout contains only Firefox frames; diagnostics go to stderr. */
function send(value: unknown, id: string): void {
  try {
    process.stdout.write(nativeFrame(value));
  } catch (error) {
    process.stdout.write(nativeFrame({ id, ok: false, error: String(error), code: 'limit' }));
  }
}

/** Host-initiated events have an `event` field and no request `id`. */
function sendEvent(event: Record<string, unknown>): void {
  try {
    process.stdout.write(nativeFrame(event));
  } catch (error) {
    console.error('Failed to send host event:', error);
  }
}

function capabilities(): string[] {
  const caps = ['git', 'load', 'run', 'next', 'fork', 'evaluate', 'cancel'];
  if (config.jarPath) caps.push('alloy');
  if (config.openjmlPath) caps.push('openjml');
  if (config.z3Path) caps.push('smt');
  return caps;
}

/** Git requests run independently of the Alloy/solver busy lock so reads and watch never wait on a solve. */
async function handleGit(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (action === 'git.locate') {
    const rawPath = typeof payload.path === 'string' ? payload.path : activeRepoRoot;
    if (!rawPath) throw new Error('Specify a repository or file path');
    const loc = await locateRepo(rawPath);
    activeRepoRoot = loc.root;
    return { root: loc.root, head: loc.head, branch: loc.branch, detached: loc.detached, name: loc.name, ...(loc.relPath ? { relPath: loc.relPath } : {}) };
  }
  const repoRoot = typeof payload.repoRoot === 'string' && payload.repoRoot ? payload.repoRoot : activeRepoRoot;
  if (!repoRoot) throw new Error('Locate a git repository first');
  if (action === 'git.changes') {
    const changeSet = await collectChanges(repoRoot, { inlineText: false });
    return { changeSet };
  }
  if (action === 'git.read') {
    const side = payload.side === 'base' || payload.side === 'target' ? (payload.side as Side) : null;
    const relPath = typeof payload.path === 'string' ? payload.path : '';
    const offset = typeof payload.offset === 'number' ? payload.offset : 0;
    const expectedSha256 = typeof payload.expectedSha256 === 'string' ? payload.expectedSha256 : undefined;
    if (!side || !relPath) throw new Error('git.read requires side and path');
    return (await readFileChunk(repoRoot, side, relPath, offset, expectedSha256)) as unknown as Record<string, unknown>;
  }
  if (action === 'git.grep') {
    const ids = Array.isArray(payload.ids) ? payload.ids.filter((x): x is string => typeof x === 'string') : [];
    return await grepRepo(repoRoot, ids);
  }
  if (action === 'git.watch') {
    await watcher.start(repoRoot);
    return { watching: true };
  }
  if (action === 'git.unwatch') {
    watcher.stop();
    return { watching: false };
  }
  throw new Error(`Unsupported git action: ${action}`);
}

async function handleSolvers(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  solverAbort?.abort();
  const controller = new AbortController();
  solverAbort = controller;
  try {
    if (action === 'smt.check') {
      if (!config.z3Path) throw new Error('Z3 is not configured; install with npm run native:install -- --z3 /path/to/z3');
      const list = Array.isArray(payload.obligations) ? payload.obligations.slice(0, MAX_OBLIGATIONS_PER_RUN) : [];
      const timeoutSec = typeof payload.timeoutSec === 'number' ? payload.timeoutSec : 5;
      const results: SolverObligationResult[] = [];
      for (const item of list) {
        if (controller.signal.aborted) break;
        if (!item || typeof item !== 'object') continue;
        const ob = item as Record<string, unknown>;
        const res = await runZ3Obligation(
          config.z3Path,
          config.z3Version ?? '',
          {
            id: String(ob.id ?? ''),
            path: String(ob.path ?? ''),
            owner: String(ob.owner ?? ''),
            kind: (String(ob.kind ?? 'pre') as SolverObligationResult['kind']),
            direction: (String(ob.direction ?? 'forward') as SolverObligationResult['direction']),
            smtlib: String(ob.smtlib ?? ''),
            assumptions: Array.isArray(ob.assumptions) ? ob.assumptions.map(String) : [],
          },
          { timeoutSec, signal: controller.signal },
        );
        results.push(res);
      }
      return { results };
    }
    if (action === 'openjml.check') {
      if (!config.openjmlPath) throw new Error('OpenJML is not configured; install with npm run native:install -- --openjml /path/to/openjml');
      const repoRoot = typeof payload.repoRoot === 'string' && payload.repoRoot ? payload.repoRoot : activeRepoRoot;
      if (!repoRoot) throw new Error('Locate a git repository first');
      const repoCfg = validateOpenJmlRepoConfig(payload.repoConfig);
      const list = Array.isArray(payload.obligations) ? payload.obligations.slice(0, MAX_OBLIGATIONS_PER_RUN) : [];
      const results: SolverObligationResult[] = [];
      for (const item of list) {
        if (controller.signal.aborted) break;
        if (!item || typeof item !== 'object') continue;
        const ob = item as Record<string, unknown>;
        const sibling = ob.siblingJml && typeof ob.siblingJml === 'object'
          ? { filename: String((ob.siblingJml as Record<string, unknown>).filename ?? ''), source: String((ob.siblingJml as Record<string, unknown>).source ?? '') }
          : undefined;
        const res = await runOpenJmlObligation(
          config.openjmlPath,
          config.openjmlVersion ?? '',
          repoRoot,
          repoCfg,
          {
            id: String(ob.id ?? ''),
            path: String(ob.path ?? ''),
            owner: String(ob.owner ?? ''),
            kind: (String(ob.kind ?? 'pre') as SolverObligationResult['kind']),
            direction: (String(ob.direction ?? 'forward') as SolverObligationResult['direction']),
            javaSource: String(ob.javaSource ?? ''),
            verifyMethod: String(ob.verifyMethod ?? ''),
            ...(sibling?.filename ? { siblingJml: sibling } : {}),
          },
          controller.signal,
        );
        results.push(res);
      }
      return { results };
    }
    throw new Error(`Unsupported solver action: ${action}`);
  } finally {
    if (solverAbort === controller) solverAbort = null;
  }
}

/** Each connected native host is a separate workspace; cancel and git remain available during a solve. */
async function handle(value: unknown): Promise<void> {
  if (!value || typeof value !== 'object') return;
  const request = value as Record<string, unknown>;
  if (typeof request.id !== 'string' || typeof request.action !== 'string') return;
  const id = request.id;
  const payload = request.payload && typeof request.payload === 'object' ? (request.payload as Record<string, unknown>) : {};

  if (request.action === 'cancel') {
    solverAbort?.abort();
    await Promise.all([engine.cancel(), diffEngine.cancel()]);
    send({ id, ok: true, data: { cancelled: true } }, id);
    return;
  }
  if (request.action === 'hello') {
    send(
      {
        id,
        ok: true,
        data: {
          protocolVersion: 1,
          jarPath: config.jarPath ?? '',
          openjmlPath: config.openjmlPath ?? '',
          openjmlVersion: config.openjmlVersion ?? '',
          z3Path: config.z3Path ?? '',
          z3Version: config.z3Version ?? '',
          projectRoot: config.projectRoot ?? '',
          capabilities: capabilities(),
        },
      },
      id,
    );
    return;
  }
  if (request.action.startsWith('git.')) {
    try {
      const data = await handleGit(request.action, payload);
      send({ id, ok: true, data }, id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send({ id, ok: false, error: message, code: 'error' }, id);
    }
    return;
  }

  if (engineBusy) {
    send({ id, ok: false, error: 'Analysis is busy', code: 'busy' }, id);
    return;
  }
  engineBusy = true;
  try {
    let data: Record<string, unknown>;
    if (request.action === 'diff.load') data = await diffEngine.load(payload);
    else if (request.action.startsWith('diff.')) data = await diffEngine.action(request.action, payload);
    else if (request.action === 'smt.check' || request.action === 'openjml.check') data = await handleSolvers(request.action, payload);
    else if (request.action === 'load') data = await engine.load(payload);
    else data = await engine.action(request.action, payload);
    send({ id, ok: true, data }, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /timed out/i.test(message) ? 'timeout' : /cancel/i.test(message) ? 'cancelled' : 'error';
    if (request.action === 'load') await engine.cancel(message);
    if (request.action === 'diff.load') await diffEngine.cancel(message);
    send(
      {
        id,
        ok: false,
        error: message,
        code,
        location: error && typeof error === 'object' && 'location' in error ? error.location : undefined,
      },
      id,
    );
  } finally {
    engineBusy = false;
  }
}

function cleanup(reason: string): Promise<void> {
  watcher.stop();
  solverAbort?.abort();
  return Promise.all([engine.cancel(reason), diffEngine.cancel(reason)]).then(() => undefined);
}

process.stdin.on('data', (chunk: Buffer) => {
  try {
    for (const message of frames.push(chunk)) void handle(message);
  } catch (error) {
    console.error(error);
    void cleanup('Invalid native frame').finally(() => process.exit(1));
  }
});
process.stdin.on('end', () => {
  void cleanup('Disconnected').finally(() => process.exit(0));
});
process.on('SIGTERM', () => {
  void cleanup('Disconnected').finally(() => process.exit(0));
});
