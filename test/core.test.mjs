import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/refine-core.mjs';

test('assessEligibility allows plain prose', () => {
  assert.deepEqual(
    core.assessEligibility({ phase: 'plain', draft: '你好，请帮我写一封邮件', occurrences: [], attachmentIds: [] }),
    { eligible: true, code: 'ok' }
  );
});

test('assessEligibility rejects each boundary with a distinct code', () => {
  const base = { phase: 'plain', draft: 'x', occurrences: [], attachmentIds: [] };
  const cases = [
    [null, 'no-input'],
    [{ ...base, draft: 123 }, 'no-draft'],
    [{ ...base, phase: 'frozen' }, 'phase'],
    [{ ...base, draft: '   ' }, 'empty'],
    [{ ...base, draft: 'a'.repeat(core.MAX_INPUT_CHARS + 1) }, 'too-long'],
    [{ ...base, occurrences: undefined }, 'occurrences-unknown'],
    [{ ...base, attachmentIds: undefined }, 'attachments-unknown'],
    [{ ...base, claim: {} }, 'claim'],
    [{ ...base, draft: 'a > b' }, 'angle'],
    [{ ...base, draft: 'x\uE100' }, 'reference-chip'],
    [{ ...base, draft: 'x\uFFFC' }, 'reference-chip'],
  ];
  for (const [input, code] of cases) {
    const r = core.assessEligibility(input);
    assert.equal(r.eligible, false, 'expected ineligible for ' + JSON.stringify(input));
    assert.equal(r.code, code, 'expected code ' + code + ' for ' + JSON.stringify(input));
  }
});

test('assessEligibility allows reference chips when structured capture is available', () => {
  const base = { phase: 'plain', draft: '@a.txt 和 @dir/', occurrences: [{}, {}], attachmentIds: [] };
  // No capability hint: caller cannot prove structured capture is missing → allowed.
  assert.deepEqual(core.assessEligibility(base), { eligible: true, code: 'ok' });
  // Structured capture explicitly available → allowed.
  assert.deepEqual(core.assessEligibility(base, { structured: true }), { eligible: true, code: 'ok' });
  // Structured capture explicitly unavailable → fail closed with reference-chip.
  assert.deepEqual(core.assessEligibility(base, { structured: false }), { eligible: false, code: 'reference-chip' });
});

test('attachments allow text refinement but attachment-only drafts remain empty', () => {
  const base = { phase: 'plain', draft: '请分析附件中的内容', occurrences: [], attachmentIds: ['image-1', 'file-2'] };
  assert.deepEqual(core.assessEligibility(base), { eligible: true, code: 'ok' });
  assert.equal(core.assessEligibility({ ...base, draft: '  ' }).code, 'empty');
});

test('extractProtectedTokens finds code fences, inline code, urls and numbers with counts', () => {
  const text = 'Use `npm i` then see https://x.y/z and ```\ncode 123\n``` plus 3.14 and 42.';
  const tokens = core.extractProtectedTokens(text);
  const kinds = new Set(tokens.map((x) => x.kind));
  assert.ok(kinds.has('code'), 'code fence');
  assert.ok(kinds.has('inline'), 'inline code');
  assert.ok(kinds.has('url'), 'url');
  assert.ok(kinds.has('number'), 'number');
  const values = tokens.map((x) => x.value);
  assert.ok(values.includes('`npm i`'));
  assert.ok(values.includes('https://x.y/z'));
  assert.ok(values.includes('3.14'));
  assert.ok(values.includes('42'));
  for (const t of tokens) assert.equal(typeof t.count, 'number');
});

test('extractProtectedTokens counts repeated tokens', () => {
  const tokens = core.extractProtectedTokens('42 and 42 and 42');
  const n42 = tokens.find((t) => t.kind === 'number' && t.value === '42');
  assert.ok(n42);
  assert.equal(n42.count, 3);
});

test('validateRoundTrip flags lost protected tokens', () => {
  const original = 'run `make` on https://x.y/z then check 42 and 3.14';
  assert.equal(core.validateRoundTrip(original, original).ok, true);
  const bad = core.validateRoundTrip(original, 'run make on https://x.y/z then check 42');
  assert.equal(bad.ok, false);
  assert.ok(bad.missing.includes('`make`'));
  assert.ok(bad.missing.includes('3.14'));
});

