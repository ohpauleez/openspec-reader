import { readFile, readdir, writeFile } from 'node:fs/promises';
import type { Metafile } from 'esbuild';

const DIFIT_NOTICE = `
# Vendored and adapted sources

## difit (v5.0.12)

Portions of generated-file classification (\`src/diff/generated-files.ts\`, adapted from \`src/server/generated-file-check.ts\`) and YAML front-matter canonicalization (\`src/diff/frontmatter.ts\`, adapted from \`src/client/utils/frontmatterDiff.ts\`) are adapted from [difit](https://github.com/yoshiko-pg/difit).

License: MIT

### LICENSE

MIT License

Copyright (c) 2025 @yoshiko-pg/difit

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/** Include license text for every bundled npm package plus vendored/adapted sources. */
export async function writeNotices(metafiles: readonly Metafile[]): Promise<void> {
  const packages = new Set<string>();
  for (const metafile of metafiles) for (const input of Object.keys(metafile.inputs)) {
    const parts = input.split('/');
    const index = parts.lastIndexOf('node_modules');
    if (index >= 0) packages.add(parts.slice(0, index + (parts[index + 1].startsWith('@') ? 3 : 2)).join('/'));
  }
  const notices = ['# Bundled third-party notices\n\nGenerated from the packages included in this build.'];
  for (const path of Array.from(packages).sort()) {
    const pkg = JSON.parse(await readFile(`${path}/package.json`, 'utf8')) as { name: string; version: string; license?: string };
    notices.push(`\n## ${pkg.name} ${pkg.version}\n\nLicense: ${pkg.license ?? 'See package license below'}`);
    const files = (await readdir(path)).filter((file) => /^(?:licen[cs]e|copying|notice)(?:\..*)?$/i.test(file));
    for (const file of files) notices.push(`\n### ${file}\n\n${await readFile(`${path}/${file}`, 'utf8')}`);
  }
  notices.push(DIFIT_NOTICE);
  await writeFile('dist/THIRD_PARTY_NOTICES.md', notices.join('\n'));
}
