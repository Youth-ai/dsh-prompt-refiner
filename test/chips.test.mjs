import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Drive the REAL controller implementation from client.js by extracting the
// shared-core mirror region (identical to src/refine-core.mjs). This exercises
// the exact code shipped to the browser, not a reimplementation.
import * as coreSrc from '../src/refine-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', 'client.js'), 'utf8');
const begin = src.indexOf('/* ===== BEGIN shared-core');
const end = src.indexOf('/* ===== END shared-core');
assert.ok(begin >= 0 && end > begin, 'shared-core region must exist in client.js');
const region = src.slice(begin, end);
const core = new Function(
  region +
    '\nreturn { createRefineController: createRefineController, assessEligibility: assessEligibility, ' +
    'maskReferences: maskReferences, restoreReferences: restoreReferences };'
)();

// ---- helpers ---------------------------------------------------------------

function buildDoc(parts) {
  let text = '';
  const references = [];
  for (const p of parts) {
    if (typeof p === 'string') {
      text += p;
    } else {
      const clip = p.clipboardText || p.ref;
      const offset = text.length;
      text += clip;
      references.push({
        source: p.source || 'reference',
        ref: p.ref,
        label: p.label,
        ...(p.appearance ? { appearance: p.appearance } : {}),
        clipboardText: clip,
        offset,
        length: clip.length,
      });
    }
  }
  return { text, references };
}

function cloneRefs(refs) {
  return refs.map((r) => ({ ...r }));
}

// The RUNTIME `InputState.occurrences` shape: { occurrenceId, source, ref,
// offset, length, label, appearance?, clipboardText, invalid? }. There is NO
// captureStructuredDraft in the real runtime — we model only this shape.
function toOccurrences(references) {
  return references.map((r, i) => ({
    occurrenceId: 'occ-' + (i + 1),
    source: r.source,
    ref: r.ref,
    offset: r.offset,
    length: r.length,
    label: r.label,
    ...(r.appearance !== undefined ? { appearance: r.appearance } : {}),
    clipboardText: r.clipboardText,
    ...(r.invalid !== undefined ? { invalid: r.invalid } : {}),
  }));
}