// Q04 regressions: substring/edge-number and frequency loss.
test('Q04 validateRoundTrip rejects 42 -> 142 (substring is not preservation)', () => {
  const r = core.validateRoundTrip('value 42 here', 'value 142 here');
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes('42'));
});

test('Q04 validateRoundTrip rejects -20 -> 20 (sign change)', () => {
  const r = core.validateRoundTrip('temperature -20 today', 'temperature 20 today');
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes('-20'));
});

test('Q04 validateRoundTrip rejects 420 / 42a style embedding', () => {
  assert.equal(core.validateRoundTrip('count 42', 'count 420').ok, false);
  assert.equal(core.validateRoundTrip('count 42', 'count 42a').ok, false);
});

test('Q04 validateRoundTrip detects duplicate-token loss', () => {
  const original = 'run `go` and `go` then `rust`';
  const r = core.validateRoundTrip(original, 'run `go` then `rust`');
  assert.equal(r.ok, false);
  assert.ok(r.missing.some((m) => m.includes('`go`')), 'second inline-code occurrence lost');
});

test('Q04 validateRoundTrip keeps decimals distinct from integers', () => {
  assert.equal(core.validateRoundTrip('rate 3.14', 'rate 3').ok, false);
  assert.equal(core.validateRoundTrip('rate 3.14', 'rate 3.14').ok, true);
});

// Q04 (t7): letter-adjacent version/model identifiers are protected whole-token.
test('Q04 validateRoundTrip protects embedded version/model digits (v42 -> v142)', () => {
  assert.equal(core.validateRoundTrip('ship v42 now', 'ship v142 now').ok, false);
  assert.equal(core.validateRoundTrip('ship v42 now', 'ship v42 now').ok, true);
  assert.equal(core.validateRoundTrip('model A12 used', 'model A13 used').ok, false);
  assert.equal(core.validateRoundTrip('model A12 used', 'model A12 used').ok, true);
  // still rejects a bare substring change and keeps decimals whole
  assert.equal(core.validateRoundTrip('version 1.2.3 ok', 'version 1.2.4 ok').ok, false);
  // Chinese adjacency near digits is still caught
  assert.equal(core.validateRoundTrip('有42个', '有142个').ok, false);
});

// Q04b (t9): signed leading-dot decimals must be protected whole-token.
test('Q04b validateRoundTrip protects signed leading-dot decimals', () => {
  // .5 must not be silently reduced to 5
  const a = core.validateRoundTrip('阈值 .5', '阈值 5');
  assert.equal(a.ok, false);
  assert.ok(a.missing.includes('.5'));
  assert.equal(core.validateRoundTrip('阈值 .5', '阈值 .5').ok, true);
  // 5 must not become .5
  assert.equal(core.validateRoundTrip('阈值 5', '阈值 .5').ok, false);
  // the sign on a leading-dot decimal is preserved
  assert.equal(core.validateRoundTrip('偏移 -.5', '偏移 +.5').ok, false);
  assert.equal(core.validateRoundTrip('偏移 -.5', '偏移 -.5').ok, true);
  assert.equal(core.validateRoundTrip('偏移 +.5', '偏移 +.5').ok, true);
  // frequency of a leading-dot decimal is preserved
  const dup = core.validateRoundTrip('a .5 b .5', 'a .5 b');
  assert.equal(dup.ok, false);
  assert.ok(dup.missing.some((m) => m.includes('.5')));
  // regular ints / decimals / versions still behave (no regressions)
  assert.equal(core.validateRoundTrip('v42 3.14 7', 'v42 3.14 7').ok, true);
  assert.equal(core.validateRoundTrip('v42 3.14 7', 'v142 3.14 7').ok, false);
  assert.equal(core.validateRoundTrip('v42 3.14 7', 'v42 3.1 7').ok, false);
  assert.equal(core.validateRoundTrip('v42 3.14 7', 'v42 3.14 8').ok, false);
});

