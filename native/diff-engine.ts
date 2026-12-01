import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { isAlloyModelFile } from '../src/alloy-viz/model-files';
import { collectChanges, readFileChunk, validateRepoRelativePath } from './git';
import type { EngineConfig } from './engine';

const execute = promisify(execFile);

interface Pending {
  readonly id: string;
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Manages the clean-room Alloy 6 semantic diff JVM (`AlloyDiffBridge.java`) with local base/target snapshots. */
export class LocalDiffEngine {
  private worker: ChildProcessWithoutNullStreams | null = null;
  private pending: Pending | null = null;
  private directory = '';
  private output = '';
  private stderr = '';
  private serial = 0;
  private revision = 0;
  private decoder = new StringDecoder('utf8');
  private compilation: AbortController | null = null;
  private provenance: Record<string, unknown> = {};

  constructor(private readonly config: EngineConfig & { readonly diffBridgeSource?: string }) {}

  /** Build local base (HEAD) and target (working tree) snapshots in a temporary directory and load AlloyDiffBridge. */
  async load(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.cancel('Diff model replaced');
    const revision = this.revision;
    const jar = resolve(String(payload.jarPath || this.config.jarPath || ''));
    if (!/\.jar$/i.test(jar)) throw new Error('Select an existing Alloy 6 JAR');
    await access(jar);

    const diffBridgeSource = this.config.diffBridgeSource ?? resolve(dirname(this.config.bridgeSource), 'AlloyDiffBridge.java');
    await access(diffBridgeSource);

    const directory = await mkdtemp(join(tmpdir(), 'openspec-alloy-diff-'));
    this.directory = directory;
    const baseDir = join(directory, 'base');
    const targetDir = join(directory, 'target');
    await mkdir(baseDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    let baseRoot: string;
    let targetRoot: string;
    let baseBundleHash = '';
    let targetBundleHash = '';

    if (typeof payload.baseSource === 'string' && typeof payload.targetSource === 'string') {
      // Explicit source mode (e.g., extracted fences or unit tests)
      const filename = typeof payload.filename === 'string' && isAlloyModelFile(payload.filename) ? payload.filename : 'model.als';
      baseRoot = join(baseDir, filename);
      targetRoot = join(targetDir, filename);
      await mkdir(dirname(baseRoot), { recursive: true });
      await mkdir(dirname(targetRoot), { recursive: true });
      await writeFile(baseRoot, payload.baseSource, 'utf8');
      await writeFile(targetRoot, payload.targetSource, 'utf8');
      baseBundleHash = sha256(payload.baseSource);
      targetBundleHash = sha256(payload.targetSource);
    } else {
      // Repository snapshot mode: working tree snapshot + overlay HEAD changes for base
      const repoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot : this.config.projectRoot ?? '';
      const relPath = typeof payload.path === 'string' ? validateRepoRelativePath(payload.path) : '';
      if (!repoRoot || !relPath) throw new Error('diff.load requires repoRoot and path, or explicit baseSource and targetSource');
      const rootReal = await realpath(repoRoot);

      // 1. Snapshot working-tree Alloy/Markdown model files
      const targetFiles = new Map<string, string>();
      await snapshotAlloyFiles(rootReal, '', targetFiles);
      await this.checkRevision(revision, directory);

      // 2. Construct base snapshot from working tree + git changes
      const baseFiles = new Map<string, string>(targetFiles);
      const changes = await collectChanges(rootReal, { inlineText: false });
      for (const file of changes.files) {
        if (!isAlloyModelFile(file.path) && !(file.oldPath && isAlloyModelFile(file.oldPath))) continue;
        if (file.status === 'added' || file.status === 'untracked') {
          baseFiles.delete(file.path);
        } else if (file.status === 'deleted') {
          const baseRead = await readAllSide(rootReal, 'base', file.path);
          baseFiles.set(file.path, baseRead);
        } else if (file.status === 'renamed' && file.oldPath) {
          baseFiles.delete(file.path);
          const baseRead = await readAllSide(rootReal, 'base', file.oldPath);
          baseFiles.set(file.oldPath, baseRead);
        } else if (file.status === 'modified') {
          const baseRead = await readAllSide(rootReal, 'base', file.path);
          baseFiles.set(file.path, baseRead);
        }
      }
      await this.checkRevision(revision, directory);

      for (const [p, content] of baseFiles) {
        const dest = join(baseDir, p);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content, 'utf8');
      }
      for (const [p, content] of targetFiles) {
        const dest = join(targetDir, p);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content, 'utf8');
      }
      const renamedEntry = changes.files.find((f) => f.path === relPath && f.oldPath);
      baseRoot = join(baseDir, renamedEntry?.oldPath ?? relPath);
      targetRoot = join(targetDir, relPath);
      baseBundleHash = sha256(JSON.stringify(Array.from(baseFiles).sort(([a], [b]) => a.localeCompare(b))));
      targetBundleHash = sha256(JSON.stringify(Array.from(targetFiles).sort(([a], [b]) => a.localeCompare(b))));
    }