function makeFetch() {
  const calls = [];
  function fetchImpl(url, opts) {
    const rec = { url, opts };
    calls.push(rec);
    return new Promise((resolve, reject) => {
      rec.resolve = resolve;
      rec.reject = reject;
    });
  }
  function respond(rec, payload) {
    rec.resolve({ json: () => Promise.resolve(payload) });
  }
  return { fetchImpl, calls, respond };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

/**
 * Build an env backed by a chip-aware editor whose setDraft accepts a
 * DraftSnapshot { text, references } and atomically replaces the whole draft.
 * `inputActions` mirrors the REAL runtime capability surface: captureInsertion,
 * insertText, setDraft, setAttachments, userExternalEdit, renderSync — and NO
 * captureStructuredDraft / applyStructuredDraft.
 */
function makeChipsEnv(initialDoc) {
  const env = {};
  const editor = { doc: { text: initialDoc.text, references: cloneRefs(initialDoc.references) }, rev: 1 };
  const state = {
    phase: 'plain',
    draft: editor.doc.text,
    occurrences: toOccurrences(editor.doc.references),
    attachmentIds: [],
    claim: undefined,
    draftRev: editor.rev,
  };
  let renders = 0;

  function sync() {
    state.draft = editor.doc.text;
    state.occurrences = toOccurrences(editor.doc.references);
    state.draftRev = editor.rev;
  }

  const inputActions = {
    captureInsertion() {
      return { draft: editor.doc.text, draftRev: editor.rev };
    },
    setDraft(input) {
      if (typeof input === 'string') {
        editor.doc = { text: input, references: [] };
      } else if (input && typeof input === 'object' && typeof input.text === 'string') {
        editor.doc = { text: input.text, references: cloneRefs(input.references || []) };
      } else {
        return false;
      }
      editor.rev += 1;
      sync();
      return true;
    },
    insertText(text, opts) {
      // plain-text path only; whole-draft replace
      editor.doc = { text, references: [] };
      editor.rev += 1;
      sync();
      return true;
    },
    setAttachments() {},
    userExternalEdit() {
      editor.rev += 1;
      sync();
    },
    renderSync() {},
  };

  env.inputActions = inputActions;
  env.editor = editor;
  env.state = state;
  env.getInput = () => state;
  env.getInputActions = () => inputActions;
  env.getSessionId = () => 's1';
  env.notify = () => { renders += 1; };
  env.renderCount = () => renders;
  return env;
}

function makeController(env, fetchBundle) {
  return core.createRefineController({
    getInput: env.getInput,
    getInputActions: env.getInputActions,
    getSessionId: env.getSessionId,
    fetchImpl: fetchBundle.fetchImpl,
    endpoint: '/prompt-refiner/refine',
    notify: env.notify,
    watchdogMs: 2000,
  });
}

function sentText(call) {
  return JSON.parse(call.opts.body).text;
}

const SECRET_DOC = () =>
  buildDoc([
    '帮我把 ',
    { ref: '@report.txt', label: 'report.txt', appearance: 'file', clipboardText: '@report.txt' },
    ' 和 ',
    { ref: '@data/', label: 'data/', appearance: 'folder', clipboardText: '@data/' },
    ' 以及 ',
    { ref: '@C:\\Users\\demo\\secret\\notes.md', label: 'notes.md', appearance: 'file', clipboardText: '@notes.md' },
    ' 里的要点总结一下',
  ]);

// ---- F2: the prompt explicitly protects every ⟦REF_n⟧ token -----------------

test('F2: buildRefinePrompt requires verbatim preservation of every ⟦REF_n⟧ token', () => {
  const masked = '把 ⟦REF_1⟧ 和 ⟦REF_2⟧ 里的要点总结一下';
  const p = coreSrc.buildRefinePrompt(masked);
  assert.ok(p.system.includes('⟦REF_1⟧') && p.system.includes('⟦REF_2⟧'), 'names the real tokens');
  assert.match(p.system, /逐字/);
  assert.match(p.system, /恰好.*一次/);
  assert.match(p.system, /顺序/);
  assert.match(p.system, /不得(翻译|解释|改写)/);

  // Plain text (no ⟦REF_n⟧) must NOT gain any reference instruction.
  const plain = coreSrc.buildRefinePrompt('普通草稿 42');
  assert.equal(/⟦REF_/.test(plain.system), false, 'plain system has no REF rule');
  assert.equal(/⟦REF_/.test(plain.user), false, 'plain user has no REF rule');
});

// ---- AC1: chips draft is eligible (no "草稿含引用，暂不支持精修") -------------

test('AC1: a draft with file + folder reference chips is eligible and reaches the network', () => {
  const env = makeChipsEnv(SECRET_DOC());
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  const elig = controller.eligibility();
  assert.deepEqual(elig, { eligible: true, code: 'ok' });
  // The eligibility code must NOT be the old "quote"/"chip unsupported" code.
  assert.notEqual(elig.code, 'quotes');
  assert.notEqual(elig.code, 'reference-chip');

  assert.equal(controller.refine(), true);
  assert.equal(fetchBundle.calls.length, 1, 'refine must reach the network path, not be gated');
  controller.cancel(); // clear the pending watchdog/request so the test process exits promptly
});

test('AC1 (integration): chips are ineligible unless the runtime ACTUALLY provides setDraft', () => {
  // A fake captureStructuredDraft present but NO setDraft must still be
  // rejected — proves the controller depends on the real setDraft capability,
  // never on the (non-existent) captureStructuredDraft.
  const doc = SECRET_DOC();
  const state = {
    phase: 'plain',
    draft: doc.text,
    occurrences: toOccurrences(doc.references),
    attachmentIds: [],
    claim: undefined,
    draftRev: 1,
  };
  const actionsWithoutSetDraft = {
    captureInsertion: () => ({ draft: doc.text, draftRev: 1 }),
    captureStructuredDraft: () => ({
      document: { text: doc.text, references: cloneRefs(doc.references) },
      draftRev: 1,
    }),
    insertText: () => true,
    setAttachments() {},
    renderSync() {},
    // NOTE: no setDraft
  };
  const fetchBundle = makeFetch();
  const controller = core.createRefineController({
    getInput: () => state,
    getInputActions: () => actionsWithoutSetDraft,
    getSessionId: () => 's1',
    fetchImpl: fetchBundle.fetchImpl,
    notify() {},
    watchdogMs: 2000,
  });
  assert.deepEqual(controller.eligibility(), { eligible: false, code: 'reference-chip' });
  assert.equal(controller.refine(), false);
  assert.equal(fetchBundle.calls.length, 0, 'ineligible chips path must not hit the network');
  assert.equal(controller.getState().errorCode, 'reference-chip');
});

// ---- AC2: only reversible placeholders reach the model ---------------------

test('AC2: the model receives only ⟦REF_n⟧ placeholders — no paths, labels, refs or content', () => {
  const doc = SECRET_DOC();
  const env = makeChipsEnv(doc);
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  assert.equal(controller.refine(), true);
  const text = sentText(fetchBundle.calls[0]);

  const leaks = [
    '@report.txt', '@data/', '@notes.md', 'report.txt', 'notes.md', 'data/',
    'C:\\Users', 'C:\\', 'Users\\demo', 'secret', '/home/', '.md', '@C:',
  ];
  for (const leaked of leaks) {
    assert.equal(text.includes(leaked), false, 'sent text must NOT contain ' + JSON.stringify(leaked));
  }
  // Not even an '@' (the chip projection marker) survives masking.
  assert.equal(text.includes('@'), false, 'no chip projection marker reaches the model');
  assert.ok(text.includes('⟦REF_1⟧'));
  assert.ok(text.includes('⟦REF_2⟧'));
  assert.ok(text.includes('⟦REF_3⟧'));

  // Exactly the reversible mask of the structured document.
  assert.equal(text, core.maskReferences(doc).masked);
  controller.cancel(); // clear the pending watchdog/request so the test process exits promptly
});

// ---- AC3: chips are restored with identical identity, count preserved ------

test('AC3: refinement restores every chip (count/type/label/ref) and updates the prose', async () => {
  const doc = SECRET_DOC();
  const env = makeChipsEnv(doc);
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  assert.equal(controller.refine(), true);
  const masked = sentText(fetchBundle.calls[0]);
  const modelRefined = masked.replace('里的要点总结一下', '中的核心要点整理如下');
  assert.notEqual(modelRefined, masked, 'model must actually change some prose');

  fetchBundle.respond(fetchBundle.calls[0], { ok: true, refined: modelRefined });
  await flush();

  assert.equal(fetchBundle.calls.length, 1, 'a clean round-trip needs no correction resend');
  assert.equal(controller.getState().errorCode, null, 'no error on a valid masked round-trip');
  assert.equal(controller.getState().busy, false);

  const expected = core.restoreReferences(modelRefined, core.maskReferences(doc).slots, core.maskReferences(doc).refs);
  assert.equal(expected.ok, true);

  const out = env.editor.doc;
  assert.equal(out.text, expected.text, 'draft body text must match the restored model result');
  assert.equal(out.references.length, doc.references.length, 'chip count must be preserved');
  assert.deepEqual(out.references, expected.references, 'restored references (offset/label/ref/clipboard) must match');
  assert.deepEqual(toOccurrences(out.references), toOccurrences(expected.references), 'runtime occurrences match');
});

// ---- AC3 retry: one corrective resend can recover ----------------------------

test('AC3 retry: a dropped token triggers exactly one resend, which can still succeed', async () => {
  const doc = SECRET_DOC();
  const env = makeChipsEnv(doc);
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  assert.equal(controller.refine(), true);
  const masked = sentText(fetchBundle.calls[0]);
  // First response drops ⟦REF_2⟧ → restoreReferences fails → corrective resend.
  fetchBundle.respond(fetchBundle.calls[0], { ok: true, refined: masked.replace('⟦REF_2⟧', '') });
  await flush();
  assert.equal(fetchBundle.calls.length, 2, 'exactly one corrective resend must be issued');
  assert.equal(sentText(fetchBundle.calls[1]), masked, 'the SAME masked text is re-sent');

  // Second response preserves every token → success.
  const good = masked.replace('里的要点总结一下', '里的关键结论整理如下');
  fetchBundle.respond(fetchBundle.calls[1], { ok: true, refined: good });
  await flush();

  assert.equal(controller.getState().errorCode, null, 'retry recovered with a clean result');
  assert.equal(env.editor.doc.references.length, doc.references.length, 'chips preserved after recovered retry');
});

test('AC3 fail-closed: persistent missing / duplicated / altered / invented tokens write nothing', async () => {
  const variants = [
    (m) => m.replace('⟦REF_1⟧', ''), // missing
    (m) => m.replace('⟦REF_2⟧', '⟦REF_2⟧⟦REF_2⟧'), // duplicate
    (m) => m.replace('⟦REF_3⟧', '⟦REF_X⟧'), // altered
    (m) => m.replace('⟦REF_1⟧', '⟦REF_9⟧'), // invented
  ];
  for (const mutate of variants) {
    const doc = SECRET_DOC();
    const env = makeChipsEnv(doc);
    const fetchBundle = makeFetch();
    const controller = makeController(env, fetchBundle);
    assert.equal(controller.refine(), true);
    const masked = sentText(fetchBundle.calls[0]);

    // First (bad) response → corrective resend.
    fetchBundle.respond(fetchBundle.calls[0], { ok: true, refined: mutate(masked) });
    await flush();
    assert.equal(fetchBundle.calls.length, 2, 'one corrective resend before giving up');

    // Second (still bad) response → terminal reference-token-invalid, zero write.
    fetchBundle.respond(fetchBundle.calls[1], { ok: true, refined: mutate(masked) });
    await flush();

    assert.equal(controller.getState().errorCode, 'reference-token-invalid');
    assert.equal(controller.getState().busy, false);
    assert.equal(env.editor.doc.text, doc.text, 'draft body must be unchanged');
    assert.equal(env.editor.doc.references.length, doc.references.length, 'chips must be unchanged');
    assert.deepEqual(env.editor.doc.references, doc.references, 'chip identities must be unchanged');
    assert.equal(controller.getState().undoRecord, null, 'no undo record on a failed apply');
  }
});

// ---- AC4: undo restores the pre-refine draft WITH chips --------------------

test('AC4: undo restores the original draft including all reference chips', async () => {
  const doc = SECRET_DOC();
  const env = makeChipsEnv(doc);
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  assert.equal(controller.refine(), true);
  const masked = sentText(fetchBundle.calls[0]);
  const modelRefined = masked.replace('里的要点总结一下', '中的核心要点整理如下');
  fetchBundle.respond(fetchBundle.calls[0], { ok: true, refined: modelRefined });
  await flush();
  assert.equal(controller.getState().errorCode, null);
  assert.notEqual(env.editor.doc.text, doc.text, 'draft should have changed after refine');

  assert.equal(controller.undo(), true, 'undo must succeed');
  assert.equal(env.editor.doc.text, doc.text, 'undo restores the exact original text');
  assert.equal(env.editor.doc.references.length, doc.references.length, 'undo restores every chip');
  for (let i = 0; i < doc.references.length; i++) {
    const before = doc.references[i];
    const after = env.editor.doc.references[i];
    assert.equal(after.ref, before.ref);
    assert.equal(after.label, before.label);
    assert.equal(after.clipboardText, before.clipboardText);
    assert.equal(after.offset, before.offset, 'undo restores original offsets');
    assert.equal(after.length, before.length);
  }
  assert.equal(controller.getState().undoRecord, null, 'undo record consumed');
});

// ---- AC5: plain-text refinement is not regressed ---------------------------

test('AC5: plain text still refines and undoes exactly as before', async () => {
  const env = makeChipsEnv({ text: '原始草稿 42', references: [] });
  const fetchBundle = makeFetch();
  const controller = makeController(env, fetchBundle);

  assert.deepEqual(controller.eligibility(), { eligible: true, code: 'ok' });
  assert.equal(controller.refine(), true);
  const text = sentText(fetchBundle.calls[0]);
  assert.equal(text, '原始草稿 42', 'plain text is sent verbatim');

  fetchBundle.respond(fetchBundle.calls[0], { ok: true, refined: '精修后的草稿 42' });
  await flush();
  assert.equal(controller.getState().errorCode, null);
  assert.equal(env.editor.doc.text, '精修后的草稿 42');
  assert.equal(env.editor.doc.references.length, 0);

  assert.equal(controller.undo(), true);
  assert.equal(env.editor.doc.text, '原始草稿 42');
});

// ---- F4: real-model E2E (opt-in) ------------------------------------------
// Run with: PR_E2E_ENDPOINT=http://127.0.0.1:PORT/prompt-refiner/refine node --test
// This sends the REAL masked text to the REAL model and proves the model keeps
// every ⟦REF_n⟧ token (so chips re-bind) and that the outbound body leaks no
// @projection, filename, absolute path, or file content.
test('F4 E2E (opt-in): real model preserves placeholders and body leaks nothing', { skip: !process.env.PR_E2E_ENDPOINT }, async () => {
  const endpoint = process.env.PR_E2E_ENDPOINT;
  const doc = SECRET_DOC();
  const mask = core.maskReferences(doc);
  for (const leaked of ['@report.txt', '@data/', '@notes.md', 'C:\\Users', 'secret', '.md']) {
    assert.equal(mask.masked.includes(leaked), false, 'masked body must not contain ' + leaked);
  }
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: mask.masked }),
  });
  const data = await resp.json();
  assert.equal(data.ok, true, 'real refine endpoint returned ok: ' + JSON.stringify(data));
  const rr = core.restoreReferences(data.refined, mask.slots, mask.refs);
  assert.equal(rr.ok, true, 'real model preserved every ⟦REF_n⟧ token');
  assert.equal(rr.references.length, doc.references.length, 'chip count preserved by real model output');
  for (let i = 0; i < doc.references.length; i++) {
    assert.equal(rr.references[i].ref, doc.references[i].ref, 'ref identity preserved');
    assert.equal(rr.references[i].label, doc.references[i].label, 'label preserved');
  }
});