test('validateRefinedOutput enforces empty, length and token preservation', () => {
  assert.equal(core.validateRefinedOutput('a 1', '   ').reason, 'empty');
  assert.equal(core.validateRefinedOutput('a 1', 'b 1').ok, true);

  const lost = core.validateRefinedOutput('a 1', 'b 2');
  assert.equal(lost.ok, false);
  assert.equal(lost.reason, 'lost-tokens');
  assert.ok(lost.missing.includes('1'));

  const long = core.validateRefinedOutput('a', 'x'.repeat(core.MAX_OUTPUT_CHARS + 1));
  assert.equal(long.ok, false);
  assert.equal(long.reason, 'too-long');

  const ok = core.validateRefinedOutput(' a ', '  b  ');
  assert.equal(ok.ok, true);
  assert.equal(ok.refined, 'b');
});

test('validateRefineInput is authoritative on the server side', () => {
  assert.equal(core.validateRefineInput('hi').ok, true);
  assert.equal(core.validateRefineInput('   ').reason, 'empty');
  assert.equal(core.validateRefineInput(42).reason, 'not-string');
  assert.equal(core.validateRefineInput('a'.repeat(core.MAX_INPUT_CHARS + 1)).reason, 'too-long');
});

test('buildRefinePrompt embeds the draft and rules', () => {
  const p = core.buildRefinePrompt('草稿正文 42');
  assert.ok(p.system.includes('精修'));
  assert.ok(p.system.includes('保留原意'));
  assert.ok(p.user.includes('草稿正文 42'));
  assert.ok(p.user.includes('<<<DRAFT'));
});

// ---- placeholder helper units (protectTokens/restoreTokens retained for
// backward compatibility; no longer used by buildRefinePrompt / refineText) ----

test('protectTokens masks urls, absolute paths, hashes and versions, leaving numbers/Chinese intact', () => {
  const text = '见 https://example.com/docs/cache?q=1 与 C:\\Users\\me\\a.txt、/usr/local/bin、hash a1b2c3d、版本 0.2.2-rc.5，保留 800ms 与 0.3%。';
  const { masked, items } = core.protectTokens(text);
  // each targeted literal is gone from the masked text
  assert.ok(!masked.includes('https://example.com/docs/cache'), 'url masked');
  assert.ok(!masked.includes('C:\\Users\\me\\a.txt'), 'win path masked');
  assert.ok(!masked.includes('/usr/local/bin'), 'unix path masked');
  assert.ok(!masked.includes('a1b2c3d'), 'hash masked');
  assert.ok(!masked.includes('0.2.2-rc.5'), 'version masked');
  // ordinary numbers and Chinese are NOT masked
  assert.ok(masked.includes('800ms'), 'duration kept');
  assert.ok(masked.includes('0.3%'), 'percent kept');
  assert.ok(masked.includes('保留'), 'Chinese kept');
  // placeholders are unique and present
  const tokens = items.map((i) => i.token);
  assert.equal(new Set(tokens).size, tokens.length, 'placeholders unique');
  for (const t of tokens) assert.ok(masked.includes(t), 'placeholder in masked text');
  // original values are preserved for restoration
  const values = items.map((i) => i.value);
  assert.ok(values.includes('https://example.com/docs/cache?q=1'));
  assert.ok(values.includes('a1b2c3d'));
  assert.ok(values.includes('0.2.2-rc.5'));
});

test('protectTokens/restoreTokens roundtrip restores the exact original text', () => {
  const text = '访问 https://x.y/z 并核对 C:\\tmp\\log.txt 与 a1b2c3d、0.2.2-rc.5';
  const { masked, items } = core.protectTokens(text);
  assert.notEqual(masked, text, 'something was masked');
  const r = core.restoreTokens(masked, items);
  assert.equal(r.ok, true);
  assert.equal(r.value, text, 'restored byte-for-byte');
});

