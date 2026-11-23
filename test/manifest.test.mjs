import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);

function read(rel) {
  return readFileSync(new URL(rel, root), 'utf8');
}
function exists(rel) {
  return existsSync(new URL(rel, root));
}

test('package.json manifest is valid and complete', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.name, '@local/prompt-refiner');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-conversation']);

  for (const f of ['index.js', 'client.js', 'src/refine-core.mjs', 'icon.svg', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'README.md']) {
    assert.ok(exists(f), 'missing file: ' + f);
  }
});

test('cordis patch inserts the right plugin id and name', () => {
  const yml = read('cordis.patch.yml');
  assert.ok(yml.includes('id: prompt-refiner'));
  assert.ok(yml.includes("name: '@local/prompt-refiner'"));
});

test('locales carry display metadata for both languages', () => {
  for (const lang of ['zh', 'en']) {
    const j = JSON.parse(read('locale/' + lang + '.json'));
    assert.ok(j.meta && typeof j.meta.title === 'string' && j.meta.title.length > 0, lang + ' meta.title');
    assert.ok(typeof j.meta.description === 'string' && j.meta.description.length > 0, lang + ' meta.description');
  }
});

test('icon is a valid svg under 256KiB', () => {
  const svg = read('icon.svg');
  assert.ok(svg.trimStart().startsWith('<svg'));
  const size = statSync(new URL('icon.svg', root)).size;
  assert.ok(size > 0 && size <= 256 * 1024, 'icon size ' + size);
});

test('host uses public services and a silent route; no @deepseek-ai imports', () => {
  const src = read('index.js');
  assert.ok(src.includes('/prompt-refiner/refine'), 'route path');
  assert.ok(src.includes("scope.get('llm')"), 'llm service');
  assert.ok(!src.includes("scope.get('agentDefaultModel')"), 'refiner must not inherit chat model');
  assert.ok(src.includes('prepareCall'), 'prepared call');
  assert.ok(src.includes('validateRefinedOutput'), 'output validation');
  assert.ok(!src.includes('@deepseek-ai/'), 'host must not import @deepseek-ai packages');
  assert.ok(!src.includes('.submit('), 'host must not submit');
});

test('client uses only the public input API and marks the shared region', () => {
  const src = read('client.js');
  assert.ok(src.includes('conversation.input.right'), 'slot name');
  assert.ok(src.includes('.insertText('), 'insertText used');
  assert.ok(src.includes('captureInsertion'), 'captureInsertion used');
  assert.ok(src.includes('/* ===== BEGIN shared-core'), 'BEGIN marker');
  assert.ok(src.includes('/* ===== END shared-core'), 'END marker');
  assert.ok(!src.includes('inputActions.submit'), 'must not submit');
  assert.ok(!src.includes('@deepseek-ai/'), 'client must not import @deepseek-ai packages directly');
});

test('host exposes one shared operation and an optional, guarded agent tool', () => {
  const src = read('index.js');
  assert.ok(/export async function refineText\s*\(/.test(src), 'refineText exported');
  assert.ok(src.includes("name: 'prompt_refine'"), 'agent tool name');
  // The host-side operation must be reachable from both the route and the tool.
  const routeUses = (src.match(/refineText\(/g) || []).length;
  assert.ok(routeUses >= 2, 'refineText called by both route and tool');
  // A directory-linked plugin must not depend on resolving Host packages.
  // Actual raw-schema registration and execution are covered by host.test.mjs.
  assert.ok(!/\bimport\s*\(/.test(src), 'no dynamic Host-package dependency');
  assert.ok(!/^\s*import[^\n]*@deepseek-ai/m.test(src), 'no static @deepseek-ai import');
  // Q08: tool availability must be observable, never silently skipped.
  assert.ok(src.includes('/prompt-refiner/status'), 'status route exposes tool availability');
  assert.ok(src.includes('console.warn'), 'unavailable tool warns instead of silent skip');
  assert.ok(src.includes('status.tool'), 'tool status tracked');
});

