import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  classifyError,
  createActiveRegistry,
  runWithDeadline,
  runOneCall,
  refineText,
} from '../index.js';
import { normalizeConfig } from '../src/refine-core.mjs';

async function* fromArray(arr) {
  for (const c of arr) yield c;
}

function makeLlm(chunks) {
  const calls = { prepare: [] };
  return {
    calls,
    async prepareCall(config) {
      calls.prepare.push(config);
      const resolved = { provider: config.provider, model: config.model, maxTokens: config.maxTokens };
      if (config.reasoningEffort !== undefined) resolved.reasoningEffort = config.reasoningEffort;
      return { config: resolved, stream: () => fromArray(chunks) };
    },
  };
}

// Returns a DIFFERENT chunks array per call (last one repeats) so a test can make
// the first call lose tokens and the correction retry succeed. Records prepare
// calls and every dispatched user message.
function makeLlmQueue(sequence, sentUsers) {
  const calls = { prepare: [] };
  let n = 0;
  return {
    calls,
    async prepareCall(config) {
      calls.prepare.push(config);
      const resolved = { provider: config.provider, model: config.model, maxTokens: config.maxTokens };
      if (config.reasoningEffort !== undefined) resolved.reasoningEffort = config.reasoningEffort;
      const chunks = sequence[Math.min(n, sequence.length - 1)];
      n += 1;
      return {
        config: resolved,
        stream: (opts) => {
          if (sentUsers) sentUsers.push(opts.messages[0].content[0].text);
          return fromArray(chunks);
        },
      };
    },
  };
}

const CONFIG = { maxTokens: 100, maxOutputChars: 30000 };

// ---- Q03: a finish chunk with kind 'stop' is required ----

test('Q03 runOneCall succeeds only with an explicit stop finish', async () => {
  const llm = makeLlm([
    { type: 'text-delta', text: 'Hello' },
    { type: 'text-delta', text: ' world' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const out = await runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG);
  assert.equal(out, 'Hello world');
});

test('Q03 runOneCall rejects a stream with no finish chunk (INCOMPLETE)', async () => {
  const llm = makeLlm([{ type: 'text-delta', text: 'partial only' }]);
  await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
    assert.equal(err.code, 'INCOMPLETE');
    return true;
  });
});

test('Q03 runOneCall maps error finish to LLM_ERROR with message', async () => {
  const llm = makeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]);
  await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
    assert.equal(err.code, 'LLM_ERROR');
    assert.match(err.message, /boom/);
    return true;
  });
});

test('Q03 runOneCall maps aborted finish to ABORTED', async () => {
  const llm = makeLlm([{ type: 'finish', reason: { kind: 'aborted' } }]);
  await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
    assert.equal(err.code, 'ABORTED');
    return true;
  });
});

test('Q03 runOneCall maps max-tokens finish to TRUNCATED', async () => {
  const llm = makeLlm([{ type: 'finish', reason: { kind: 'max-tokens' } }]);
  await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
    assert.equal(err.code, 'TRUNCATED');
    return true;
  });
});

test('Q03 runOneCall rejects unexpected finish kind (tool-calls)', async () => {
  const llm = makeLlm([{ type: 'finish', reason: { kind: 'tool-calls' } }]);
  await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
    assert.equal(err.code, 'BAD_FINISH');
    return true;
  });
});

// Q03 (t7): a finish frame WITHOUT a valid reason must NOT be treated as 'stop'.
test('Q03 runOneCall rejects finish frames lacking a valid reason (INCOMPLETE)', async () => {
  const variants = [
    [{ type: 'text-delta', text: 'x' }, { type: 'finish' }],
    [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: null }],
    [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: {} }],
    [{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: { kind: 123 } }],
  ];
  for (const chunks of variants) {
    const llm = makeLlm(chunks);
    await assert.rejects(runOneCall(llm, { provider: 'p', model: 'm' }, 'draft', CONFIG), (err) => {
      assert.equal(err.code, 'INCOMPLETE', 'finish without valid reason must be INCOMPLETE');
      return true;
    });
  }
});