test('buildRefinePrompt sends the original text verbatim and requires literals be kept', () => {
  const draft = '看 https://example.com/a/b 并核对 C:\\tmp\\log.txt 与 v0.2.2-rc.5 后确认';
  const p = core.buildRefinePrompt(draft);
  // the raw, unmasked literals reach the user message unchanged (no masking path)
  assert.ok(p.user.includes('https://example.com/a/b'), 'raw url reaches the prompt');
  assert.ok(p.user.includes('C:\\tmp\\log.txt'), 'raw path reaches the prompt');
  assert.ok(p.user.includes('v0.2.2-rc.5'), 'raw version reaches the prompt');
  assert.ok(!/⟦KEEP_/.test(p.user), 'no placeholder tokens are emitted in user');
  assert.ok(!/⟦KEEP_/.test(p.system), 'no placeholder instruction in system');
  // the system still carries the verbatim technical-preservation requirement
  assert.match(p.system, /原样保留/);
});

test('restoreTokens rejects a dropped placeholder as lost-tokens', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const r = core.restoreTokens('no placeholder here', items);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'lost-tokens');
  assert.ok(r.missing.includes('https://x.y/z'));
});

test('restoreTokens collapses a duplicated placeholder to its first occurrence', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const t = items[0].token;
  const out = 'first ' + t + ' and again ' + t + ' end';
  const r = core.restoreTokens(out, items);
  assert.equal(r.ok, true);
  assert.equal(r.value.split('https://x.y/z').length - 1, 1, 'value restored exactly once');
  assert.ok(!r.value.includes(t), 'no placeholder token left');
});

test('restoreTokens rejects an extraneous placeholder token', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const extra = items[0].token + ' and ⟦KEEP_9⟧';
  const r = core.restoreTokens(extra, items);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'lost-tokens');
});

test('restoreTokens is a no-op when nothing was masked', () => {
  const r = core.restoreTokens('plain output', []);
  assert.equal(r.ok, true);
  assert.equal(r.value, 'plain output');
});

test('restoreTokens strips a trailing placeholder enumeration before counting', () => {
  const text = '先访问 https://x.y/a 再核对 https://x.y/b';
  const { items } = core.protectTokens(text);
  const t1 = items[0].token;
  const t2 = items[1].token;
  // In-place occurrences kept, then the model echoes them in a trailing list.
  const modelOut = '访问 ' + t1 + ' 并核对 ' + t2 + '。\n\n占位符：' + t1 + '、' + t2;
  const r = core.restoreTokens(modelOut, items);
  assert.equal(r.ok, true);
  assert.ok(!r.value.includes(t1) && !r.value.includes(t2), 'no placeholder tokens remain');
  assert.ok(r.value.includes('https://x.y/a') && r.value.includes('https://x.y/b'), 'values restored verbatim');
});

test('restoreTokens keeps the first occurrence when a token repeats in body text', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const t = items[0].token;
  const out = 'first ' + t + ' then later ' + t + ' end';
  const r = core.restoreTokens(out, items);
  assert.equal(r.ok, true);
  assert.equal(r.value.split('https://x.y/z').length - 1, 1, 'value restored exactly once');
  assert.ok(!r.value.includes(t), 'no placeholder token left');
});

test('restoreTokens restores a single normal occurrence', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const r = core.restoreTokens('见 ' + items[0].token + ' 完成', items);
  assert.equal(r.ok, true);
  assert.equal(r.value, '见 https://x.y/z 完成');
});

test('restoreTokens does not strip two real placeholders separated by Chinese text', () => {
  const text = '把 https://x.y/a 写到 https://x.y/b';
  const { items } = core.protectTokens(text);
  const t1 = items[0].token;
  const t2 = items[1].token;
  const out = t1 + ' 的文字再对照 ' + t2;
  const r = core.restoreTokens(out, items);
  assert.equal(r.ok, true);
  assert.equal(r.value, 'https://x.y/a 的文字再对照 https://x.y/b');
});

test('restoreTokens removes placeholder meta-discourse and restores the single echoed token', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const t = items[0].token;
  const modelOut = '访问 ' + t + ' 完成。\n\n占位符 ' + t + ' 必须保留，不要解释。';
  const r = core.restoreTokens(modelOut, items);
  assert.equal(r.ok, true);
  assert.equal(r.value.split('https://x.y/z').length - 1, 1, 'value restored exactly once');
  assert.ok(!r.value.includes(t), 'no placeholder token left');
  assert.ok(!/占位符/.test(r.value), 'meta sentence about placeholders removed');
});

