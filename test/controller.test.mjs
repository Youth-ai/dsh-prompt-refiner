import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Drive the ACTUAL client-side controller extracted from client.js, using fetch
// and inputActions stubs. No React, no DOM.
const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const beginIdx = clientSrc.indexOf('/* ===== BEGIN shared-core');
const endIdx = clientSrc.indexOf('/* ===== END shared-core');
const region = clientSrc.slice(beginIdx, endIdx);
const mirror = new Function(
  region + '\nreturn { createRefineController: createRefineController };'
)();
const createRefineController = mirror.createRefineController;

const flush = () => new Promise((r) => setTimeout(r, 5));

function makeFetch() {
  const calls = [];
  let pending = null;
  function fetchImpl(url, opts) {
    calls.push({ url, opts });
    return new Promise((resolve, reject) => { pending = { resolve, reject }; });
  }
  return {
    fetchImpl,
    calls,
    resolveWith(body) { pending.resolve({ json: async () => body }); },
    rejectWith(err) { pending.reject(err); },
  };
}

function makeEnv(initial, watchdogMs) {
  // `state` is the (possibly stale) React render snapshot returned by getInput().
  // `editor` is the AUTHORITATIVE live editor read by captureInsertion(). In real
  // usage the projection can lag the editor for one render; userExternalEdit()
  // models that gap (editor advances, snapshot stays stale).
  const state = Object.assign(
    { phase: 'plain', draft: '原始草稿 42', occurrences: [], attachmentIds: [], claim: undefined, draftRev: 1 },
    initial || {}
  );
  const editor = { draft: state.draft, rev: state.draftRev };
  let sid = 's1';
  let lastSetDraft = null;
  const f = makeFetch();
  const inputActions = {
    captureInsertion() { return { start: 0, end: editor.draft.length, draftRev: editor.rev }; },
    insertText(text, span) {
      if (!span || span.draftRev !== editor.rev) return false;
      editor.draft = text;
      editor.rev += 1;
      state.draft = text;          // simulate render catching up to our own write
      state.draftRev = editor.rev;
      return true;
    },
    setDraft(t) {
      lastSetDraft = t;
      const text = typeof t === 'string' ? t : (t && typeof t.text === 'string' ? t.text : '');
      editor.draft = text; editor.rev += 1; state.draft = text; state.draftRev = editor.rev;
    },
    setAttachments(ids) { state.attachmentIds = ids; }, // attachments do NOT bump rev
    // user types directly in the editor: editor rev advances, snapshot is stale
    userExternalEdit(t) { editor.draft = t; editor.rev += 1; },
    renderSync() { state.draft = editor.draft; state.draftRev = editor.rev; },
  };
  const controller = createRefineController({
    getInput: () => state,
    getInputActions: () => inputActions,
    getSessionId: () => sid,
    fetchImpl: f.fetchImpl,
    endpoint: '/prompt-refiner/refine',
    notify: () => {},
    watchdogMs: watchdogMs,
  });
  return { state, editor, inputActions, controller, f, lastSetDraft: () => lastSetDraft, setSession: (v) => { sid = v; } };
}

function makeAsyncEnv() {
  // Models a projection that lags the editor: insertText applies to the live
  // draft but does NOT bump the revision read by captureInsertion() until an
  // async projection sync. This is where the afterRev poll must be reqId-bound.
  const state = { phase: 'plain', draft: '原始草稿 42', occurrences: [], attachmentIds: [], claim: undefined, draftRev: 1 };
  let capRev = 1;
  let liveDraft = '原始草稿 42';
  let sid = 's1';
  const calls = [];
  const pendings = [];
  function fetchImpl(url, opts) {
    calls.push({ url, opts });
    return new Promise((resolve, reject) => { pendings.push({ resolve, reject }); });
  }
  const inputActions = {
    captureInsertion() { return { start: 0, end: liveDraft.length, draftRev: capRev }; },
    insertText(text, span) {
      if (!span || span.draftRev !== capRev) return false;
      liveDraft = text;            // projection has NOT caught up yet (capRev unchanged)
      return true;
    },
    bumpProjection() { capRev += 1; state.draftRev = capRev; state.draft = liveDraft; },
    userEdit(t) { liveDraft = t; capRev += 1; state.draft = t; state.draftRev = capRev; },
  };
  const controller = createRefineController({
    getInput: () => state,
    getInputActions: () => inputActions,
    getSessionId: () => sid,
    fetchImpl,
    endpoint: '/prompt-refiner/refine',
    notify: () => {},
  });
  return {
    state, inputActions, controller, calls,
    resolveIndex(i, body) { pendings[i].resolve({ json: async () => body }); },
    setSession(v) { sid = v; },
    getLive() { return liveDraft; },
  };
}