test('Q10 runOneCall forwards reasoningEffort to prepareCall', async () => {
  const llm = makeLlm([{ type: 'text-delta', text: 'x' }, { type: 'finish', reason: { kind: 'stop' } }]);
  await runOneCall(llm, { provider: 'p', model: 'm', reasoningEffort: 'high' }, 'draft', CONFIG);
  assert.equal(llm.calls.prepare[0].reasoningEffort, 'high');
  assert.equal(llm.calls.prepare[0].provider, 'p');
});

// ---- Q06: distinct deadline vs client abort ----

test('Q06 runWithDeadline maps a deadline expiry to TIMEOUT', async () => {
  const task = (signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      const e = new Error('aborted by signal');
      e.name = 'AbortError';
      reject(e);
    });
  });
  await assert.rejects(runWithDeadline(task, { timeoutMs: 20 }), (err) => {
    assert.equal(err.code, 'TIMEOUT');
    return true;
  });
});

test('Q06 runWithDeadline passes through a task result', async () => {
  const value = await runWithDeadline(async () => 7, { timeoutMs: 1000 });
  assert.equal(value, 7);
});

// Q06 (t7): a task that IGNORES the abort signal must not return a late success.
test('Q06 runWithDeadline rejects a late success that ignores the deadline', async () => {
  const task = () => new Promise((resolve) => setTimeout(() => resolve('late-success'), 40));
  await assert.rejects(runWithDeadline(task, { timeoutMs: 10 }), (err) => {
    assert.equal(err.code, 'TIMEOUT');
    return true;
  });
});

// ---- Q07: registry-owned resources are aborted/cleared on dispose ----

test('Q07 createActiveRegistry.disposeAll aborts the controller, clears the timer, runs cleanup', async () => {
  const reg = createActiveRegistry();
  const ac = new AbortController();
  let fired = false;
  let cleaned = false;
  const timer = setTimeout(() => { fired = true; }, 10);
  const entry = { ac, timer, cleanup: () => { cleaned = true; } };
  reg.add(entry);
  assert.equal(reg.size(), 1);
  reg.disposeAll();
  assert.equal(ac.signal.aborted, true);
  assert.equal(cleaned, true);
  assert.equal(reg.size(), 0);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(fired, false, 'timer must be cleared by dispose');
});