test('restoreTokens preserves genuine user prose mentioning 占位符 without a KEEP marker', () => {
  const { items } = core.protectTokens('see https://x.y/z now');
  const t = items[0].token;
  const modelOut = '占位符只是说明性文字。访问 ' + t + ' 完成。';
  const r = core.restoreTokens(modelOut, items);
  assert.equal(r.ok, true);
  assert.ok(r.value.includes('占位符只是说明性文字'), 'user prose kept intact');
  assert.equal(r.value.split('https://x.y/z').length - 1, 1, 'value restored exactly once');
});

test('resolveRoute: fixed defaults ignore chat model and chat effort', () => {
  const expected = { provider: 'magpie', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'low' };
  assert.deepEqual(core.resolveRoute({}), expected);
  assert.deepEqual(core.resolveRoute({}, { provider: 'x', model: 'y', reasoningEffort: 'high' }), expected);
  assert.equal(core.DEFAULT_PROVIDER, 'magpie');
  assert.equal(core.DEFAULT_MODEL, 'auto/deepseek-v4.1-flash');
  assert.equal(core.DEFAULT_REASONING_EFFORT, 'low');
  // the literal 'default' effort must never re-introduce an effort-less call
  assert.deepEqual(core.resolveRoute({ reasoningEffort: 'default' }), expected);
  assert.throws(() => core.resolveRoute({ provider: 'p' }), /同时设置/);
  assert.throws(() => core.resolveRoute({ model: 'm' }), /同时设置/);
});

test('pickAvailableModel self-heals only inside the verified whitelist, never to group/*', () => {
  const catalog = [{ id: 'group/deepseek-v4.1-flash' }, { id: 'workbuddy/glm-5.3' }];
  // exact hit is kept (an explicit user choice is not a silent substitution)
  assert.equal(core.pickAvailableModel('group/deepseek-v4.1-flash', catalog), 'group/deepseek-v4.1-flash');
  // legacy workbuddy id missing and NO verified route is advertised → the
  // preferred id is kept as-is; we never substitute back into group/*
  assert.equal(core.pickAvailableModel('workbuddy/deepseek-v4.1-flash', catalog), 'workbuddy/deepseek-v4.1-flash');
  // unknown catalog keeps the preferred id
  assert.equal(core.pickAvailableModel('workbuddy/deepseek-v4.1-flash', []), 'workbuddy/deepseek-v4.1-flash');
  assert.equal(core.pickAvailableModel('workbuddy/deepseek-v4.1-flash', null), 'workbuddy/deepseek-v4.1-flash');
  // never substitutes an unrelated leaf when preferred leaf exists
  assert.equal(core.pickAvailableModel('workbuddy/glm-5.3', catalog), 'workbuddy/glm-5.3');
  // when the catalog advertises a VERIFIED route, the stale id heals INTO it
  const withVerified = [{ id: 'auto/deepseek-v4.1-flash-free' }, { id: 'x/y' }];
  assert.equal(core.pickAvailableModel('workbuddy/deepseek-v4.1-flash', withVerified), 'auto/deepseek-v4.1-flash-free');
  const bothVerified = [{ id: 'auto/deepseek-v4.1-flash-free' }, { id: 'auto/deepseek-v4.1-flash' }];
  // whitelist order wins: prefer the primary verified route
  assert.equal(core.pickAvailableModel('workbuddy/deepseek-v4.1-flash', bothVerified), 'auto/deepseek-v4.1-flash');
});

test('modelCandidates puts preferred first then verified fallbacks, never group/*', () => {
  assert.deepEqual(core.modelCandidates('workbuddy/deepseek-v4.1-flash'),
    ['workbuddy/deepseek-v4.1-flash', 'auto/deepseek-v4.1-flash']);
  // preferred is already verified: the other verified route stays as the one
  // allowed fallback (never more than one fallback, never group/*)
  assert.deepEqual(core.modelCandidates('auto/deepseek-v4.1-flash'),
    ['auto/deepseek-v4.1-flash', 'auto/deepseek-v4.1-flash-free']);
  assert.ok(core.MODEL_FALLBACKS.every((m) => !m.startsWith('group/')));
});

