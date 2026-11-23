/**
 * prompt-refiner — Host plugin.
 *
 * One shared business operation (`refineText`) with two explicit callers:
 *  1. A silent same-origin HTTP route `POST /prompt-refiner/refine` called by the
 *     composer buttons (no chat turn, no session events).
 *  2. An agent tool `prompt_refine` (explicitly invoked by a model) that returns
 *     the refined TEXT — it never writes the client draft itself. The approved
 *     design requires the shared Host operation to be usable by a matching agent
 *     tool, so it is kept; only an explicit call returns text.
 *
 * Tool registration is NOT silently best-effort: a `GET /prompt-refiner/status`
 * route plus a console warning expose whether the tool registered or why it is
 * unavailable, so availability/failure is observable.
 *
 * The route is intentionally silent so the main chat record is not touched. The
 * plugin uses injected services and the public raw ToolDefinition contract,
 * keeping local-directory installation independent of Host package resolution.
 */

import {
  normalizeConfig,
  resolveRoute,
  pickAvailableModel,
  modelCandidates,
  isUnknownModelError,
  validateRefineInput,
  validateRefinedOutput,
  buildRefinePrompt,
} from './src/refine-core.mjs';
import { loadTriggerCatalog, selectTriggerLiterals } from './src/trigger-catalog.mjs';

export const name = '@local/prompt-refiner';

const ROUTE_PATH = '/prompt-refiner/refine';
const STATUS_PATH = '/prompt-refiner/status';
const MODELS_PATH = '/prompt-refiner/models';
const MODEL_PATH = '/prompt-refiner/model';
const MAX_BODY_BYTES = 512 * 1024;
const MODEL_CATALOG_TTL_MS = 15_000;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('body-too-large'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('bad-json'));
      }
    });
    req.on('error', reject);
  });
}

/** Same-origin guard (avoid relying on any external helper module). */
function sameOriginAllowed(req) {
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === 'null') return false;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Map a thrown error to a stable, user-facing failure code.
 * @param {any} err
 * @returns {string}
 */
export function classifyError(err) {
  if (!err) return 'failed';
  if (err.code === 'TIMEOUT') return 'timeout';
  if (err.name === 'AbortError' || err.code === 'ABORTED') return 'aborted';
  if (err.code === 'TRUNCATED' || err.code === 'MAX_TOKENS') return 'truncated';
  if (err.code === 'NO_ROUTE') return 'no-route';
  if (err.code === 'INCOMPLETE') return 'incomplete';
  return 'llm-error';
}

/**
 * Track in-flight request resources so a plugin dispose (unload/HMR) can abort
 * model calls and clear timers/listeners instead of leaking them.
 * Entries are objects: { ac?: AbortController, timer?: any, cleanup?: () => void, timedOut?: boolean }.
 */
export function createActiveRegistry() {
  const set = new Set();
  return {
    add(entry) { set.add(entry); },
    remove(entry) { set.delete(entry); },
    size() { return set.size; },
    disposeAll() {
      for (const entry of set) {
        try {
          if (entry.timer) clearTimeout(entry.timer);
          if (typeof entry.cleanup === 'function') entry.cleanup();
          if (entry.ac) entry.ac.abort();
        } catch { /* ignore */ }
      }
      set.clear();
    },
  };
}

/**
 * Run a task with a bounded deadline, registering its timer/controller in an
 * optional registry so disposal aborts it. Distinguishes a deadline expiry
 * (code TIMEOUT) from an external/client abort (code ABORTED) from inner errors.
 * @param {(signal: AbortSignal) => Promise<any>} task
 * @param {{ timeoutMs: number, registry?: ReturnType<typeof createActiveRegistry>, entry?: object }} opts
 */