test('Q07 disposing the registry aborts an in-flight runWithDeadline call', async () => {
  const reg = createActiveRegistry();
  const task = (signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      const e = new Error('aborted by signal');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const p = runWithDeadline(task, { timeoutMs: 10000, registry: reg });
  reg.disposeAll();
  await assert.rejects(p, (err) => {
    assert.equal(err.code, 'ABORTED');
    return true;
  });
});

test('Q07 disposing twice is harmless', () => {
  const reg = createActiveRegistry();
  reg.disposeAll();
  reg.disposeAll();
  assert.equal(reg.size(), 0);
});

// Q07 (t7): a task ignoring abort must not return a late success after dispose.
test('Q07 registry dispose rejects a late success from a task that ignores abort', async () => {
  const reg = createActiveRegistry();
  const task = () => new Promise((resolve) => setTimeout(() => resolve('late-success'), 40));
  const p = runWithDeadline(task, { timeoutMs: 10000, registry: reg });
  reg.disposeAll();
  await assert.rejects(p, (err) => {
    assert.equal(err.code, 'ABORTED');
    return true;
  });
});

// ---- classifyError mapping ----

test('classifyError maps codes to user-facing reasons', () => {
  const mk = (code, name) => Object.assign(new Error('x'), code ? { code } : {}, name ? { name } : {});
  assert.equal(classifyError(mk('TIMEOUT')), 'timeout');
  assert.equal(classifyError(mk('ABORTED')), 'aborted');
  assert.equal(classifyError(mk(null, 'AbortError')), 'aborted');
  assert.equal(classifyError(mk('TRUNCATED')), 'truncated');
  assert.equal(classifyError(mk('MAX_TOKENS')), 'truncated');
  assert.equal(classifyError(mk('NO_ROUTE')), 'no-route');
  assert.equal(classifyError(mk('INCOMPLETE')), 'incomplete');
  assert.equal(classifyError(mk('SOMETHING')), 'llm-error');
  assert.equal(classifyError(null), 'failed');
});

// ---- shared operation refineText ----

test('refineText returns validated refined text on success', async () => {
  const llm = makeLlm([
    { type: 'text-delta', text: '请帮我整理清楚。\n\n- 42' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const services = { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'jxcz', model: 'gpt-6.1-sol' }) } };
  const result = await refineText(services, normalizeConfig({}), '请帮我 42', undefined);
  assert.equal(result.ok, true);
  assert.ok(result.refined.includes('42'));
});

// Regression: exercise the actual prepared-call payload, not only prompt construction.
test('refinement dispatches reconstruction instructions and the unmodified diagnostic draft', async () => {
  const draft = '现在有一个很严重的问题：我的 magpie 里 hy4 用量已满，但连带着 ds4.1f 等其他模型也不能用了。我初步推断这与你的修改有关，请检查一下。';
  const expected = '请排查 magpie 中 hy4 用量已满后，ds4.1f 等其他模型也受影响的问题，并验证该异常是否与近期修改有关。请提供排查依据、结论及处理建议。';
  let dispatched;
  const llm = {
    async prepareCall(config) {
      return {
        config,
        stream(options) {
          dispatched = options;
          return fromArray([{ type: 'text-delta', text: expected }, { type: 'finish', reason: { kind: 'stop' } }]);
        },
      };
    },
  };
  const result = await refineText({ llm }, normalizeConfig({}), draft);
  assert.equal(result.ok, true);
  assert.equal(result.refined, expected);
  assert.equal(dispatched.provider, 'magpie');
  assert.equal(dispatched.model, 'auto/deepseek-v4.1-flash');
  assert.equal(dispatched.reasoningEffort, 'low');
  assert.match(dispatched.system, /提示词重构/);
  assert.match(dispatched.system, /待验证假设/);
  assert.match(dispatched.system, /不添加通用.*清单/);
  assert.ok(!dispatched.system.includes('my magpie') && !dispatched.system.includes('ds4.1f'), 'instructions must generalize rather than hardcode the reported example');
  assert.equal(dispatched.messages.length, 1);
  const sentDraft = dispatched.messages[0].content[0].text;
  assert.ok(sentDraft.endsWith('<<<DRAFT\n' + draft + '\nDRAFT>>>'), 'draft and uncertainty must reach the editor unchanged');
});

test('refineText uses fixed defaults without reading the global chat model', async () => {
  const llm = makeLlm([{ type: 'text-delta', text: 'refined' }, { type: 'finish', reason: { kind: 'stop' } }]);
  const services = { llm, agentDefaultModel: { currentSelection: () => { throw new Error('must not consult chat model'); } } };
  assert.equal((await refineText(services, normalizeConfig({}), 'hello', undefined)).ok, true);
  assert.deepEqual(llm.calls.prepare[0], { provider: 'magpie', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'low', maxTokens: 8192 });
});

test('refineText self-heals a stale model id only into a verified route from the live provider catalog', async () => {
  const calls = [];
  const llm = {
    async listModels(provider) {
      assert.equal(provider, 'magpie');
      return [{ id: 'auto/deepseek-v4.1-flash-free', name: 'verified free route' }, { id: 'workbuddy/glm-5.3' }];
    },
    async prepareCall(config) {
      calls.push(config);
      return { config, stream: () => fromArray([{ type: 'text-delta', text: 'refined' }, { type: 'finish', reason: { kind: 'stop' } }]) };
    },
  };
  const cfg = normalizeConfig({ provider: 'magpie', model: 'workbuddy/deepseek-v4.1-flash' });
  const result = await refineText({ llm }, cfg, 'hello', undefined);
  assert.equal(result.ok, true);
  assert.equal(calls[0].model, 'auto/deepseek-v4.1-flash-free');
});

test('refineText self-heal never substitutes the hanging group/* route', async () => {
  const lm2 = {
    async listModels(provider) {
      return [{ id: 'group/deepseek-v4.1-flash' }, { id: 'workbuddy/glm-5.3' }];
    },
    async prepareCall(config) {
      lm2.calls = lm2.calls || [];
      lm2.calls.push(config);
      return { config, stream: () => fromArray([{ type: 'text-delta', text: 'refined' }, { type: 'finish', reason: { kind: 'stop' } }]) };
    },
  };
  const cfg = normalizeConfig({ provider: 'magpie', model: 'workbuddy/deepseek-v4.1-flash' });
  const result = await refineText({ llm: lm2 }, cfg, 'hello', undefined);
  assert.equal(result.ok, true);
  // preferred id is kept (not offered again), but the group route is never a target
  assert.equal(lm2.calls[0].model, 'workbuddy/deepseek-v4.1-flash');
});

test('refineText retries the verified fallback when the provider rejects an unknown model', async () => {
  const calls = [];
  const llm = {
    async prepareCall(config) {
      calls.push(config);
      if (config.model === 'workbuddy/deepseek-v4.1-flash') {
        const e = new Error('pi-ai provider "magpie" has no configured model "workbuddy/deepseek-v4.1-flash"');
        e.code = 'MODEL_NOT_FOUND';
        throw e;
      }
      return { config, stream: () => fromArray([{ type: 'text-delta', text: 'refined' }, { type: 'finish', reason: { kind: 'stop' } }]) };
    },
  };
  const cfg = normalizeConfig({ provider: 'magpie', model: 'workbuddy/deepseek-v4.1-flash' });
  const result = await refineText({ llm }, cfg, 'hello', undefined);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((c) => c.model), ['workbuddy/deepseek-v4.1-flash', 'auto/deepseek-v4.1-flash']);
});