test('Q01: synchronous busy lock prevents same-tick double submit', () => {
  const env = makeEnv();
  const a = env.controller.refine();
  const b = env.controller.refine();
  assert.equal(a, true, 'first refine accepted');
  assert.equal(b, false, 'second refine rejected synchronously');
  assert.equal(env.f.calls.length, 1, 'only one fetch dispatched');
});

test('Q02: resolved-then-cancel writes nothing and reports cancelled', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.resolveWith({ ok: true, refined: '新草稿' });
  env.controller.cancel(); // invalidates request id synchronously
  await flush();
  assert.equal(env.state.draft, '原始草稿 42', 'draft untouched');
  assert.equal(env.controller.getState().busy, false);
  assert.equal(env.controller.getState().errorCode, 'aborted');
});

test('Q02: cancel during pending aborts and a later resolution is ignored', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.controller.cancel();
  env.f.resolveWith({ ok: true, refined: '迟到结果' });
  await flush();
  assert.equal(env.state.draft, '原始草稿 42');
  assert.equal(env.controller.getState().errorCode, 'aborted');
});

test('Q05: attachment added in-flight is preserved while only text changes', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.inputActions.setAttachments(['file-1']); // does not bump draftRev
  env.f.resolveWith({ ok: true, refined: '新草稿 42' });
  await flush();
  assert.equal(env.state.draft, '新草稿 42');
  assert.deepEqual(env.state.attachmentIds, ['file-1']);
  assert.equal(env.controller.getState().errorCode, null);
  assert.deepEqual(JSON.parse(env.f.calls[0].opts.body), { text: '原始草稿 42' });
});

test('Q05: session switch during request blocks the write', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.setSession('s2');
  env.f.resolveWith({ ok: true, refined: '新草稿 42' });
  await flush();
  assert.equal(env.state.draft, '原始草稿 42');
  assert.equal(env.controller.getState().errorCode, 'session');
});

test('Q05: successful refine writes, records the REAL afterRev, enables undo', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.resolveWith({ ok: true, refined: '精修后 42' });
  await flush();
  assert.equal(env.state.draft, '精修后 42');
  const rec = env.controller.getState().undoRecord;
  assert.ok(rec, 'undo record stored');
  assert.equal(rec.after, '精修后 42');
  assert.equal(rec.afterRev, env.state.draftRev, 'afterRev read from captureInsertion, not assumed');
  assert.equal(env.controller.undoAvailability().available, true);
});

test('Q05: editing after success invalidates undo; ABA revert stays stale (rev moved)', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.resolveWith({ ok: true, refined: '精修后 42' });
  await flush();

  env.inputActions.setDraft('手工编辑'); // rev +1
  let avail = env.controller.undoAvailability();
  assert.equal(avail.available, false);
  assert.equal(avail.code, 'edited');

  env.inputActions.setDraft('精修后 42'); // text matches `after` again, but rev changed
  avail = env.controller.undoAvailability();
  assert.equal(avail.available, false);
  assert.equal(avail.code, 'stale', 'ABA edit detected via revision');
});

test('Q05: attachment added after success remains while undo restores text', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.resolveWith({ ok: true, refined: '精修后 42' });
  await flush();
  env.inputActions.setAttachments(['x']);
  const avail = env.controller.undoAvailability();
  assert.equal(avail.available, true);
  assert.equal(env.controller.undo(), true);
  assert.equal(env.state.draft, '原始草稿 42');
  assert.deepEqual(env.state.attachmentIds, ['x']);
});

