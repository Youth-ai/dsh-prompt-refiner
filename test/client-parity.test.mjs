import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as core from '../src/refine-core.mjs';

// Extract the marked shared-core region from the shipped client bundle and run it
// in an isolated function scope. This tests the ACTUAL client-side copy (not a
// re-declaration), so drift between client.js and src/refine-core.mjs fails here.
const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const BEGIN = '/* ===== BEGIN shared-core';
const END = '/* ===== END shared-core';
const beginIdx = clientSrc.indexOf(BEGIN);
const endIdx = clientSrc.indexOf(END);

test('client bundle exposes the shared-core markers', () => {
  assert.ok(beginIdx >= 0, 'BEGIN marker missing');
  assert.ok(endIdx > beginIdx, 'END marker missing or out of order');
});

const region = clientSrc.slice(beginIdx, endIdx);
const mirror = new Function(
  region +
    '\nreturn { assessEligibility: assessEligibility, undoAvailability: undoAvailability, ' +
    'isApplyAllowed: isApplyAllowed, parseRefineResponse: parseRefineResponse, ' +
    'createRefineController: createRefineController, maskReferences: maskReferences, ' +
    'restoreReferences: restoreReferences, MAX_INPUT_CHARS: MAX_INPUT_CHARS, ' +
    'DEFAULT_WATCHDOG_MS: DEFAULT_WATCHDOG_MS };'
)();

test('client mirror constant matches core', () => {
  assert.equal(mirror.MAX_INPUT_CHARS, core.MAX_INPUT_CHARS);
});

test('client mirror watchdog default matches core (host deadline + margin)', () => {
  assert.equal(mirror.DEFAULT_WATCHDOG_MS, core.DEFAULT_WATCHDOG_MS);
});

test('client mirror exposes createRefineController', () => {
  assert.equal(typeof mirror.createRefineController, 'function');
});

test('client mirror assessEligibility behavior matches core', () => {
  const inputs = [
    { phase: 'plain', draft: 'hello world', occurrences: [], attachmentIds: [] },
    { phase: 'frozen', draft: 'x', occurrences: [], attachmentIds: [] },
    { phase: 'plain', draft: '  ', occurrences: [], attachmentIds: [] },
    { phase: 'plain', draft: 'x', occurrences: [{}], attachmentIds: [] },
    { phase: 'plain', draft: 'x', occurrences: [], attachmentIds: ['a'] },
    { phase: 'plain', draft: 'x', occurrences: [], attachmentIds: [], claim: {} },
    { phase: 'plain', draft: 'a > b', occurrences: [], attachmentIds: [] },
    { phase: 'plain', draft: 'x\uE100', occurrences: [], attachmentIds: [] },
    { phase: 'plain', draft: 'a'.repeat(core.MAX_INPUT_CHARS + 1), occurrences: [], attachmentIds: [] },
    { draft: 'x', occurrences: [], attachmentIds: [] },
    null,
  ];
  for (const inp of inputs) {
    assert.deepEqual(mirror.assessEligibility(inp), core.assessEligibility(inp), 'input ' + JSON.stringify(inp));
  }
});

test('client mirror undoAvailability behavior matches core', () => {
  const states = [
    { record: null },
    { record: { before: 'o', after: 'n', sessionId: 's' } },
    { record: { before: 'o', after: 'n', sessionId: 's', afterRev: 5 } },
  ];
  const currents = [
    { draft: 'n', sessionId: 's' },
    { draft: 'n', sessionId: 't' },
    { draft: 'e', sessionId: 's' },
    { draft: 'n', sessionId: 's', draftRev: 5 },
    { draft: 'n', sessionId: 's', draftRev: 6 },
    {},
  ];
  for (const st of states) {
    for (const cur of currents) {
      assert.deepEqual(mirror.undoAvailability(st, cur), core.undoAvailability(st, cur));
    }
  }
});

test('client mirror isApplyAllowed behavior matches core', () => {
  const caps = [{ sessionId: 's', draftRev: 1 }, { sessionId: 's', draftRev: 2 }, null];
  const curs = [
    { sessionId: 's', phase: 'plain', draftRev: 1 },
    { sessionId: 's', phase: 'plain', draftRev: 2 },
    { sessionId: 's', phase: 'frozen', draftRev: 1 },
    { sessionId: 't', phase: 'plain', draftRev: 1 },
  ];
  for (const c of caps) {
    for (const cur of curs) {
      assert.deepEqual(mirror.isApplyAllowed(c, cur), core.isApplyAllowed(c, cur));
    }
  }
});

test('client mirror parseRefineResponse behavior matches core', () => {
  const vals = [
    { ok: true, refined: ' hi ' },
    { ok: false, error: 'x', reason: 'y', missing: ['1'] },
    null,
    { ok: true, refined: '   ' },
    { ok: false },
  ];
  for (const v of vals) {
    assert.deepEqual(mirror.parseRefineResponse(v), core.parseRefineResponse(v));
  }
});

test('client mirror assessEligibility caps behavior matches core', () => {
  const inputs = [
    { phase: 'plain', draft: '@a.txt 和 @dir/', occurrences: [{}, {}], attachmentIds: [] },
    { phase: 'plain', draft: 'plain text', occurrences: [], attachmentIds: [] },
  ];
  const capsList = [undefined, { structured: true }, { structured: false }];
  for (const inp of inputs) {
    for (const caps of capsList) {
      assert.deepEqual(
        mirror.assessEligibility(inp, caps),
        core.assessEligibility(inp, caps),
        'input ' + JSON.stringify(inp) + ' caps ' + JSON.stringify(caps)
      );
    }
  }
});

test('client mirror maskReferences/restoreReferences matches core (roundtrip + failures)', () => {
  const doc = {
    text: '请精修 @a.txt 和 @b/c.md 以及目录 @dir/ 的内容',
    references: [
      { source: 'reference', ref: '@a.txt', offset: 4, length: 6, label: 'a.txt', appearance: 'file', clipboardText: '@a.txt' },
      { source: 'reference', ref: '@b/c.md', offset: 13, length: 7, label: 'c.md', appearance: 'file', clipboardText: '@b/c.md' },
      { source: 'reference', ref: '@dir/', offset: 26, length: 5, label: 'dir/', appearance: 'folder', clipboardText: '@dir/' },
    ],
  };
  const mm = mirror.maskReferences(doc);
  const cm = core.maskReferences(doc);
  assert.deepEqual(mm.masked, cm.masked);
  assert.deepEqual(mm.slots, cm.slots);

  const good = cm.masked.replace('的内容', '的内容（已整理）');
  assert.deepEqual(mirror.restoreReferences(good, mm.slots, mm.refs), core.restoreReferences(good, cm.slots, cm.refs));

  const badOutputs = [
    cm.masked.replace('⟦REF_1⟧', ''),                       // missing
    cm.masked.replace('⟦REF_1⟧', '⟦REF_1⟧⟦REF_1⟧'),         // duplicate
    cm.masked.replace('⟦REF_1⟧', '⟦REF_X⟧'),                 // altered
    cm.masked.replace('⟦REF_1⟧', '⟦REF_9⟧'),                 // invented
  ];
  for (const b of badOutputs) {
    assert.deepEqual(
      mirror.restoreReferences(b, mm.slots, mm.refs),
      core.restoreReferences(b, cm.slots, cm.refs),
      'bad output ' + b
    );
    assert.equal(core.restoreReferences(b, cm.slots, cm.refs).ok, false);
  }
});
