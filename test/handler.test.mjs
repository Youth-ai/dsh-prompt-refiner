import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { apply, name } from '../index.js';

// Drives the ACTUAL HTTP route handlers that apply() registers, with fake
// request/response objects and a fake cordis ctx. This is a real handler-level
// regression suite (not string assertions on the source).

async function* fromArray(arr) {
  for (const c of arr) yield c;
}

function makeLlm(chunks) {
  return {
    async prepareCall(config) {
      const resolved = { provider: config.provider, model: config.model, maxTokens: config.maxTokens };
      if (config.reasoningEffort !== undefined) resolved.reasoningEffort = config.reasoningEffort;
      return {
        config: resolved,
        stream: (opts) => (typeof chunks === 'function' ? chunks(opts) : fromArray(chunks)),
      };
    },
  };
}

function makeCtx(services) {
  const routes = {};
  const cleanups = [];
  const scopeWeb = {
    get: (n) => services[n],
    webServer: {
      register(spec) {
        routes[spec.path] = spec;
        return () => { delete routes[spec.path]; };
      },
    },
    effect(fn) {
      const d = fn();
      cleanups.push(d);
      return d;
    },
    tools: undefined,
  };
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('webServer')) cb(scopeWeb);
      // Intentionally do NOT provide 'tools' scope: models the optional tool
      // being absent; the plugin must still register the web route.
    },
  };
  return { ctx, routes, cleanups };
}

function makeReq(method, body, headers) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers || { host: '127.0.0.1:54094' };
  req.destroy = () => {};
  process.nextTick(() => {
    if (body !== undefined) {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      req.emit('data', Buffer.from(raw));
    }
    req.emit('end');
  });
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.writableEnded = false;
  res.body = null;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (b) => { res.body = b; res.writableEnded = true; res.emit('finish'); };
  return res;
}

const STREAM = [{ type: 'text-delta', text: '整理后的 42' }, { type: 'finish', reason: { kind: 'stop' } }];

function servicesWith(chunks) {
  return {
    llm: makeLlm(chunks),
    agentDefaultModel: { currentSelection: () => ({ provider: 'jxcz', model: 'gpt-6.1-sol' }) },
  };
}

test('handler: POST /prompt-refiner/refine returns refined text (silent success)', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('POST', { text: '请帮我 42' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok(body.refined.includes('42'));
});

test('handler: same-origin guard rejects cross-site (403)', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('POST', { text: 'hi 42' }, { host: '127.0.0.1:54094', 'sec-fetch-site': 'cross-site' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  assert.equal(res.statusCode, 403);
});

test('handler: non-POST is rejected (405)', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('GET', undefined);
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  assert.equal(res.statusCode, 405);
});

test('handler: invalid JSON is rejected (400)', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('POST', '{not json');
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  assert.equal(res.statusCode, 400);
});

test('handler: ineligible draft is rejected (422)', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('POST', { text: '   ' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  assert.equal(res.statusCode, 422);
  const body = JSON.parse(res.body);
  assert.equal(body.error, 'ineligible');
  assert.equal(body.reason, 'empty');
});

test('handler: validation failure (lost tokens) is reported, not written (200 ok:false)', async () => {
  const { ctx, routes } = makeCtx(servicesWith([{ type: 'text-delta', text: '没有数字' }, { type: 'finish', reason: { kind: 'stop' } }]));
  apply(ctx, {});
  const req = makeReq('POST', { text: '请帮我 42' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'validation');
  assert.equal(body.reason, 'lost-tokens');
});

// Q04b (t9): the real POST handler must reject a leading-dot decimal change.
test('handler Q04b: leading-dot decimal .5 -> 5 is rejected as validation', async () => {
  const { ctx, routes } = makeCtx(servicesWith([{ type: 'text-delta', text: '阈值 5' }, { type: 'finish', reason: { kind: 'stop' } }]));
  apply(ctx, {});
  const req = makeReq('POST', { text: '阈值 .5' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'validation');
  assert.equal(body.reason, 'lost-tokens');
  assert.ok(body.missing.includes('.5'));
});

test('handler Q04b: unchanged leading-dot decimal passes', async () => {
  const { ctx, routes } = makeCtx(servicesWith([{ type: 'text-delta', text: '阈值 .5' }, { type: 'finish', reason: { kind: 'stop' } }]));
  apply(ctx, {});
  const req = makeReq('POST', { text: '阈值 .5' });
  const res = makeRes();
  await routes['/prompt-refiner/refine'].handler(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok(body.refined.includes('.5'));
});

test('handler: plugin dispose aborts an in-flight model call (no late success)', async () => {
  // llm.stream hangs forever and ignores the signal; only the plugin registry
  // abort (via the route disposer) can unblock the handler.
  const hanging = () => (async function* () { await new Promise(() => {}); })();
  const { ctx, routes, cleanups } = makeCtx(servicesWith(hanging));
  apply(ctx, {});
  const req = makeReq('POST', { text: '请帮我 42' });
  const res = makeRes();
  const p = routes['/prompt-refiner/refine'].handler(req, res);
  // Let the handler finish the (possibly cold) trigger-catalog scan and reach
  // the model call, then dispose the plugin.
  await new Promise((r) => setTimeout(r, 150));
  for (const d of cleanups) { if (typeof d === 'function') d(); }
  await p;
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'aborted');
});

test('handler: GET /prompt-refiner/status reports plugin + tool availability', async () => {
  const { ctx, routes } = makeCtx(servicesWith(STREAM));
  apply(ctx, {});
  const req = makeReq('GET', undefined);
  const res = makeRes();
  await routes['/prompt-refiner/status'].handler(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.plugin, name);
  assert.ok('tool' in body);
  assert.equal(body.route, '/prompt-refiner/refine');
});