test('undo restores the original text and clears the record', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.resolveWith({ ok: true, refined: '精修后 42' });
  await flush();
  const ok = env.controller.undo();
  assert.equal(ok, true);
  assert.equal(env.state.draft, '原始草稿 42');
  assert.equal(env.controller.getState().undoRecord, null);
  assert.equal(env.controller.undoAvailability().code, 'none');
});

test('ineligible draft never dispatches a request', () => {
  const env = makeEnv({ phase: 'frozen' });
  const ok = env.controller.refine();
  assert.equal(ok, false);
  assert.equal(env.f.calls.length, 0);
  assert.equal(env.controller.getState().errorCode, 'phase');
});

test('network rejection surfaces a network error and clears busy', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.f.rejectWith(new Error('boom'));
  await flush();
  assert.equal(env.controller.getState().busy, false);
  assert.equal(env.controller.getState().errorCode, 'network');
  assert.equal(env.state.draft, '原始草稿 42');
});

test('dispose aborts an in-flight request and ignores its late result', async () => {
  const env = makeEnv();
  env.controller.refine();
  env.controller.dispose();
  env.f.resolveWith({ ok: true, refined: '迟到' });
  await flush();
  assert.equal(env.state.draft, '原始草稿 42');
});

// ---- Q05a (BLOCKER): never send old text under a new revision ----

test('Q05a: stale render snapshot vs advanced editor rev refuses to send', () => {
  const env = makeEnv();
  // user typed in the editor: editor rev advances, React snapshot stays stale
  env.inputActions.userExternalEdit('用户新输入 42');
  const ok = env.controller.refine();
  assert.equal(ok, false, 'refuse: snapshot rev != live capture rev');
  assert.equal(env.f.calls.length, 0, 'no request dispatched with stale text');
  assert.equal(env.state.draft, '原始草稿 42', 'stale snapshot untouched');
  assert.equal(env.controller.getState().errorCode, 'draft-changed');

  // once the render catches up, the SAME text is eligible again
  env.inputActions.renderSync();
  assert.equal(env.controller.refine(), true);
  assert.equal(env.f.calls.length, 1);
});

test('Q05a: edit during request (rev advances) blocks the stale write', async () => {
  const env = makeEnv();
  assert.equal(env.controller.refine(), true);
  env.inputActions.setDraft('用户改了');          // rev +1, snapshot synced
  env.f.resolveWith({ ok: true, refined: '精修后 42' });
  await flush();
  assert.equal(env.state.draft, '用户改了', 'must keep the user edit');
  assert.equal(env.controller.getState().errorCode, 'draft-changed');
});

// ---- Q05b (HIGH): afterRev poll must be request/session bound ----

test('Q05b: cancel during async projection must not resurrect an old undo or unlock later', async () => {
  const env = makeAsyncEnv();
  assert.equal(env.controller.refine(), true);       // request A, span rev 1
  env.resolveIndex(0, { ok: true, refined: '精修A 42' });
  await flush();                                     // insertText applied; projection still rev 1 -> polling
  assert.equal(env.getLive(), '精修A 42');
  assert.equal(env.controller.getState().busy, true, 'still busy while projection pending');

  env.controller.cancel();                           // must clear the poll timer + invalidate reqId
  env.inputActions.bumpProjection();                 // projection finally reaches rev 2
  await flush();
  assert.equal(env.controller.getState().undoRecord, null, 'stale poll must NOT commit an old undo');
  assert.equal(env.controller.getState().busy, false);

  // a fresh request works cleanly afterwards
  assert.equal(env.controller.refine(), true);
  assert.equal(env.calls.length, 2);
});

test('Q05b: session switch during async projection clears the poll and old undo', async () => {
  const env = makeAsyncEnv();
  env.controller.refine();
  env.resolveIndex(0, { ok: true, refined: '精修A 42' });
  await flush();
  env.setSession('s2');
  env.controller.resetOnSession();
  env.inputActions.bumpProjection();
  await flush();
  assert.equal(env.controller.getState().undoRecord, null);
  assert.equal(env.controller.getState().busy, false);
});