export async function runWithDeadline(task, opts = {}) {
  const ac = new AbortController();
  const entry = opts.entry || {};
  entry.ac = ac;
  entry.timedOut = false;
  entry.timer = setTimeout(() => {
    entry.timedOut = true;
    try { ac.abort(); } catch { /* ignore */ }
  }, opts.timeoutMs);

  // Optional external signal (e.g. an agent tool's exec.signal) also aborts us.
  const prevCleanup = typeof entry.cleanup === 'function' ? entry.cleanup : null;
  let onExternal = null;
  if (opts.signal) {
    if (opts.signal.aborted) {
      try { ac.abort(); } catch { /* ignore */ }
    } else {
      onExternal = () => { try { ac.abort(); } catch { /* ignore */ } };
      try { opts.signal.addEventListener('abort', onExternal, { once: true }); } catch { /* ignore */ }
    }
  }

  // A promise that rejects the moment the controller aborts. Racing the task
  // against it guarantees we stop waiting even if the task ignores the signal,
  // and that a late success arriving after deadline/dispose is never returned.
  let onAbort = null;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => {
      const e = new Error('aborted'); e.name = 'AbortError'; e.code = 'ABORTED';
      reject(e);
    };
    if (ac.signal.aborted) { onAbort(); return; }
    try { ac.signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
  });

  entry.cleanup = () => {
    if (prevCleanup) { try { prevCleanup(); } catch { /* ignore */ } }
    if (onExternal && opts.signal) { try { opts.signal.removeEventListener('abort', onExternal); } catch { /* ignore */ } }
  };
  if (opts.registry) opts.registry.add(entry);

  try {
    const value = await Promise.race([Promise.resolve().then(() => task(ac.signal)), abortPromise]);
    if (entry.timedOut) { const e = new Error('deadline exceeded'); e.code = 'TIMEOUT'; throw e; }
    if (ac.signal.aborted) { const e = new Error('aborted'); e.code = 'ABORTED'; throw e; }
    return value;
  } catch (err) {
    if (entry.timedOut) { const e = new Error('deadline exceeded'); e.code = 'TIMEOUT'; throw e; }
    if (ac.signal.aborted) { const e = new Error('aborted'); e.code = 'ABORTED'; throw e; }
    if (err && err.code) throw err;
    const e = new Error(err && err.message ? err.message : 'error');
    e.code = 'LLM_ERROR';
    throw e;
  } finally {
    if (entry.timer) clearTimeout(entry.timer);
    if (onAbort) { try { ac.signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    if (typeof entry.cleanup === 'function') { try { entry.cleanup(); } catch { /* ignore */ } }
    if (opts.registry) opts.registry.remove(entry);
  }
}

/**
 * Run exactly one prepared LLM call and return the concatenated text.
 * A `finish` chunk with kind 'stop' is REQUIRED: a stream that ends without a
 * finish (or with any non-stop reason) is treated as an incomplete/failed call.
 */
export async function runOneCall(llm, route, text, config, signal, promptOpts) {
  const callConfig = {
    provider: route.provider,
    model: route.model,
    maxTokens: config.maxTokens,
  };
  // `default` selects provider defaults by omitting a concrete effort override.
  if (route.reasoningEffort !== undefined && route.reasoningEffort !== 'default') {
    callConfig.reasoningEffort = route.reasoningEffort;
  }

  const call = await llm.prepareCall(callConfig, signal);
  const prompt = buildRefinePrompt(text, {
    maxOutputChars: config.maxOutputChars,
    missing: promptOpts && promptOpts.missing,
    triggers: promptOpts && promptOpts.triggers,
  });
  const messages = [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }];

  let out = '';
  let gotFinish = false;
  let finishReason = null;
  const stream = call.stream({
    ...call.config,
    messages,
    system: prompt.system,
    purpose: 'prompt-refiner',
    signal,
  });
  for await (const chunk of stream) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta') {
      out += typeof chunk.text === 'string' ? chunk.text : '';
    } else if (chunk.type === 'finish') {
      gotFinish = true;
      // Do NOT default a missing reason to 'stop'. Only an explicit reason
      // object with kind 'stop' counts as a complete call.
      finishReason = chunk.reason && typeof chunk.reason === 'object' ? chunk.reason : null;
    }
  }

  if (!finishReason || typeof finishReason.kind !== 'string') {
    const e = new Error(gotFinish
      ? '模型 finish 帧缺少有效的终止原因（输出不完整）'
      : '模型流结束但未收到 finish 终止帧（输出不完整）');
    e.code = 'INCOMPLETE';
    throw e;
  }
  if (finishReason.kind === 'error') {
    const e = new Error(finishReason.failure && finishReason.failure.message ? finishReason.failure.message : 'LLM error');
    e.code = 'LLM_ERROR';
    throw e;
  }
  if (finishReason.kind === 'aborted') {
    const e = new Error(finishReason.failure && finishReason.failure.message ? finishReason.failure.message : 'aborted');
    e.code = 'ABORTED';
    throw e;
  }
  if (finishReason.kind === 'max-tokens') {
    const e = new Error('模型输出被截断（max-tokens）');
    e.code = 'TRUNCATED';
    throw e;
  }
  if (finishReason.kind !== 'stop') {
    const e = new Error('unexpected finish reason: ' + String(finishReason.kind));
    e.code = 'BAD_FINISH';
    throw e;
  }
  return out;
}