test('isUnknownModelError only matches model-configuration failures', () => {
  assert.equal(core.isUnknownModelError(new Error('pi-ai provider "magpie" has no configured model "x"')), true);
  assert.equal(core.isUnknownModelError(Object.assign(new Error('x'), { code: 'MODEL_NOT_FOUND' })), true);
  assert.equal(core.isUnknownModelError(Object.assign(new Error('aborted'), { code: 'ABORTED' })), false);
  assert.equal(core.isUnknownModelError(new Error('deadline exceeded')), false);
  assert.equal(core.isUnknownModelError(null), false);
});

test('Q10 explicit model uses fixed effort default rather than inheriting chat effort', () => {
  assert.deepEqual(
    core.resolveRoute({ provider: 'p', model: 'm' }, { provider: 'x', model: 'y', reasoningEffort: 'high' }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' }
  );
});

test('Q10 explicit reasoningEffort overrides fixed defaults', () => {
  assert.deepEqual(core.resolveRoute({ reasoningEffort: 'low' }),
    { provider: 'magpie', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'low' });
  assert.deepEqual(core.resolveRoute({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' });
});

test('Q10 normalizeConfig keeps provider/model/reasoningEffort', () => {  const cfg = core.normalizeConfig({ provider: 'p', model: 'm', reasoningEffort: 'high', timeoutMs: 1000 });
  assert.equal(cfg.provider, 'p');
  assert.equal(cfg.model, 'm');
  assert.equal(cfg.reasoningEffort, 'high');
  assert.equal(cfg.timeoutMs, core.MIN_TIMEOUT_MS);
  // empty strings dropped, not carried as ''
  const empty = core.normalizeConfig({ provider: '', reasoningEffort: '' });
  assert.equal(empty.provider, undefined);
  assert.equal(empty.reasoningEffort, undefined);
});

test('normalizeConfig clamps and defaults every bounded field', () => {
  const low = core.normalizeConfig({ timeoutMs: 5, maxTokens: 1, maxOutputChars: 10 });
  assert.equal(low.timeoutMs, core.MIN_TIMEOUT_MS);
  assert.equal(low.maxTokens, 256);
  assert.equal(low.maxOutputChars, 1000);

  const def = core.normalizeConfig(undefined);
  assert.equal(def.timeoutMs, core.DEFAULT_TIMEOUT_MS);
  assert.equal(def.maxTokens, core.DEFAULT_MAX_TOKENS);
  assert.equal(def.maxOutputChars, core.MAX_OUTPUT_CHARS);

  const high = core.normalizeConfig({ timeoutMs: 999999, maxTokens: 999999, maxOutputChars: 999999 });
  assert.equal(high.timeoutMs, core.MAX_TIMEOUT_MS);
  assert.equal(high.maxTokens, 32768);
  assert.equal(high.maxOutputChars, core.MAX_OUTPUT_CHARS);
});

test('watchdog default sits above the host deadline so the host fires first', () => {
  assert.equal(core.DEFAULT_WATCHDOG_MS, core.DEFAULT_TIMEOUT_MS + 5000);
  assert.ok(core.DEFAULT_WATCHDOG_MS <= core.DEFAULT_TIMEOUT_MS + 10000);
  // the watchdog default must stay within the host-clamp range so both bounds
  // stay coherent no matter how the config is later overridden
  assert.ok(core.DEFAULT_WATCHDOG_MS >= core.DEFAULT_TIMEOUT_MS);
});

test('undo store lifecycle: single-level, session-aware, edit-aware', () => {
  const st = core.createUndoState();
  assert.deepEqual(core.undoAvailability(st, { draft: 'x', sessionId: 's' }), { available: false, code: 'none' });

  core.recordUndo(st, { before: 'old', after: 'new', sessionId: 's' });
  assert.deepEqual(core.undoAvailability(st, { draft: 'new', sessionId: 's' }), { available: true, code: 'ok', before: 'old' });
  assert.equal(core.undoAvailability(st, { draft: 'new', sessionId: 'other' }).code, 'session');
  assert.equal(core.undoAvailability(st, { draft: 'edited', sessionId: 's' }).code, 'edited');

  // A second success replaces the record (only the latest is undoable).
  core.recordUndo(st, { before: 'v1', after: 'v2', sessionId: 's' });
  assert.deepEqual(core.undoAvailability(st, { draft: 'v2', sessionId: 's' }), { available: true, code: 'ok', before: 'v1' });

  core.clearUndo(st);
  assert.equal(core.undoAvailability(st, { draft: 'new' }).code, 'none');
});

// Q05: the ABA case - text edited back to `after` but revision moved on.
test('Q05 undoAvailability goes stale when afterRev no longer current', () => {
  const st = core.createUndoState();
  core.recordUndo(st, { before: 'old', after: 'new', sessionId: 's', afterRev: 5 });
  assert.equal(core.undoAvailability(st, { draft: 'new', sessionId: 's', draftRev: 5 }).available, true);
  const stale = core.undoAvailability(st, { draft: 'new', sessionId: 's', draftRev: 7 });
  assert.equal(stale.available, false);
  assert.equal(stale.code, 'stale');
});

test('isApplyAllowed guards stale / cross-session results', () => {
  assert.equal(core.isApplyAllowed({ sessionId: 's', draftRev: 3 }, { sessionId: 's', phase: 'plain', draftRev: 3 }), true);
  assert.equal(core.isApplyAllowed({ sessionId: 's', draftRev: 3 }, { sessionId: 's', phase: 'plain', draftRev: 4 }), false);
  assert.equal(core.isApplyAllowed({ sessionId: 's', draftRev: 3 }, { sessionId: 't', phase: 'plain', draftRev: 3 }), false);
  assert.equal(core.isApplyAllowed({ sessionId: 's', draftRev: 3 }, { sessionId: 's', phase: 'frozen', draftRev: 3 }), false);
  assert.equal(core.isApplyAllowed(null, { sessionId: 's' }), false);
});

test('parseRefineResponse normalizes success and failure bodies', () => {
  assert.deepEqual(core.parseRefineResponse({ ok: true, refined: ' hi ' }), { ok: true, refined: ' hi ' });
  const fail = core.parseRefineResponse({ ok: false, error: 'validation', reason: 'lost-tokens', missing: ['1'] });
  assert.equal(fail.ok, false);
  assert.equal(fail.error, 'validation');
  assert.deepEqual(fail.missing, ['1']);
  assert.equal(core.parseRefineResponse(null).error, 'bad-response');
  assert.equal(core.parseRefineResponse({ ok: true, refined: '   ' }).ok, false);
});

test('assessEligibility accepts a claimed command chip and checks its exact prefix', () => {
  const base = { phase: 'claimed', occurrences: [], attachmentIds: [] };
  assert.deepEqual(
    core.assessEligibility({ ...base, draft: '/brainstorm 帮我整理三个方向', claim: { name: 'brainstorm', token: '/brainstorm ' } }),
    { eligible: true, code: 'ok' }
  );
  assert.equal(
    core.assessEligibility({ ...base, draft: '/brainstorm ', claim: { name: 'brainstorm', token: '/brainstorm ' } }).code,
    'empty'
  );
  assert.equal(
    core.assessEligibility({ ...base, draft: '/brainstorm 帮我整理', claim: { name: 'brainstorm', token: '/other ' } }).code,
    'claim'
  );
  assert.equal(
    core.assessEligibility({ ...base, draft: '/brainstorm 帮我整理', claim: null }).code,
    'claim'
  );
});

test('isApplyAllowed accepts a claimed command only with a matching command prefix', () => {
  const captured = { sessionId: 's', draftRev: 3 };
  assert.equal(
    core.isApplyAllowed(captured, { sessionId: 's', phase: 'claimed', draft: '/brainstorm 整理', claim: { token: '/brainstorm ' }, draftRev: 3 }),
    true
  );
  assert.equal(
    core.isApplyAllowed(captured, { sessionId: 's', phase: 'claimed', draft: '整理', claim: { token: '/brainstorm ' }, draftRev: 3 }),
    false
  );
});