test('refineText does not retry on abort/timeout errors', async () => {
  const calls = [];
  const llm = {
    async prepareCall(config) {
      calls.push(config);
      const e = new Error('aborted');
      e.code = 'ABORTED';
      throw e;
    },
  };
  await assert.rejects(refineText({ llm }, normalizeConfig({}), 'hello', undefined), (err) => {
    assert.equal(err.code, 'ABORTED');
    return true;
  });
  assert.equal(calls.length, 1);
});

test('refineText retries once with the missing-token notice when protected tokens are lost, then succeeds', async () => {
  const sentUsers = [];
  const llm = makeLlmQueue([
    [{ type: 'text-delta', text: '没有任何数字的改写' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'text-delta', text: '请保留数字 42。' }, { type: 'finish', reason: { kind: 'stop' } }],
  ], sentUsers);
  const result = await refineText({ llm }, normalizeConfig({}), '请保留 42', undefined);
  assert.equal(result.ok, true);
  assert.ok(result.refined.includes('42'));
  assert.equal(llm.calls.prepare.length, 2, 'exactly one correction retry');
  // the retry's user message must name the lost token and demand verbatim retention
  assert.match(sentUsers[1], /逐字原样保留/);
  assert.match(sentUsers[1], /- 42/);
});

test('refineText keeps lost-tokens when the single correction retry still loses tokens (2 calls, no more)', async () => {
  const llm = makeLlm([
    { type: 'text-delta', text: '没有任何数字的改写' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const services = { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'jxcz', model: 'gpt-6.1-sol' }) } };
  const result = await refineText(services, normalizeConfig({}), '42', undefined);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'lost-tokens');
  assert.equal(llm.calls.prepare.length, 2, 'retry once, then stop at lost-tokens (never a third call)');
});