/**
 * The single shared business operation. Resolves the route, runs one bounded LLM
 * call, and validates the output. Throws on route/LLM failure (with a code);
 * returns the validator result ({ ok, reason, refined?, missing? }) otherwise.
 * @param {{ llm: any, triggers?: string[] }} services
 * @param {{ timeoutMs: number, maxTokens: number, maxOutputChars: number, provider?: string, model?: string, reasoningEffort?: string }} config
 * @param {string} text
 * @param {AbortSignal|undefined} signal
 */
export async function refineText(services, config, text, signal) {
  let route;
  try {
    route = resolveRoute(config);
  } catch (e) {
    const err = new Error(e && e.message ? e.message : 'no route');
    err.code = 'NO_ROUTE';
    throw err;
  }
  const llm = services.llm;
  // Build the ordered candidate list. Prefer the live catalog so a renamed
  // model id (the buttons used to hard-code workbuddy/deepseek-v4.1-flash, later
  // renamed to group/deepseek-v4.1-flash) self-heals instead of failing every
  // call with "provider has no configured model".
  let candidates = modelCandidates(route.model);
  if (llm && typeof llm.listModels === 'function') {
    try {
      const models = await withTimeout(Promise.resolve(llm.listModels(route.provider)), CATALOG_TIMEOUT_MS);
      const picked = pickAvailableModel(route.model, models);
      if (typeof picked === 'string' && picked.length > 0) {
        candidates = [picked, ...candidates.filter((m) => m !== picked)];
      }
    } catch { /* catalog unavailable: fall back to ordered candidates */ }
  }

  // Send the original draft text verbatim. Real-gateway evidence showed masking
  // long drafts with ⟦KEEP_n⟧ made the model drop or rewrite the whole block, so
  // direct text plus the existing validateRefinedOutput check preserves technical
  // literals (URLs, paths, versions, hashes) far more reliably.


  // Hard cap on TOTAL model calls. Unknown-model route switching AND the single
  // lost-tokens correction retry all draw from this budget; never exceed 2.
  const MAX_CALLS = 2;
  let calls = 0;
  let candidateIndex = 0;
  let lastErr = null;
  let missingForRetry = null; // non-null only for the lost-tokens correction call

  while (calls < MAX_CALLS) {
    const model = candidates[Math.min(candidateIndex, candidates.length - 1)];
    let refined;
    try {
      refined = await runOneCall(
        llm,
        { ...route, model },
        text,
        config,
        signal,
        {
          ...(missingForRetry !== null ? { missing: missingForRetry } : {}),
          ...(Array.isArray(services.triggers) && services.triggers.length > 0 ? { triggers: services.triggers } : {}),
        }
      );
      calls += 1;
    } catch (e) {
      calls += 1;
      lastErr = e;
      // Only an unknown model id may advance to the next candidate, and only when
      // another candidate exists and call budget remains; everything else
      // (abort/timeout/truncation/short-circuit) surfaces as-is.
      if (!isUnknownModelError(e) || candidateIndex >= candidates.length - 1 || calls >= MAX_CALLS) {
        throw e;
      }
      candidateIndex += 1;
      missingForRetry = null;
      continue;
    }

    const check = validateRefinedOutput(text, refined, {
      maxOutputChars: config.maxOutputChars,
      triggers: services.triggers,
    });
    if (check.ok) return check;

    // Single correction retry on lost protected content: same route/model, same
    // maxTokens, one extra call whose user message names the missing tokens.
    // Only 'lost-tokens' retries (never too-long / reference-chip / empty /
    // not-string), only once, and only while call budget remains.
    if ((check.reason === 'lost-tokens' || check.reason === 'lost-triggers') && missingForRetry === null && calls < MAX_CALLS) {
      missingForRetry = Array.isArray(check.missing) ? check.missing : [];
      continue; // stay on the same candidate; next loop is the correction call
    }
    return check;
  }
  throw lastErr || new Error('prompt-refiner: 精修调用失败');
}