    // Compile AlloyDiffBridge.java against the project's Alloy 6 JAR (cached by JAR hash + mtime)
    const jarInfo = await stat(jar);
    const key = createHash('sha256').update(jar + jarInfo.size + jarInfo.mtimeMs).digest('hex').slice(0, 20);
    const classes = join(this.config.cacheDir, key);
    await mkdir(classes, { recursive: true });
    const bridgeInfo = await stat(diffBridgeSource);
    let compiled = false;
    try { compiled = (await stat(join(classes, 'AlloyDiffBridge.class'))).mtimeMs >= bridgeInfo.mtimeMs; } catch { /* compile */ }
    if (!compiled) {
      const controller = new AbortController();
      this.compilation = controller;
      try {
        await execute(this.config.javac ?? 'javac', ['--release', '17', '-cp', jar, '-d', classes, diffBridgeSource], {
          timeout: 30_000, maxBuffer: 1024 * 1024, signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) throw new Error('Cancelled');
        throw err;
      } finally {
        if (this.compilation === controller) this.compilation = null;
      }
    }
    await this.checkRevision(revision, directory);

    this.worker = spawn(this.config.java ?? 'java', ['-Xmx512m', '-cp', [classes, jar].join(process.platform === 'win32' ? ';' : ':'), 'AlloyDiffBridge'], {
      stdio: 'pipe', detached: process.platform !== 'win32',
    });
    this.output = '';
    this.stderr = '';
    this.decoder = new StringDecoder('utf8');
    this.worker.stdout.on('data', (d: Buffer) => this.receive(d));
    this.worker.stderr.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-8192); });
    this.worker.on('error', (err) => this.fail(err));
    this.worker.on('close', () => { this.worker = null; this.fail(new Error(`Alloy diff process ended. ${this.stderr}`)); });

    const data = await this.request('diff.load', { baseRoot, targetRoot }, parseTimeout(payload));
    this.provenance = {
      jarPath: jar,
      jarSha256: sha256(await readFile(jar)),
      baseBundleHash,
      targetBundleHash,
      engineVersion: data.version,
      capturedAt: new Date().toISOString(),
    };
    return { ...data, provenance: this.provenance };
  }

  async action(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.worker) throw new Error('Call diff.load before running semantic diff');
    if (!['diff.outcomes', 'diff.run', 'diff.next', 'diff.explain'].includes(action)) {
      throw new Error(`Unsupported diff action: ${action}`);
    }
    const data = await this.request(action, payload, parseTimeout(payload));
    return { ...data, provenance: { ...this.provenance, solver: payload.solver ?? 'sat4j' } };
  }

  async cancel(reason = 'Cancelled'): Promise<void> {
    this.revision++;
    this.compilation?.abort();
    const w = this.worker;
    this.worker = null;
    this.fail(new Error(reason));
    if (w) {
      try { if (process.platform !== 'win32' && w.pid) process.kill(-w.pid, 'SIGKILL'); else w.kill('SIGKILL'); } catch { w.kill('SIGKILL'); }
      await new Promise<void>((done) => { w.once('close', () => done()); setTimeout(done, 1000).unref(); });
    }
    if (this.directory) {
      await rm(this.directory, { recursive: true, force: true });
      this.directory = '';
    }
    this.output = '';
  }

  private request(action: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.pending) return Promise.reject(new Error('Diff analysis is busy'));
    const id = String(++this.serial);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { void this.cancel('Alloy diff timed out'); }, timeoutMs);
      this.pending = { id, resolve: res, reject: rej, timer };
      this.worker!.stdin.write(JSON.stringify({ ...payload, id, action }) + '\n');
    });
  }

  private receive(data: Buffer): void {
    this.output += this.decoder.write(data);
    if (this.output.length > 20 * 1024 * 1024) { void this.cancel('Alloy diff output too large'); return; }
    let newline: number;
    while ((newline = this.output.indexOf('\n')) >= 0) {
      const line = this.output.slice(0, newline);
      this.output = this.output.slice(newline + 1);
      try {
        const response = JSON.parse(line) as Record<string, unknown>;
        const pending = this.pending;
        if (!pending || response.id !== pending.id) continue;
        this.pending = null;
        clearTimeout(pending.timer);
        if (!response.ok) pending.reject(new Error(String(response.error ?? 'Alloy diff error')));
        else pending.resolve(response.data as Record<string, unknown>);
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error('Invalid diff engine response'));
      }
    }
  }

  private fail(error: Error): void {
    const p = this.pending;
    this.pending = null;
    if (p) { clearTimeout(p.timer); p.reject(error); }
  }

  private async checkRevision(revision: number, dir: string): Promise<void> {
    if (revision === this.revision) return;
    await rm(dir, { recursive: true, force: true });
    throw new Error('Cancelled');
  }
}

async function readAllSide(repoRoot: string, side: 'base' | 'target', relPath: string): Promise<string> {
  const pieces: string[] = [];
  let offset = 0;
  for (let i = 0; i < 64; i++) {
    const res = await readFileChunk(repoRoot, side, relPath, offset);
    pieces.push(res.chunk);
    if (res.done) break;
    offset = res.nextOffset;
  }
  return pieces.join('');
}

async function snapshotAlloyFiles(root: string, prefix: string, files: Map<string, string>): Promise<void> {
  const queue = [prefix];
  let bytes = 0;
  for (let i = 0; i < queue.length; i++) {
    if (queue.length > 2000) break;
    const folder = queue[i];
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ['node_modules', 'build', 'dist', 'target'].includes(entry.name)) continue;
      const p = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push(p);
      else if (entry.isFile() && isAlloyModelFile(entry.name)) {
        const info = await stat(join(root, p));
        bytes += info.size;
        if (files.size >= 256 || bytes > 16 * 1024 * 1024) continue;
        files.set(p, await readFile(join(root, p), 'utf8'));
      }
    }
  }
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function parseTimeout(payload: Record<string, unknown>): number {
  const value = Number(payload.timeoutMs ?? 60_000);
  if (!Number.isSafeInteger(value) || value < 100 || value > 300_000) throw new Error('Timeout must be 100–300000 ms');
  return value;
}
