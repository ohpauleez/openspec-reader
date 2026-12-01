import { execFile } from 'node:child_process';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Explicit installation registers the native host; every external tool (--jar, --openjml, --z3) is optional. */
function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function detectVersion(binary: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...args], { timeout: 10_000, windowsHide: true });
    return (stdout || stderr).trim().split('\n')[0] ?? '';
  } catch {
    return '';
  }
}

const jarPath = option('--jar');
const openjmlPath = option('--openjml');
const z3Path = option('--z3');
if (jarPath) await access(resolve(jarPath));
if (openjmlPath) await access(resolve(openjmlPath));
if (z3Path) await access(resolve(z3Path));

if (process.platform === 'win32') {
  throw new Error('Use the native host README for Windows registration; automatic installation supports Linux/macOS.');
}

const openjmlVersion = openjmlPath ? await detectVersion(resolve(openjmlPath), ['--version']) : '';
const z3Version = z3Path ? await detectVersion(resolve(z3Path), ['--version']) : '';

const directory = resolve(option('--destination') ?? 'native/build');
const manifests = resolve(
  option('--manifest-dir') ??
    (process.platform === 'darwin'
      ? join(homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts')
      : join(homedir(), '.mozilla/native-messaging-hosts')),
);
await mkdir(directory, { recursive: true });
await mkdir(manifests, { recursive: true });

const config = join(directory, 'config.json');
await writeFile(
  config,
  JSON.stringify(
    {
      jarPath: jarPath ? resolve(jarPath) : '',
      openjmlPath: openjmlPath ? resolve(openjmlPath) : '',
      openjmlVersion,
      z3Path: z3Path ? resolve(z3Path) : '',
      z3Version,
      projectRoot: option('--root') ? resolve(option('--root')!) : '',
      bridgeSource: resolve('native/AlloyBridge.java'),
      cacheDir: join(directory, 'classes'),
    },
    null,
    2,
  ),
);

const quote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;
const launcher = join(directory, 'openspec-alloy-host');
await access(resolve('native/build/host.mjs'));
await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve('native/build/host.mjs'))} --config ${quote(config)}\n`, { mode: 0o755 });
const manifest = join(manifests, 'com.local.openspec_alloy.json');
await writeFile(
  manifest,
  JSON.stringify(
    {
      name: 'com.local.openspec_alloy',
      description: 'OpenSpec Reader local native host (git, Alloy 6, OpenJML, Z3)',
      path: launcher,
      type: 'stdio',
      allowed_extensions: ['openspec-reader@local.markdown'],
    },
    null,
    2,
  ),
);
console.log(
  `Registered native host: ${manifest}\nConfiguration: ${config}` +
    (jarPath ? `\nAlloy JAR: ${resolve(jarPath)}` : '') +
    (openjmlPath ? `\nOpenJML: ${resolve(openjmlPath)}${openjmlVersion ? ` (${openjmlVersion})` : ''}` : '') +
    (z3Path ? `\nZ3: ${resolve(z3Path)}${z3Version ? ` (${z3Version})` : ''}` : ''),
);