const CATALOG_TIMEOUT_MS = 4000;

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error('catalog timeout');
      e.code = 'CATALOG_TIMEOUT';
      reject(e);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  // Observability for the optional agent tool (Q08): never silently skipped.
  const status = { tool: 'pending', toolError: null };
  const registry = createActiveRegistry();
  const triggerCache = { at: 0, catalog: [] };
  const modelCache = { at: 0, providers: [] };

  async function readModelCatalog(llm) {
    if (Date.now() - modelCache.at < MODEL_CATALOG_TTL_MS) return modelCache.providers;
    let providers = [];
    try {
      providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
    } catch {
      providers = [];
    }
    const rows = [];
    for (const provider of Array.isArray(providers) ? providers : []) {
      const id = String(provider && provider.id ? provider.id : provider || '');
      if (!id) continue;
      let models = [];
      try {
        const listed = await withTimeout(Promise.resolve(llm.listModels(id)), CATALOG_TIMEOUT_MS);
        models = Array.isArray(listed)
          ? listed.map((item) => ({
              id: String(item && item.id ? item.id : item || ''),
              name: String(item && item.name ? item.name : item && item.id ? item.id : item || ''),
            })).filter((item) => item.id)
          : [];
      } catch {
        models = [];
      }
      rows.push({ id, name: String(provider && provider.name ? provider.name : id), models });
    }
    modelCache.at = Date.now();
    modelCache.providers = rows;
    return rows;
  }

  async function persistModelSelection(scope, provider, model) {
    let editor;
    try { editor = typeof scope.get === 'function' ? scope.get('configEditor') : undefined; } catch { editor = undefined; }
    if (!editor || typeof editor.entries !== 'function' || typeof editor.edit !== 'function') return false;
    let entries = [];
    try { entries = editor.entries() || []; } catch { return false; }
    const entry = entries.find((item) => item && item.options && (
      item.options.name === name || item.options.id === 'prompt-refiner'
    ));
    if (!entry) return false;
    await editor.edit(entry, (current) => ({ ...(current || {}), provider, model }));
    return true;
  }

  async function getTriggerCatalog(scope) {
    if (Date.now() - triggerCache.at < 15_000) return triggerCache.catalog;
    let skillsService;
    let toolsService;
    try { skillsService = typeof scope.get === 'function' ? scope.get('skills') : undefined; } catch { /* optional */ }
    try { toolsService = typeof scope.get === 'function' ? scope.get('tools') : undefined; } catch { /* optional */ }
    const catalog = await loadTriggerCatalog({
      cwd: process.cwd(),
      skillsService,
      toolsService,
    }).catch(() => []);
    triggerCache.at = Date.now();
    triggerCache.catalog = catalog;
    return catalog;
  }

  ctx.inject(['webServer', 'llm'], (scope) => {
    const refineHandler = async (req, res) => {
      if (!sameOriginAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method' });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad-json' });
        return;
      }

      const text = body && typeof body.text === 'string' ? body.text : '';
      const pre = validateRefineInput(text);
      if (!pre.ok) {
        sendJson(res, 422, { ok: false, error: 'ineligible', reason: pre.reason });
        return;
      }

      const entry = { ac: null, timer: null, cleanup: null, timedOut: false };
      const onClose = () => {
        if (!res.writableEnded) {
          try { if (entry.ac) entry.ac.abort(); } catch { /* ignore */ }
        }
      };
      entry.cleanup = () => { try { res.removeListener('close', onClose); } catch { /* ignore */ } };
      // Abort only if the CLIENT disconnects before we finish writing the
      // response. Listening on `res` (not `req`) avoids the IncomingMessage
      // 'close'-on-request-completed trap; writableEnded tells us we answered.
      res.on('close', onClose);

      try {
        const catalog = await getTriggerCatalog(scope);
        const triggers = selectTriggerLiterals(catalog, text);
        const check = await runWithDeadline(
          (signal) => refineText(
            { llm: scope.get('llm'), triggers },
            config,
            text,
            signal
          ),
          { timeoutMs: config.timeoutMs, registry, entry }
        );
        if (!check.ok) {
          sendJson(res, 200, {
            ok: false,
            error: 'validation',
            reason: check.reason,
            ...(check.missing ? { missing: check.missing } : {}),
          });
          return;
        }
        sendJson(res, 200, { ok: true, refined: check.refined });
      } catch (e) {
        sendJson(res, 200, {
          ok: false,
          error: classifyError(e),
          message: e && e.message ? e.message : String(e),
        });
      } finally {
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanup();
        registry.remove(entry);
      }
    };

    const modelsHandler = async (req, res) => {
      if (!sameOriginAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method' });
        return;
      }
      try {
        const providers = await readModelCatalog(scope.get('llm'));
        sendJson(res, 200, {
          ok: true,
          current: resolveRoute(config),
          providers,
        });
      } catch (e) {
        sendJson(res, 200, {
          ok: false,
          error: 'model-catalog',
          message: e && e.message ? e.message : String(e),
        });
      }
    };

    const modelHandler = async (req, res) => {
      if (!sameOriginAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad-json' });
        return;
      }
      const provider = body && typeof body.provider === 'string' ? body.provider.trim() : '';
      const model = body && typeof body.model === 'string' ? body.model.trim() : '';
      if (!provider || !model) {
        sendJson(res, 422, { ok: false, error: 'provider-and-model-required' });
        return;
      }
      config.provider = provider;
      config.model = model;
      let persisted = false;
      let persistError = null;
      try {
        persisted = await persistModelSelection(scope, provider, model);
      } catch (e) {
        persistError = e && e.message ? e.message : String(e);
      }
      sendJson(res, 200, {
        ok: true,
        persisted,
        ...(persistError ? { persistError } : {}),
        current: resolveRoute(config),
      });
    };

    const statusHandler = (req, res) => {
      if (!sameOriginAllowed(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        plugin: name,
        tool: status.tool,
        toolError: status.toolError,
        route: ROUTE_PATH,
        model: resolveRoute(config),
        attachments: 'text-only',
        triggerCatalog: {
          entries: triggerCache.catalog.length,
          skills: triggerCache.catalog.filter((entry) => entry.kind === 'skill').length,
          tools: triggerCache.catalog.filter((entry) => entry.kind === 'tool').length,
          cachedAt: triggerCache.at || null,
        },
      });
    };

    scope.effect(() => {
      const disposeRefine = scope.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: refineHandler });
      const disposeStatus = scope.webServer.register({ kind: 'exact', path: STATUS_PATH, handler: statusHandler });
      const disposeModels = scope.webServer.register({ kind: 'exact', path: MODELS_PATH, handler: modelsHandler });
      const disposeModel = scope.webServer.register({ kind: 'exact', path: MODEL_PATH, handler: modelHandler });
      return () => {
        try { disposeRefine(); } catch { /* ignore */ }
        try { disposeStatus(); } catch { /* ignore */ }
        try { disposeModels(); } catch { /* ignore */ }
        try { disposeModel(); } catch { /* ignore */ }
        // Q07: abort in-flight model calls and clear their timers/listeners.
        registry.disposeAll();
      };
    });
  });

  // Agent tool: explicit call only, returns refined TEXT (never writes the
  // client draft). Availability/failure is surfaced via /prompt-refiner/status
  // and a console warning rather than being silently dropped.
  ctx.inject(['tools', 'llm'], (scope) => {
    const register = async () => {
      if (!scope.tools || typeof scope.tools.register !== 'function') {
        status.tool = 'unavailable';
        status.toolError = 'tools service missing';
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[prompt-refiner] agent tool unavailable: ' + status.toolError);
        }
        return null;
      }
      const dispose = scope.tools.register(
        {
          name: 'prompt_refine',
          description:
            '精修一段提示词草稿：在不改变原意、事实、数字与代码的前提下，补充清晰结构，' +
            '仅返回精修后的文本（不直接写入或发送草稿）。仅适用于纯文本草稿。',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '待精修的纯文本草稿' } },
            required: ['text'],
          },
          output: {
            schema: {
              type: 'object',
              properties: { refined: { type: 'string' } },
              required: ['refined'],
              additionalProperties: true,
            },
            render: (args, value) => [
              { type: 'text', text: value && typeof value.refined === 'string' ? value.refined : '' },
            ],
          },
          async execute(args, exec) {
            const text = args && typeof args.text === 'string' ? args.text : '';
            const pre = validateRefineInput(text);
            if (!pre.ok) {
              throw new Error('prompt_refine: ineligible draft (' + pre.reason + ')');
            }
            const catalog = await getTriggerCatalog(scope);
            const triggers = selectTriggerLiterals(catalog, text);
            const check = await runWithDeadline(
              (signal) => refineText(
                { llm: scope.get('llm'), triggers },
                config,
                text,
                signal
              ),
              // honour the caller's abort signal and share the plugin registry so
              // dispose/HMR aborts in-flight tool calls too.
              { timeoutMs: config.timeoutMs, registry, signal: exec && exec.signal }
            );
            if (!check.ok) {
              throw new Error('prompt_refine: output rejected (' + check.reason + ')');
            }
            // Explicit text result only — never touches the client draft.
            return { refined: check.refined };
          },
        }
      );
      status.tool = 'registered';
      status.toolError = null;
      return dispose;
    };

    scope.effect(() => {
      let disposed = false;
      let disposeTool = null;
      Promise.resolve(register()).then((dispose) => {
        if (disposed) {
          if (typeof dispose === 'function') {
            try { dispose(); } catch { /* ignore */ }
          }
        } else {
          disposeTool = dispose;
        }
      }).catch((err) => {
        status.tool = 'unavailable';
        status.toolError = err && err.message ? err.message : String(err);
      });
      return () => {
        disposed = true;
        if (typeof disposeTool === 'function') {
          try { disposeTool(); } catch { /* ignore */ }
        }
      };
    });
  });
}
