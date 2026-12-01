import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchExtension } from './firefox';

const session = await launchExtension();
try {
  // 1. Reader three-state mode (Rendered / Source / Changes) without native permission
  const page = await session.context.newPage();
  await page.goto(pathToFileURL(resolve('tests/fixtures/reader.md')).href);
  await page.waitForSelector('html[data-osr-reader="ready"]');
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.waitForSelector('.osr-changes-pane:not([hidden])');
  const changesText = await page.locator('.osr-changes-pane').textContent();
  assert.ok(changesText?.includes('Open in Review workspace') || changesText?.includes('Native messaging'), 'Changes mode shows workspace fallback without native permission');

  // Switch back to Rendered and verify Source still works
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  assert.equal(await page.locator('.osr-raw').isVisible(), true);
  await page.getByRole('button', { name: 'Rendered', exact: true }).click();
  assert.equal(await page.locator('.osr-document').isVisible(), true);

  // Open Review workspace via the Changes fallback button
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.osr-changes-pane').getByRole('button', { name: 'Open in Review workspace', exact: true }).click();

  const reviewTarget = '/review.html';
  await session.debug.wait(reviewTarget, `return document.querySelector('.rw-header h1')?.textContent;`);
  assert.equal(await session.debug.evaluate(reviewTarget, `return location.protocol;`), 'moz-extension:');

  // 2. Import an openspec-review bundle (no native host required)
  const bundle = {
    format: 'openspec-review',
    version: 1,
    repository: { name: 'demo-repo', head: 'a1b2c3d4e5f6', branch: 'main' },
    capturedAt: '2026-12-01T14:02:00.000Z',
    files: [
      {
        path: 'openspec/specs/ring/spec.md',
        status: 'modified',
        binary: false,
        base: {
          sha256: 'b1',
          size: 150,
          text: '# Ring\n\n### Requirement: Mutual Exclusion [RING-MUTEX]\nTHE ring SHALL hold one token.\n\n### Requirement: Removed Rule [RING-OLD]\nTHE ring SHALL halt.\n',
        },
        target: {
          sha256: 't1',
          size: 100,
          text: '# Ring\n\n### Requirement: Mutual Exclusion [RING-MUTEX]\nTHE ring SHOULD hold one token.\n',
        },
      },
      {
        path: 'README.md',
        status: 'modified',
        binary: false,
        base: { sha256: 'b2', size: 20, text: '# Demo\nHello old.\n' },
        target: { sha256: 't2', size: 20, text: '# Demo\nHello new.\n' },
      },
      {
        path: 'package-lock.json',
        status: 'modified',
        binary: false,
        generated: { source: 'path', pattern: 'exact-filename' },
        base: { sha256: 'b3', size: 10, text: '{"a":1}' },
        target: { sha256: 't3', size: 10, text: '{"a":2}' },
      },
    ],
  };

  await session.debug.evaluate(
    reviewTarget,
    `const input = document.querySelector('input[type="file"]');
     const dt = new DataTransfer();
     dt.items.add(new File([${JSON.stringify(JSON.stringify(bundle))}], 'review.json', { type: 'application/json' }));
     input.files = dt.files;
     input.dispatchEvent(new Event('change', { bubbles: true }));
     return true;`,
  );

  // Wait for semantic overview and file tree to populate
  await session.debug.wait(reviewTarget, `return document.querySelector('.rw-overview')?.textContent?.includes('property-weakened');`);
  const progressText = String(await session.debug.evaluate(reviewTarget, `return document.querySelector('.rw-progress')?.textContent;`));
  assert.ok(progressText.includes('0 / 2 viewed'), `Generated file excluded from viewed denominator: ${progressText}`);

  // Select the OpenSpec file and check badges, ghost card, and modal weakening flag
  await session.debug.evaluate(reviewTarget, `document.querySelector('[data-file-path="openspec/specs/ring/spec.md"]').click(); return true;`);
  await session.debug.wait(reviewTarget, `return document.querySelector('.osr-ghost-card') && document.querySelector('.osr-flag');`);
  const flags = String(await session.debug.evaluate(reviewTarget, `return document.querySelector('.osr-semantic-view')?.textContent;`));
  assert.ok(flags.includes('property-weakened'), 'modal weakening flag rendered');

  // Switch to Line diff tab and verify CodeMirror merge view renders
  await session.debug.evaluate(reviewTarget, `Array.from(document.querySelectorAll('.rw-tabs button')).find(b => b.textContent === 'Line diff').click(); return true;`);
  await session.debug.wait(reviewTarget, `return document.querySelector('.osr-line-diff .cm-editor') !== null;`);

  // Toggle viewed via keyboard shortcut `v`
  await session.debug.evaluate(reviewTarget, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true })); return true;`);
  await session.debug.wait(reviewTarget, `return document.querySelector('.rw-progress')?.textContent?.includes('1 / 2 viewed');`);

  // Select README.md and verify plain Markdown Diff preview renders
  await session.debug.evaluate(reviewTarget, `document.querySelector('[data-file-path="README.md"]').click(); return true;`);
  await session.debug.wait(reviewTarget, `return document.querySelector('.osr-md-preview')?.textContent?.includes('Markdown Diff preview');`);

  // 3. Check Alloy explorer Semantic diff tab renders cleanly with no trace loaded
  const alsPage = await session.context.newPage();
  await alsPage.goto(pathToFileURL(resolve('tests/fixtures/temporal.als')).href);
  await alsPage.waitForSelector('html[data-osr-reader="ready"]');
  await alsPage.getByRole('button', { name: 'Explore model', exact: true }).click();
  const alloyTarget = '/alloy.html';
  await session.debug.wait(alloyTarget, `return document.querySelector('.workspace-header h1')?.textContent;`);
  await session.debug.evaluate(alloyTarget, `Array.from(document.querySelectorAll('.view-tabs button')).find(b => b.textContent === 'Semantic diff').click(); return true;`);
  await session.debug.wait(alloyTarget, `return document.querySelector('.semantic-diff-view h2')?.textContent?.includes('Semantic diff');`);

  console.log('✓ Firefox extension tests (Reader Changes mode, Review workspace bundle/semantic/line-diff/viewed, Explorer Semantic diff tab) passed');
} finally {
  await session.close();
}