test('attached files are never sent; refine and undo preserve current attachment identity and order', async () => {
  const files = ['image-1', 'document-2'];
  const env = makeEnv({ attachmentIds: files });
  assert.equal(env.controller.eligibility().eligible, true);
  assert.equal(env.controller.refine(), true);
  assert.deepEqual(JSON.parse(env.f.calls[0].opts.body), { text: '原始草稿 42' });
  const currentFiles = ['document-2', 'new-image-3'];
  env.inputActions.setAttachments(currentFiles);
  env.f.resolveWith({ ok: true, refined: '附件文字精修 42' });
  await flush();
  assert.equal(env.state.draft, '附件文字精修 42');
  assert.equal(env.state.attachmentIds, currentFiles, 'preserve current attachment state, not the old captured list');
  assert.equal(env.controller.undo(), true);
  assert.equal(env.state.draft, '原始草稿 42');
  assert.equal(env.state.attachmentIds, currentFiles);
});

test('attachment removal in-flight remains removed after refine and undo', async () => {
  const env = makeEnv({ attachmentIds: ['file-1'] });
  assert.equal(env.controller.refine(), true);
  env.inputActions.setAttachments([]);
  env.f.resolveWith({ ok: true, refined: '精修 42' });
  await flush();
  assert.equal(env.state.draft, '精修 42');
  assert.deepEqual(env.state.attachmentIds, []);
  assert.equal(env.controller.undo(), true);
  assert.deepEqual(env.state.attachmentIds, []);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('watchdog fires while the host hangs: busy clears and errorCode is timeout', async () => {
  // watchdogMs=20 — the host deadline (implied by the pending fetch) never fires,
  // so the client-side watchdog must abort and reset itself.
  const env = makeEnv({}, 20);
  assert.equal(env.controller.refine(), true);
  assert.equal(env.controller.getState().busy, true);
  await sleep(60);
  assert.equal(env.controller.getState().busy, false, 'busy must reset after watchdog');
  assert.equal(env.controller.getState().errorCode, 'timeout');
  // a late response after watchdog must be ignored entirely
  env.f.resolveWith({ ok: true, refined: 'late 精修 42' });
  await flush();
  assert.equal(env.state.draft, '原始草稿 42', 'late response after watchdog writes nothing');
});

test('user cancel beats the watchdog: errorCode stays aborted', async () => {
  const env = makeEnv({}, 20);
  assert.equal(env.controller.refine(), true);
  env.controller.cancel();
  await sleep(60); // watchdog window passes but cancel already cleared the timer
  assert.equal(env.controller.getState().busy, false);
  assert.equal(env.controller.getState().errorCode, 'aborted');
});

test('claimed command chip: only the body is sent and the chip is rebuilt atomically', async () => {
  const env = makeEnv({
    phase: 'claimed',
    draft: '/brainstorm 帮我整理三个方向',
    claim: { name: 'brainstorm', token: '/brainstorm ' },
    occurrences: [],
    attachmentIds: [],
    draftRev: 1
  });
  assert.equal(env.controller.refine(), true);
  assert.equal(env.f.calls.length, 1);
  assert.equal(JSON.parse(env.f.calls[0].opts.body).text, '帮我整理三个方向');

  env.f.resolveWith({ ok: true, refined: '请整理三个产品方向，并分别说明。' });
  await flush();
  assert.deepEqual(env.lastSetDraft(), {
    text: '/brainstorm 请整理三个产品方向，并分别说明。',
    references: [],
    command: { token: '/brainstorm ' }
  });
  assert.equal(env.state.draft, '/brainstorm 请整理三个产品方向，并分别说明。');

  assert.equal(env.controller.undo(), true);
  assert.deepEqual(env.lastSetDraft(), {
    text: '/brainstorm 帮我整理三个方向',
    references: [],
    command: { token: '/brainstorm ' }
  });
});

test('claimed command chip with a mismatched claim fails closed without network', () => {
  const env = makeEnv({
    phase: 'claimed',
    draft: '帮我整理三个方向',
    claim: { name: 'brainstorm', token: '/brainstorm ' },
    occurrences: [],
    attachmentIds: [],
    draftRev: 1
  });
  assert.equal(env.controller.refine(), false);
  assert.equal(env.f.calls.length, 0);
  assert.equal(env.controller.getState().errorCode, 'claim');
});