test('refineText does not retry when the refined output is too long', async () => {
  const llm = makeLlm([
    { type: 'text-delta', text: 'a'.repeat(20) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  // raw config: maxOutputChars=5 so a 20-char output is 'too-long'; not normalized
  // (normalizeConfig would clamp to >=1000).
  const result = await refineText({ llm }, { maxTokens: 50, maxOutputChars: 5 }, 'hello', undefined);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'too-long');
  assert.equal(llm.calls.prepare.length, 1, 'too-long must NOT trigger a retry');
});

// ---- raw-text direct end-to-end through refineText (no placeholder masking) ----

test('refineText sends the raw url to the model and keeps it when preserved', async () => {
  const sentUsers = [];
  const url = 'https://example.com/docs/cache';
  const draft = '请看 ' + url + ' 然后总结要点';
  const llm = makeLlmQueue([
    [{ type: 'text-delta', text: '请查看 ' + url + ' 的内容并总结要点。' }, { type: 'finish', reason: { kind: 'stop' } }],
  ], sentUsers);
  const result = await refineText({ llm }, normalizeConfig({}), draft, undefined);
  assert.equal(result.ok, true);
  assert.ok(result.refined.includes(url), 'the exact url must survive');
  assert.equal(llm.calls.prepare.length, 1, 'single call when the url is preserved');
  assert.ok(sentUsers[0].includes(url), 'the raw url is delivered to the model (no masking)');
  assert.ok(!/⟦KEEP_/.test(sentUsers[0]), 'no placeholder tokens are ever sent');
});

test('refineText keeps lost-tokens when the model drops the url in both calls (2 calls, no more)', async () => {
  const url = 'https://example.com/docs/cache';
  const draft = '请看 ' + url + ' 然后总结要点';
  const llm = makeLlm([
    { type: 'text-delta', text: '请查看资料并总结要点。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  const result = await refineText({ llm }, normalizeConfig({}), draft, undefined);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'lost-tokens');
  assert.ok(Array.isArray(result.missing) && result.missing.includes(url), 'missing reports the dropped literal value');
  assert.equal(llm.calls.prepare.length, 2, 'one correction retry, then stop at lost-tokens');
});

test('refineText long draft direct: url, path and version preserved in output -> ok', async () => {
  const url = 'https://example.com/docs/cache?q=1';
  const winPath = 'C:\\Users\\me\\project\\config.yaml';
  const version = '0.2.2-rc.5';
  const draft = '请复核 ' + url + ' 里的缓存策略，对照 ' + winPath + ' 的版本 ' + version + ' 是否一致，'
    + '并说明 /usr/local/bin/prompt-refiner 的部署位置、hash a1b2c3d 归属，以及 800ms 超时与 0.3% 阈值的影响。'
    + '要求逐条给出结论，不要改动任何技术标识。';
  const refined = '请复核 ' + url + ' 中的缓存策略，对照 ' + winPath + ' 的版本 ' + version
    + ' 是否一致，并说明 /usr/local/bin/prompt-refiner 的部署位置、hash a1b2c3d 的归属，以及 800ms 超时与 0.3% 阈值的影响。请逐条给出结论，不要改动任何技术标识。';
  const sentUsers = [];
  const llm = makeLlmQueue([
    [{ type: 'text-delta', text: refined }, { type: 'finish', reason: { kind: 'stop' } }],
  ], sentUsers);
  const result = await refineText({ llm }, normalizeConfig({}), draft, undefined);
  assert.equal(result.ok, true);
  assert.ok(result.refined.includes(url), 'url preserved');
  assert.ok(result.refined.includes(winPath), 'windows path preserved');
  assert.ok(result.refined.includes(version), 'version preserved');
  assert.equal(llm.calls.prepare.length, 1, 'single call, no retry needed');
  assert.ok(sentUsers[0].includes(url), 'raw url reaches the model');
});

// Deployment regression: directory-linked plugins must register tools without
// resolving a Host package from the workspace's node_modules.
function toolHarness(llm) {
  const registered = new Map();
  const cleanups = [];
  const services = {
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'model' }) },
  };
  const scope = {
    get: (key) => services[key],
    tools: {
      register(definition) {
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
    effect(fn) { cleanups.push(fn()); },
  };
  apply({ inject(deps, fn) { if (deps.includes('tools')) fn(scope); } }, {});
  return { registered, cleanups };
}

test('deployment: linked package registers a raw JSON Schema tool and disposes it', async () => {
  const { registered, cleanups } = toolHarness(makeLlm([
    { type: 'text-delta', text: '请保留数字 42，并整理结构。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const tool = registered.get('prompt_refine');
  assert.ok(tool, 'registration must not depend on importing Host packages');
  assert.deepEqual(tool.parameters, {
    type: 'object',
    properties: { text: { type: 'string', description: '待精修的纯文本草稿' } },
    required: ['text'],
  });
  const result = await tool.execute({ text: '请保留 42' }, { signal: new AbortController().signal });
  assert.equal(result.refined, '请保留数字 42，并整理结构。');
  assert.deepEqual(tool.output.render({}, result), [{ type: 'text', text: result.refined }]);
  await assert.rejects(tool.execute({ text: 42 }, {}), /ineligible/);
  await Promise.resolve();
  for (const dispose of cleanups) if (typeof dispose === 'function') dispose();
  assert.equal(registered.size, 0);
});

test('deployment: tool abort signal prevents late successful model output', async () => {
  const { registered, cleanups } = toolHarness(makeLlm([
    { type: 'text-delta', text: 'late' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(registered.get('prompt_refine').execute({ text: 'draft' }, { signal: ac.signal }),
    (err) => err.code === 'ABORTED');
  await Promise.resolve();
  for (const dispose of cleanups) if (typeof dispose === 'function') dispose();
});
