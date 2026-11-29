/**
 * prompt-refiner — browser client bundle.
 *
 * Self-registers into the harness client module loader (`window.__ModuleLoader__`).
 * It is a single self-contained file: the client module graph resolves package
 * specifiers (e.g. `react`) but not relative imports, so the pure helpers the UI
 * needs are mirrored below inside the marked region. The mirror MUST stay
 * behavior-identical to `src/refine-core.mjs`; `test/client-parity.test.mjs`
 * enforces it. The refinement controller is also pure (no React/DOM) so it can be
 * driven directly by tests with fetch/action stubs.
 *
 * All draft edits go through the public `inputActions` API only
 * (`captureInsertion` + `insertText`). No submit / prompt / queue / internal
 * editor access is used, so the user's original text and the chat record are kept
 * intact.
 */
(function () {
  'use strict';

  /* ===== BEGIN shared-core (mirror of src/refine-core.mjs) ===== */
  var MAX_INPUT_CHARS = 20000;
  var REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu;
  var PH_OPEN = '\u27E6';
  var PH_CLOSE = '\u27E7';
  var DEFAULT_WATCHDOG_MS = 50000;

  // A claimed composer is NOT a read-only composer: the leading command chip
  // (e.g. /brainstorm) is a real node that must survive the refinement. This
  // helper returns the exact prefix (command spelling plus its separator, when
  // present) only when the draft really starts with that command token.
  function commandPrefixOf(draft, token) {
    if (typeof draft !== 'string' || typeof token !== 'string' || token.length === 0) return null;
    var spelling = token.trimEnd();
    if (spelling.length === 0 || spelling.charAt(0) !== '/') return null;
    if (draft.slice(0, spelling.length) !== spelling) return null;
    if (draft.length === spelling.length) return spelling;
    var next = draft.charAt(spelling.length);
    if (next === ' ' || next === '\t' || next === '\n' || next === '\r') {
      return spelling + next;
    }
    return null;
  }

  function assessEligibility(input, caps) {
    if (input === null || typeof input !== 'object') {
      return { eligible: false, code: 'no-input' };
    }
    var phase = input.phase;
    var draft = input.draft;
    var occurrences = input.occurrences;
    var attachmentIds = input.attachmentIds;
    var claim = input.claim;
    if (typeof draft !== 'string') return { eligible: false, code: 'no-draft' };
    var commandPrefix = null;
    if (phase === 'claimed') {
      commandPrefix = commandPrefixOf(draft, claim && claim.token);
      if (commandPrefix === null) return { eligible: false, code: 'claim' };
    } else if (phase !== 'plain') {
      return { eligible: false, code: 'phase' };
    }
    var body = commandPrefix === null ? draft : draft.slice(commandPrefix.length);
    if (body.trim().length === 0) return { eligible: false, code: 'empty' };
    if (draft.length > MAX_INPUT_CHARS) return { eligible: false, code: 'too-long' };
    if (!Array.isArray(occurrences)) return { eligible: false, code: 'occurrences-unknown' };
    // Reference chips are refinable only when the runtime exposes the write
    // capability (setDraft) AND a readable occurrence view, so the raw @path
    // projection can be masked before sending and restored after. Otherwise
    // fail closed.
    if (occurrences.length > 0 && caps && caps.structured === false) {
      return { eligible: false, code: 'reference-chip' };
    }
    if (!Array.isArray(attachmentIds)) return { eligible: false, code: 'attachments-unknown' };
    if (claim !== undefined && claim !== null && phase !== 'claimed') {
      return { eligible: false, code: 'claim' };
    }
    if (draft.indexOf('>') !== -1) return { eligible: false, code: 'angle' };
    REFERENCE_PLACEHOLDER_RE.lastIndex = 0;
    if (REFERENCE_PLACEHOLDER_RE.test(draft)) return { eligible: false, code: 'reference-chip' };
    return { eligible: true, code: 'ok' };
  }

  // Reference-chip masking (mirror of src/refine-core.mjs). Replaces every
  // file/folder/session reference span with an ordered, unique ⟦REF_n⟧ token so
  // the model never receives the raw @path projection, labels, refs or content.
  function maskReferences(document) {
    var doc = document || {};
    var refs = Array.isArray(doc.references) ? doc.references.slice() : [];
    refs.sort(function (a, b) { return a.offset - b.offset; });
    var text = typeof doc.text === 'string' ? doc.text : '';
    var salt = '';
    while (text.indexOf(PH_OPEN + salt + 'REF_') !== -1) salt += 'X';
    var out = '';
    var cursor = 0;
    var slots = [];
    for (var i = 0; i < refs.length; i++) {
      var r = refs[i];
      out += text.slice(cursor, r.offset);
      var token = PH_OPEN + salt + 'REF_' + (i + 1) + PH_CLOSE;
      slots.push({ token: token, index: i });
      out += token;
      cursor = r.offset + r.length;
    }
    out += text.slice(cursor);
    return { masked: out, slots: slots, refs: refs };
  }

  function restoreReferences(masked, slots, refs) {
    if (!Array.isArray(slots) || slots.length === 0) {
      return { ok: true, text: typeof masked === 'string' ? masked : '', references: [] };
    }
    if (typeof masked !== 'string') return { ok: false, reason: 'not-string' };
    var expected = {};
    var k;
    for (k = 0; k < slots.length; k++) expected[slots[k].token] = true;
    var found = masked.match(/\u27E6[^\u27E7]*\u27E7/g) || [];
    var counts = {};
    for (k = 0; k < found.length; k++) {
      var tok = found[k];
      if (expected[tok] !== true) {
        if (/REF_\d+/.test(tok)) return { ok: false, reason: 'unexpected-token' };
        continue;
      }
      counts[tok] = (counts[tok] || 0) + 1;
    }
    for (k = 0; k < slots.length; k++) {
      var c = counts[slots[k].token] || 0;
      if (c === 0) return { ok: false, reason: 'lost-token' };
      if (c > 1) return { ok: false, reason: 'dup-token' };
    }
    var text = '';
    var cursor = 0;
    var newRefs = [];
    for (var i = 0; i < slots.length; i++) {
      var token = slots[i].token;
      var at = masked.indexOf(token, cursor);
      if (at < 0) return { ok: false, reason: 'order' };
      text += masked.slice(cursor, at);
      var r = refs[slots[i].index];
      var nr = {
        source: r.source, ref: r.ref, label: r.label,
        offset: text.length, length: r.clipboardText.length, clipboardText: r.clipboardText
      };
      if (r.appearance !== undefined) nr.appearance = r.appearance;
      if (r.invalid === true) nr.invalid = true;
      newRefs.push(nr);
      text += r.clipboardText;
      cursor = at + token.length;
    }
    text += masked.slice(cursor);
    for (k = 0; k < newRefs.length; k++) {
      var n = newRefs[k];
      if (text.slice(n.offset, n.offset + n.length) !== n.clipboardText) return { ok: false, reason: 'layout' };
    }
    return { ok: true, text: text, references: newRefs };
  }

  function undoAvailability(state, current) {
    current = current || {};
    var rec = state && state.record;
    if (!rec) return { available: false, code: 'none' };
    if (current.sessionId !== undefined && rec.sessionId !== current.sessionId) {
      return { available: false, code: 'session' };
    }
    if (typeof current.draft === 'string' && rec.after !== current.draft) {
      return { available: false, code: 'edited' };
    }
    if (rec.afterRev !== undefined && current.draftRev !== undefined && rec.afterRev !== current.draftRev) {
      return { available: false, code: 'stale' };
    }
    return { available: true, code: 'ok', before: rec.before };
  }

  function isApplyAllowed(captured, current) {
    if (!captured || !current) return false;
    if (captured.sessionId !== current.sessionId) return false;
    if (current.phase === 'claimed') {
      if (commandPrefixOf(current.draft, current.claim && current.claim.token) === null) return false;
    } else if (current.phase !== 'plain') {
      return false;
    }
    if (captured.draftRev !== current.draftRev) return false;
    return true;
  }

  function parseRefineResponse(value) {
    if (!value || typeof value !== 'object') return { ok: false, error: 'bad-response' };
    if (value.ok === true && typeof value.refined === 'string' && value.refined.trim().length > 0) {
      return { ok: true, refined: value.refined };
    }
    var out = { ok: false, error: typeof value.error === 'string' ? value.error : 'unknown' };
    if (value.reason !== undefined) out.reason = value.reason;
    if (value.message !== undefined) out.message = value.message;
    if (value.missing !== undefined) out.missing = value.missing;
    return out;
  }

  /**
   * Pure refinement controller (no React/DOM). A single synchronous busy flag
   * prevents same-tick double submits; a monotonically increasing request id
   * invalidates stale responses the moment cancel() runs. The current composer
   * snapshot is re-checked before writing, and the post-write draft revision is
   * read back from the public capture action (never assumed).
   */
  function createRefineController(deps) {
    deps = deps || {};
    var getInput = deps.getInput || function () { return {}; };
    var getInputActions = deps.getInputActions || function () { return null; };
    var getSessionId = deps.getSessionId || function () { return undefined; };
    var fetchImpl = deps.fetchImpl;
    var endpoint = deps.endpoint || '/prompt-refiner/refine';
    var notify = deps.notify || function () {};
    // Watchdog: the fetch may only ever run this long before we abandon it
    // locally. Tuned strictly above the Host deadline (default watchdog 25s vs
    // Host 20s) so the Host normally fires first and returns its stable error
    // code; the watchdog is the last-resort reset for a path that never
    // resolves. Overridable per-instance for tests.
    var watchdogMs = deps.watchdogMs || DEFAULT_WATCHDOG_MS;
    var busy = false;
    var reqId = 0;
    var abort = null;
    var undo = null;
    var errorCode = null;
    var disposed = false;
    var lastSession = undefined;
    var pollTimer = null;
    var watchdogTimer = null;

    function actions() { return getInputActions(); }
    function caps() {
      var a = actions();
      var snap = snapshot();
      return { structured: !!(a && Array.isArray(snap.occurrences) && typeof a.setDraft === 'function') };
    }
    function clearPoll() {
      if (pollTimer) { try { clearTimeout(pollTimer); } catch (e) { /* ignore */ } pollTimer = null; }
    }
    function clearWatchdog() {
      if (watchdogTimer) { try { clearTimeout(watchdogTimer); } catch (e) { /* ignore */ } watchdogTimer = null; }
    }
    function snapshot() {
      var st = getInput() || {};
      return {
        phase: st.phase, draft: st.draft, occurrences: st.occurrences,
        attachmentIds: st.attachmentIds, claim: st.claim, draftRev: st.draftRev
      };
    }
    function setError(c) { errorCode = c; notify(); }
    function getState() { return { busy: busy, undoRecord: undo, errorCode: errorCode }; }
    function eligibleNow() { return assessEligibility(snapshot(), caps()); }
    // The authoritative editor revision comes from captureInsertion(), NOT from
    // the (possibly stale) React render snapshot in getInput().
    function freshRev() {
      var act = actions();
      var cap = act && typeof act.captureInsertion === 'function' ? act.captureInsertion() : null;
      return cap && typeof cap.draftRev === 'number' ? cap.draftRev : undefined;
    }
    function undoNow() {
      var snap = snapshot();
      var avail = undoAvailability({ record: undo }, { draft: snap.draft, sessionId: getSessionId(), draftRev: freshRev() });
      if (!avail.available) return avail;
      var e = assessEligibility(snap);
      if (!e.eligible) return { available: false, code: e.code };
      if (undo && undo.afterRev !== undefined) {
        var rev = freshRev();
        if (rev === undefined || rev !== undo.afterRev) return { available: false, code: 'stale' };
      }
      return avail;
    }
    // Render-safe availability: reads only the React input snapshot and the
    // in-memory undo record. Never calls captureInsertion() during render,
    // because the editor may not be mounted yet and that call can throw.
    function undoAvailabilitySnapshot() {
      var snap = snapshot();
      var rec = undo;
      if (!rec) return { available: false, code: 'none' };
      if (rec.sessionId !== getSessionId()) return { available: false, code: 'session' };
      if (typeof snap.draft === 'string' && rec.after !== snap.draft) return { available: false, code: 'edited' };
      if (rec.afterRev !== undefined && snap.draftRev !== undefined && rec.afterRev !== snap.draftRev) return { available: false, code: 'stale' };
      return { available: true, code: 'ok', before: rec.before };
    }

    function resetOnSession() {
      var sid = getSessionId();
      if (sid === lastSession) return;
      lastSession = sid;
      reqId += 1;
      clearPoll();
      clearWatchdog();
      if (abort) { try { abort.abort(); } catch (e) { /* ignore */ } abort = null; }
      busy = false; undo = null; errorCode = null;
      notify();
    }

    function commitUndo(before, after, afterRev, mySession, myReq, extra) {
      if (disposed) return;
      if (myReq !== reqId) return;                               // Q05b: stale request identity
      if (getSessionId() !== mySession) { busy = false; abort = null; errorCode = 'session'; notify(); return; }
      clearPoll();
      undo = { before: before, after: after, afterRev: afterRev, sessionId: mySession };
      // Chips path: keep the structured before/after documents so undo can
      // restore the ORIGINAL reference chips (text + identities) in one write.
      if (extra && extra.beforeDoc) { undo.beforeDoc = extra.beforeDoc; undo.afterDoc = extra.afterDoc; }
      busy = false; abort = null; errorCode = null; notify();
    }

    // Read the REAL post-write revision from the public capture action; if the
    // projection updates asynchronously, poll briefly until it moves. Q05b:
    // every poll and every state mutation is bound to the request identity
    // (myReq) and the timer is owned so cancel/session/dispose/new request can
    // cancel it — a stale poll must never reset busy or recreate an old undo.
    function captureAfterRev(before, refined, prevRev, mySession, myReq, extra) {
      var tries = 0;
      function attempt() {
        if (disposed) return;
        if (myReq !== reqId) return;                             // stale request: do nothing
        var act = actions();
        var cap = act && typeof act.captureInsertion === 'function' ? act.captureInsertion() : null;
        var rev = cap && typeof cap.draftRev === 'number' ? cap.draftRev : null;
        if (rev !== null && rev !== prevRev) { commitUndo(before, refined, rev, mySession, myReq, extra); return; }
        if (refined === before) {
          if (myReq === reqId) { busy = false; abort = null; errorCode = null; notify(); }
          return;
        }
        tries += 1;
        if (tries > 50) {
          if (myReq === reqId) { busy = false; abort = null; errorCode = 'apply-failed'; notify(); }
          return;
        }
        pollTimer = setTimeout(attempt, 0);
      }
      attempt();
    }

    function refine() {
      if (disposed) return false;
      if (busy) return false;                                   // Q01 synchronous lock
      var snap = snapshot();
      var pre = assessEligibility(snap, caps());
      if (!pre.eligible) { setError(pre.code); return false; }
      var act = actions();
      if (!act || typeof act.captureInsertion !== 'function') { setError('apply-failed'); return false; }
      if (typeof fetchImpl !== 'function') { setError('no-fetch'); return false; }
      var hasRefs = Array.isArray(snap.occurrences) && snap.occurrences.length > 0;
      var hasCommand = snap.phase === 'claimed';
      if (hasRefs || hasCommand) {
        // Chips path rebuilds real chips from the runtime input snapshot
        // (snap.draft + snap.occurrences) and writes them back atomically via
        // setDraft({ text, references, command }). It does NOT depend on
        // captureStructuredDraft / applyStructuredDraft, which the real runtime
        // does not expose.
        if (typeof act.setDraft !== 'function') { setError(hasRefs ? 'reference-chip' : 'claim'); return false; }
      } else if (typeof act.insertText !== 'function') {
        setError('apply-failed'); return false;
      }
      var span = act.captureInsertion();
      if (!span || typeof span.draftRev !== 'number') { setError('apply-failed'); return false; }
      // Q05a (BLOCKER): the text we send and the revision we bind MUST come from
      // the SAME snapshot. If the React render snapshot is stale relative to the
      // live editor (captureInsertion rev has advanced, e.g. the user just typed),
      // refuse — never send the old text under the new revision.
      if (typeof snap.draftRev !== 'number' || snap.draftRev !== span.draftRev) {
        setError('draft-changed'); return false;
      }
      var rev = span.draftRev;
      var before = snap.draft;
      if (typeof before !== 'string') { setError('no-draft'); return false; }
      var commandPrefix = null;
      var commandToken = hasCommand ? snap.claim.token : null;
      if (hasCommand) {
        commandPrefix = commandPrefixOf(before, snap.claim && snap.claim.token);
        if (commandPrefix === null) { setError('claim'); return false; }
      }
      function makeBodyDoc(bodyText, references) {
        var out = { text: bodyText, references: references || [] };
        if (!hasCommand) return out;
        out.text = commandPrefix + bodyText;
        out.references = (references || []).map(function (r) {
          var c = {};
          for (var k in r) { if (Object.prototype.hasOwnProperty.call(r, k)) c[k] = r[k]; }
          c.offset = r.offset + commandPrefix.length;
          return c;
        });
        out.command = { token: commandToken };
        return out;
      }

      // Build the text actually sent to the model. Text-only: the raw draft
      // (unchanged behavior). Chips: capture the structured document, replace
      // every reference span with a reversible ⟦REF_n⟧ token, and send ONLY the
      // masked text — never the @path projection, labels, refs, or file content.
      // A claimed command chip is kept as a structured prefix; only the body
      // after it is sent to the model.
      var mask = null;
      var beforeDoc = null;
      var sendText = before;
      if (hasCommand && !hasRefs) {
        beforeDoc = { text: before, references: [], command: { token: snap.claim.token } };
        sendText = before.slice(commandPrefix.length);
      }
      if (hasRefs) {
        // Build the structured document from the ALREADY-CAPTURED input snapshot
        // (snap.draft + snap.occurrences), which share the clipboard coordinate
        // system. No captureStructuredDraft call: the real runtime does not
        // provide it. Any malformed occurrence fails closed before we send.
        var refsFromSnap = [];
        var refsFull = [];
        var prevRefEnd = -1;
        var refsOk = true;
        var bodyOffset = hasCommand ? commandPrefix.length : 0;
        for (var ri = 0; ri < snap.occurrences.length; ri++) {
          var o = snap.occurrences[ri] || {};
          var clip = typeof o.clipboardText === 'string' ? o.clipboardText : '';
          var off = o.offset;
          var len = o.length;
          if (
            typeof off !== 'number' || typeof len !== 'number' || off < 0 || len <= 0 ||
            clip.length === 0 || len !== clip.length || off < prevRefEnd ||
            off < bodyOffset || before.slice(off, off + len) !== clip
          ) { refsOk = false; break; }
          prevRefEnd = off + len;
          var fullRef = {
            source: o.source, ref: o.ref, label: o.label,
            appearance: o.appearance,
            clipboardText: clip, offset: off, length: len,
            invalid: o.invalid
          };
          refsFull.push(fullRef);
          refsFromSnap.push({
            source: fullRef.source, ref: fullRef.ref, label: fullRef.label,
            appearance: fullRef.appearance,
            clipboardText: fullRef.clipboardText,
            offset: fullRef.offset - bodyOffset,
            length: fullRef.length,
            invalid: fullRef.invalid
          });
        }
        if (!refsOk) { setError('reference-chip'); return false; }
        var doc = { text: before.slice(bodyOffset), references: refsFromSnap };
        mask = maskReferences(doc);
        beforeDoc = { text: before, references: refsFull };
        if (hasCommand) beforeDoc.command = { token: snap.claim.token };
        sendText = mask.masked;
      }
      var mySession = getSessionId();
      var myReq = (reqId += 1);
      var refRetried = false;
      clearPoll();                                              // Q05b: drop any prior poll
      clearWatchdog();
      var ac = new AbortController();
      abort = ac;
      busy = true; errorCode = null; notify();

      var p;
      try {
        p = fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: sendText }),
          signal: ac.signal
        });
      } catch (e) {
        if (myReq === reqId) { busy = false; abort = null; setError('network'); }
        return false;
      }

      // Watchdog: if the Host path never resolves (gateway hang, dropped
      // connection that the browser refuses to fail, etc.), abort locally and
      // surface a stable 'timeout' code instead of leaving busy=true forever.
      // The watchdog fires strictly AFTER the Host deadline (25s > 20s), so a
      // healthy Host normally returns its own stable error first. The timer is
      // request-bound: it is cleared the moment the real response arrives, and
      // cancel()/dispose()/resetOnSession() invalidate reqId before aborting,
      // so a stale watchdog can never touch a newer request's UI.
      var watchdogPromise = new Promise(function (resolve) {
        watchdogTimer = setTimeout(function () {
          watchdogTimer = null;
          try { ac.abort(); } catch (e) { /* ignore */ }
          resolve({ __refineWatchdog: true });
        }, watchdogMs);
      });

      // Second (corrective) attempt after the model dropped or altered a ⟦REF_n⟧
      // token. The SAME masked text is re-sent once (the verbatim-preservation
      // instruction already stands in buildRefinePrompt). If it still fails,
      // NOTHING is written back and 'reference-token-invalid' is surfaced.
      function handleRetry(data2, ac2) {
        if (disposed) return;
        if (myReq !== reqId) return;
        if (data2 && data2.__refineWatchdog === true) { busy = false; abort = null; setError('timeout'); return; }
        clearWatchdog();
        if (ac2.signal.aborted) return;
        var parsed2 = parseRefineResponse(data2);
        if (!parsed2.ok) { if (myReq === reqId) { busy = false; abort = null; setError(parsed2.error || 'failed'); } return; }
        if (getSessionId() !== mySession) { if (myReq === reqId) { busy = false; abort = null; setError('session'); } return; }
        var nowSnap2 = snapshot();
        var nowPre2 = assessEligibility(nowSnap2, caps());
        if (!nowPre2.eligible) { if (myReq === reqId) { busy = false; abort = null; setError(nowPre2.code); } return; }
        if (nowSnap2.draft !== before || nowSnap2.draftRev !== rev) { if (myReq === reqId) { busy = false; abort = null; setError('draft-changed'); } return; }
        var capNow2 = act.captureInsertion();
        if (!capNow2 || capNow2.draftRev !== rev) { if (myReq === reqId) { busy = false; abort = null; setError('draft-changed'); } return; }
        var rr2 = restoreReferences(parsed2.refined, mask.slots, mask.refs);
        if (!rr2.ok) { if (myReq === reqId) { busy = false; abort = null; setError('reference-token-invalid'); } return; }
        var newDoc2 = makeBodyDoc(rr2.text, rr2.references);
        var appliedDoc2;
        try { appliedDoc2 = act.setDraft(newDoc2); } catch (e) { appliedDoc2 = false; }
        if (appliedDoc2 === false) { if (myReq === reqId) { busy = false; abort = null; setError('apply-failed'); } return; }
        abort = null;
        captureAfterRev(before, newDoc2.text, rev, mySession, myReq, { beforeDoc: beforeDoc, afterDoc: newDoc2 });
      }

      function handleData(data) {
        if (disposed) return;
        if (myReq !== reqId) return;                            // Q02 stale / cancelled
        if (data && data.__refineWatchdog === true) {
          // The watchdog aborted this fetch: only path that can abort while
          // myReq===reqId (user cancel/dispose/session reset bump reqId first).
          busy = false; abort = null; setError('timeout');
          return;
        }
        clearWatchdog();                                        // real response arrived
        if (ac.signal.aborted) return;                          // Q02 abort won the race
        var parsed = parseRefineResponse(data);
        if (!parsed.ok) { if (myReq === reqId) { busy = false; abort = null; setError(parsed.error || 'failed'); } return; }
        if (getSessionId() !== mySession) { if (myReq === reqId) { busy = false; abort = null; setError('session'); } return; }
        var nowSnap = snapshot();
        var nowPre = assessEligibility(nowSnap, caps());        // Q05 re-check CURRENT eligibility
        if (!nowPre.eligible) { if (myReq === reqId) { busy = false; abort = null; setError(nowPre.code); } return; }
        // Q05a: the current snapshot text AND revision must still match exactly
        // what we captured at send time; otherwise the draft changed under us.
        if (nowSnap.draft !== before || nowSnap.draftRev !== rev) {
          if (myReq === reqId) { busy = false; abort = null; setError('draft-changed'); } return;
        }
        var capNow = act.captureInsertion();
        if (!capNow || capNow.draftRev !== rev) { if (myReq === reqId) { busy = false; abort = null; setError('draft-changed'); } return; }

        if (mask) {
          // Chips path: restore the reference spans from the model's masked text.
          // Any missing/duplicate/out-of-order/altered token fails closed — write
          // NOTHING back and keep the original draft intact.
          var rr = restoreReferences(parsed.refined, mask.slots, mask.refs);
          if (!rr.ok) {
            // F2: one corrective resend of the SAME masked text before giving up.
            if (!refRetried && myReq === reqId && getSessionId() === mySession) {
              refRetried = true;
              var ac2 = new AbortController(); abort = ac2;
              var p2;
              try {
                p2 = fetchImpl(endpoint, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ text: sendText }),
                  signal: ac2.signal
                });
              } catch (e2) { if (myReq === reqId) { busy = false; abort = null; setError('network'); } return; }
              var wd2 = new Promise(function (resolve) {
                watchdogTimer = setTimeout(function () {
                  watchdogTimer = null;
                  try { ac2.abort(); } catch (e) { /* ignore */ }
                  resolve({ __refineWatchdog: true });
                }, watchdogMs);
              });
              Promise.race([
                Promise.resolve(p2).then(function (resp) {
                  return resp && typeof resp.json === 'function'
                    ? resp.json().catch(function () { return { ok: false, error: 'bad-json' }; })
                    : { ok: false, error: 'bad-json' };
                }),
                wd2
              ]).then(function (data2) { handleRetry(data2, ac2); }).catch(function (err2) {
                if (disposed) return;
                if (myReq !== reqId) return;
                clearWatchdog();
                busy = false; abort = null;
                setError(err2 && err2.name === 'AbortError' ? 'timeout' : 'network');
              });
              return;
            }
            if (myReq === reqId) { busy = false; abort = null; setError('reference-token-invalid'); }
            return;
          }
          var newDoc = makeBodyDoc(rr.text, rr.references);
          var appliedDoc;
          try { appliedDoc = act.setDraft(newDoc); } catch (e) { appliedDoc = false; }
          if (appliedDoc === false) { if (myReq === reqId) { busy = false; abort = null; setError('apply-failed'); } return; }
          abort = null;
          captureAfterRev(before, newDoc.text, rev, mySession, myReq, { beforeDoc: beforeDoc, afterDoc: newDoc });
          return;
        }

        if (hasCommand) {
          var newDocC = makeBodyDoc(parsed.refined, []);
          var appliedC;
          try { appliedC = act.setDraft(newDocC); } catch (e) { appliedC = false; }
          if (appliedC === false) { if (myReq === reqId) { busy = false; abort = null; setError('apply-failed'); } return; }
          abort = null;
          captureAfterRev(before, newDocC.text, rev, mySession, myReq, { beforeDoc: beforeDoc, afterDoc: newDocC });
          return;
        }

        var applied;
        try { applied = act.insertText(parsed.refined, { start: 0, end: before.length, draftRev: rev }); }
        catch (e) { applied = false; }
        if (applied !== true) { if (myReq === reqId) { busy = false; abort = null; setError('apply-failed'); } return; }
        abort = null;
        captureAfterRev(before, parsed.refined, rev, mySession, myReq, null);  // Q05/Q05b real afterRev, request-bound
      }

      Promise.race([
        Promise.resolve(p).then(function (resp) {
          return resp && typeof resp.json === 'function'
            ? resp.json().catch(function () { return { ok: false, error: 'bad-json' }; })
            : { ok: false, error: 'bad-json' };
        }),
        watchdogPromise
      ]).then(handleData).catch(function (err) {
        if (disposed) return;
        if (myReq !== reqId) return;
        clearWatchdog();
        busy = false; abort = null;
        // An AbortError that still owns the request id can ONLY come from the
        // watchdog (user cancel/dispose/session reset bump reqId before they
        // abort), so it is a timeout, not a user abort.
        setError(err && err.name === 'AbortError' ? 'timeout' : 'network');
      });
      return true;
    }

    function cancel() {
      if (!busy) return;
      reqId += 1;                                               // Q02 invalidate identity synchronously
      clearPoll();                                              // Q05b: kill any pending afterRev poll
      clearWatchdog();                                          // watchdog must not fire for a cancelled request
      if (abort) { try { abort.abort(); } catch (e) { /* ignore */ } }
      abort = null; busy = false; errorCode = 'aborted'; notify();
    }

    function doUndo() {
      if (disposed) return false;
      var act = actions();
      if (!act || typeof act.captureInsertion !== 'function') return false;
      if (!undo) return false;
      var isChipsUndo = !!undo.beforeDoc;
      if (isChipsUndo) {
        if (typeof act.setDraft !== 'function') return false;
      } else if (typeof act.insertText !== 'function') {
        return false;
      }
      // Q05: the editor revision is authoritative. It MUST still equal the
      // revision recorded right after our own write. If the user edited the
      // draft meanwhile, captureInsertion().draftRev has advanced (while the
      // React render snapshot may still be stale) — refuse instead of forcing
      // an older text over the newer content.
      var span = act.captureInsertion();
      if (!span || typeof span.draftRev !== 'number') return false;
      if (undo.afterRev === undefined || span.draftRev !== undo.afterRev) {
        errorCode = 'stale'; notify(); return false;
      }
      var avail = undoNow();
      if (!avail.available) {
        if (avail.code && avail.code !== 'none') { errorCode = avail.code; notify(); }
        return false;
      }
      if (isChipsUndo) {
        // Restore the ORIGINAL reference chips / command chip atomically.
        var beforeUndo = { text: undo.beforeDoc.text, references: undo.beforeDoc.references };
        if (undo.beforeDoc.command) beforeUndo.command = undo.beforeDoc.command;
        var appliedDoc;
        try { appliedDoc = act.setDraft(beforeUndo); }
        catch (e) { appliedDoc = false; }
        if (appliedDoc === false) { setError('undo-failed'); return false; }
        undo = null; errorCode = null; notify(); return true;
      }
      // When rev matches, the live editor content equals undo.after, so the
      // exact span length is undo.after.length (not a possibly-stale snapshot).
      var applied;
      try { applied = act.insertText(avail.before, { start: 0, end: undo.after.length, draftRev: span.draftRev }); }
      catch (e) { applied = false; }
      if (applied === true) { undo = null; errorCode = null; notify(); return true; }
      setError('undo-failed'); return false;
    }

    function dispose() {
      disposed = true;
      reqId += 1;
      clearPoll();                                              // Q05b
      clearWatchdog();
      if (abort) { try { abort.abort(); } catch (e) { /* ignore */ } abort = null; }
      busy = false;
    }

    return {
      refine: refine,
      cancel: cancel,
      undo: doUndo,
      resetOnSession: resetOnSession,
      dispose: dispose,
      getState: getState,
      eligibility: eligibleNow,
      undoAvailability: undoNow,
      undoAvailabilitySnapshot: undoAvailabilitySnapshot
    };
  }
  /* ===== END shared-core ===== */

  if (typeof window === 'undefined' || !window.__ModuleLoader__) return;

  window.__ModuleLoader__.load({
    id: '@local/prompt-refiner',
    factory: function (require) {
      var React = require('react');
      var h = React.createElement;
      var NS = 'prompt-refiner';

      var DICT = {
        zh: {
          refine: '精修',
          refining: '精修中…',
          cancel: '取消精修',
          undo: '撤回',
          refineHint: '精修草稿文字，保留原意与附件；附件内容不参与精修',
          cancelHint: '取消本次精修，草稿保持不变',
          undoHint: '恢复到精修前的原文',
          reasonNoInput: '当前没有可编辑的输入框',
          reasonNoDraft: '当前没有草稿',
          reasonPhase: '当前输入框暂不可编辑',
          reasonEmpty: '草稿为空，无需精修',
          reasonTooLong: '草稿过长，暂不支持精修',
          reasonUnknown: '暂不支持该草稿结构',
          reasonQuotes: '草稿含引用，暂不支持精修',
          reasonClaim: '正在处理其他操作，请稍候',
          reasonAngle: '草稿含“>”或 Markdown/HTML，暂不支持精修',
          reasonChip: '草稿含引用芯片，暂不支持精修',
          reasonTokenInvalid: '精修结果未完整保留引用占位符，已放弃，原文保留',
          reasonUndoNone: '没有可撤回的精修结果',
          reasonUndoSession: '会话已切换，无法撤回',
          reasonUndoEdited: '草稿已被修改，无法撤回',
          reasonUndoStale: '草稿已变更，撤回已失效',
          reasonDraftChanged: '草稿在精修期间被修改，未覆盖',
          reasonApplyFailed: '写回草稿失败，原文已保留',
          reasonAborted: '已取消精修',
          reasonNetwork: '网络请求失败，原文已保留',
          reasonFailed: '精修失败，原文已保留',
          reasonTimeout: '精修超时，原文已保留',
          reasonIncomplete: '模型输出不完整，已放弃，原文保留',
          reasonValidation: '精修结果未保留关键内容（代码/数字/链接），已放弃，原文保留',
          reasonIneligible: '该草稿不满足精修条件',
          reasonNoRoute: '未配置可用的模型，请在插件配置中设置 provider 与 model',
          reasonTruncated: '模型输出被截断，已放弃，原文保留',
          modelButton: '模型：{model}',
          modelTitle: '选择提示词精修使用的模型',
          modelSelect: '选择模型',
          modelProvider: '供应商',
          modelModel: '模型',
          modelApply: '应用',
          modelCancel: '取消',
          modelLoading: '加载模型列表…',
          modelFailed: '模型列表读取失败',
          modelSaved: '已切换',
          modelSessionOnly: '已切换（本次运行）',
          modelEmpty: '没有可选模型'
        },
        en: {
          refine: 'Refine',
          refining: 'Refining…',
          cancel: 'Cancel',
          undo: 'Undo',
          refineHint: 'Refine draft text only; preserve attachments without sending their content',
          cancelHint: 'Cancel this refinement; the draft is unchanged',
          undoHint: 'Restore the text from before refinement',
          reasonNoInput: 'No editable input box is available',
          reasonNoDraft: 'No draft',
          reasonPhase: 'The input box is not editable right now',
          reasonEmpty: 'The draft is empty',
          reasonTooLong: 'The draft is too long to refine',
          reasonUnknown: 'This draft structure is not supported',
          reasonQuotes: 'Drafts with quotes are not supported yet',
          reasonClaim: 'Another operation is in progress',
          reasonAngle: 'Drafts containing ">" or Markdown/HTML are not supported yet',
          reasonChip: 'Drafts with reference chips are not supported yet',
          reasonTokenInvalid: 'The result did not keep every reference placeholder; discarded, original kept',
          reasonUndoNone: 'Nothing to undo',
          reasonUndoSession: 'Session changed; cannot undo',
          reasonUndoEdited: 'The draft has changed; cannot undo',
          reasonUndoStale: 'The draft has changed; undo no longer applies',
          reasonDraftChanged: 'The draft changed during refinement; not overwritten',
          reasonApplyFailed: 'Failed to write the draft back; original kept',
          reasonAborted: 'Refinement cancelled',
          reasonNetwork: 'Network request failed; original kept',
          reasonFailed: 'Refinement failed; original kept',
          reasonTimeout: 'Refinement timed out; original kept',
          reasonIncomplete: 'The model output was incomplete; discarded, original kept',
          reasonValidation: 'The result lost protected content (code/numbers/links); discarded, original kept',
          reasonIneligible: 'This draft is not eligible for refinement',
          reasonNoRoute: 'No model is configured; set provider and model in the plugin config',
          reasonTruncated: 'The model output was truncated; discarded, original kept',
          modelButton: 'Model: {model}',
          modelTitle: 'Choose the model used for prompt refinement',
          modelSelect: 'Choose model',
          modelProvider: 'Provider',
          modelModel: 'Model',
          modelApply: 'Apply',
          modelCancel: 'Cancel',
          modelLoading: 'Loading models…',
          modelFailed: 'Failed to load models',
          modelSaved: 'Switched',
          modelSessionOnly: 'Switched (this run only)',
          modelEmpty: 'No models available'
        }
      };

      var REASON_KEY = {
        'no-input': 'reasonNoInput',
        'no-draft': 'reasonNoDraft',
        phase: 'reasonPhase',
        empty: 'reasonEmpty',
        'too-long': 'reasonTooLong',
        'occurrences-unknown': 'reasonUnknown',
        quotes: 'reasonQuotes',
        'attachments-unknown': 'reasonUnknown',
        claim: 'reasonClaim',
        angle: 'reasonAngle',
        'reference-chip': 'reasonChip',
        'reference-token-invalid': 'reasonTokenInvalid',
        none: 'reasonUndoNone',
        session: 'reasonUndoSession',
        edited: 'reasonUndoEdited',
        stale: 'reasonUndoStale',
        'draft-changed': 'reasonDraftChanged',
        'apply-failed': 'reasonApplyFailed',
        'undo-failed': 'reasonApplyFailed',
        aborted: 'reasonAborted',
        network: 'reasonNetwork',
        'no-fetch': 'reasonNetwork',
        'bad-json': 'reasonNetwork',
        failed: 'reasonFailed',
        timeout: 'reasonTimeout',
        incomplete: 'reasonIncomplete',
        validation: 'reasonValidation',
        ineligible: 'reasonIneligible',
        'no-route': 'reasonNoRoute',
        'llm-error': 'reasonFailed',
        truncated: 'reasonTruncated'
      };

      function tr(t, key) {
        if (typeof t === 'function') {
          try {
            var v = t(key);
            if (typeof v === 'string' && v.length > 0 && v !== key) return v;
          } catch (e) { /* fall through to default */ }
        }
        return DICT.zh[key] || key;
      }
      function reasonText(t, code) {
        var key = REASON_KEY[code];
        return key ? tr(t, key) : tr(t, 'reasonFailed');
      }
      function baseButtonStyle() {
        return {
          font: 'inherit', fontSize: '12px', lineHeight: '1.2', padding: '2px 10px',
          borderRadius: '999px', border: '1px solid currentColor', background: 'transparent',
          color: 'inherit', whiteSpace: 'nowrap'
        };
      }
      function buttonStyle(disabled) {
        var s = baseButtonStyle();
        s.opacity = disabled ? 0.45 : 0.9;
        s.cursor = disabled ? 'not-allowed' : 'pointer';
        return s;
      }

      function RefinerButtons(props) {
        var inputActions = props.inputActions;
        var sessionId = props.sessionId;
        var useInput = props.useInput;
        var t = props.t;
        var input = useInput ? useInput(function (s) { return s; }) : undefined;

        var forceState = React.useState(0);
        var force = forceState[1];

        var inputRef = React.useRef(); inputRef.current = input;
        var actionsRef = React.useRef(); actionsRef.current = inputActions;
        var sessionRef = React.useRef(); sessionRef.current = sessionId;
        var ctrlRef = React.useRef(null);
        if (!ctrlRef.current) {
          ctrlRef.current = createRefineController({
            getInput: function () { return inputRef.current; },
            getInputActions: function () { return actionsRef.current; },
            getSessionId: function () { return sessionRef.current; },
            fetchImpl: typeof fetch === 'function' ? function (u, o) { return fetch(u, o); } : null,
            endpoint: '/prompt-refiner/refine',
            notify: function () { force(function (x) { return x + 1; }); }
          });
        }
        var ctrl = ctrlRef.current;

        React.useEffect(function () { ctrl.resetOnSession(); }, [sessionId]);
        React.useEffect(function () { return function () { ctrl.dispose(); }; }, []);

        if (!input || !inputActions) return null;

        var snap = {
          phase: input.phase, draft: input.draft, occurrences: input.occurrences,
          attachmentIds: input.attachmentIds, claim: input.claim, draftRev: input.draftRev
        };
        var capsInfo = { structured: !!(inputActions && Array.isArray(input.occurrences) && typeof inputActions.setDraft === 'function') };
        var elig = assessEligibility(snap, capsInfo);
        var ctrlState = ctrl.getState();
        var busy = ctrlState.busy;
        var undoAvail;
        try {
          undoAvail = ctrl.undoAvailabilitySnapshot();
        } catch (e) {
          undoAvail = { available: false, code: 'none' };
        }

        var refineLabel = busy ? tr(t, 'refining') : tr(t, 'refine');
        var refineTitle = busy ? tr(t, 'refining') : (elig.eligible ? tr(t, 'refineHint') : reasonText(t, elig.code));
        var undoEnabled = undoAvail.available && !busy;
        var undoTitle = undoAvail.available ? tr(t, 'undoHint') : reasonText(t, undoAvail.code);

        var children = [];
        if (busy) {
          children.push(h('span', {
            key: 'busy-status', className: 'pr-status', role: 'status', 'aria-live': 'polite',
            style: { fontSize: '12px', opacity: 0.85 }
          }, tr(t, 'refining')));
          children.push(h('button', {
            key: 'cancel', type: 'button', className: 'pr-btn pr-btn-cancel', style: buttonStyle(false),
            onClick: function () { ctrl.cancel(); }, title: tr(t, 'cancelHint'), 'aria-label': tr(t, 'cancel')
          }, tr(t, 'cancel')));
        } else {
          children.push(h('button', {
            key: 'refine', type: 'button', className: 'pr-btn pr-btn-refine', style: buttonStyle(!elig.eligible),
            onClick: function () { ctrl.refine(); }, disabled: !elig.eligible,
            'aria-busy': 'false', title: refineTitle, 'aria-label': tr(t, 'refine'),
            'aria-describedby': (!elig.eligible && elig.code) ? 'pr-reason' : undefined
          }, refineLabel));
        }
        children.push(h('button', {
          key: 'undo', type: 'button', className: 'pr-btn pr-btn-undo', style: buttonStyle(!undoEnabled),
          onClick: function () { ctrl.undo(); }, disabled: !undoEnabled, title: undoTitle, 'aria-label': tr(t, 'undo')
        }, tr(t, 'undo')));
        if (!busy && !elig.eligible) {
          children.push(h('span', {
            key: 'reason', id: 'pr-reason', className: 'pr-reason',
            style: { fontSize: '12px', opacity: 0.7 }
          }, reasonText(t, elig.code)));
        }
        if (ctrlState.errorCode) {
          children.push(h('span', {
            key: 'error', className: 'pr-err', role: 'alert', title: reasonText(t, ctrlState.errorCode),
            style: { color: 'inherit', fontSize: '12px', marginLeft: '4px', fontWeight: 600 }
          }, reasonText(t, ctrlState.errorCode)));
        }

        return h('div', {
          className: 'prompt-refiner-buttons',
          'aria-busy': busy ? 'true' : 'false',
          style: { display: 'inline-flex', alignItems: 'center', gap: '6px', marginLeft: '4px', color: 'inherit' }
        }, children);
      }

      function ModelPicker(props) {
        var subject = props.subject;
        var t = props.t;
        var openState = React.useState(false);
        var open = openState[0];
        var setOpen = openState[1];
        var dataState = React.useState(null);
        var data = dataState[0];
        var setData = dataState[1];
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var errorState = React.useState('');
        var error = errorState[0];
        var setError = errorState[1];
        var providerState = React.useState('');
        var provider = providerState[0];
        var setProvider = providerState[1];
        var modelState = React.useState('');
        var model = modelState[0];
        var setModel = modelState[1];
        var messageState = React.useState('');
        var message = messageState[0];
        var setMessage = messageState[1];

        function pluginSubject() {
          return !!(subject && subject.kind === 'bundle' && subject.pkg && subject.pkg.name === '@local/prompt-refiner');
        }

        function loadModels() {
          setBusy(true);
          setError('');
          fetch('/prompt-refiner/models', { method: 'GET' })
            .then(function (r) { return r.json(); })
            .then(function (body) {
              if (!body || !body.ok) throw new Error((body && body.error) || 'model-catalog');
              var providers = Array.isArray(body.providers) ? body.providers : [];
              var current = body.current || {};
              setData({ providers: providers, current: current });
              setProvider(current.provider || (providers[0] && providers[0].id) || '');
              setModel(current.model || (providers[0] && providers[0].models && providers[0].models[0] && providers[0].models[0].id) || '');
            })
            .catch(function (e) { setError(String(e && e.message ? e.message : e)); })
            .then(function () { setBusy(false); });
        }

        function toggle() {
          if (!open) loadModels();
          setOpen(!open);
          setMessage('');
        }

        function changeProvider(id) {
          setProvider(id);
          var found = data && data.providers ? data.providers.filter(function (p) { return p.id === id; })[0] : null;
          setModel(found && found.models && found.models[0] ? found.models[0].id : '');
        }

        function applyModel() {
          if (!provider || !model) return;
          setBusy(true);
          setError('');
          fetch('/prompt-refiner/model', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: provider, model: model })
          })
            .then(function (r) { return r.json(); })
            .then(function (body) {
              if (!body || !body.ok) throw new Error((body && (body.message || body.error)) || 'model-save-failed');
              setMessage(body.persisted ? tr(t, 'modelSaved') : tr(t, 'modelSessionOnly'));
              setData({ providers: data ? data.providers : [], current: body.current || { provider: provider, model: model } });
            })
            .catch(function (e) { setError(String(e && e.message ? e.message : e)); })
            .then(function () { setBusy(false); });
        }

        if (!pluginSubject()) return null;

        var providers = data && Array.isArray(data.providers) ? data.providers : [];
        var current = data && data.current ? data.current : {};
        var selectedProvider = providers.filter(function (p) { return p.id === provider; })[0] || null;
        var models = selectedProvider && Array.isArray(selectedProvider.models) ? selectedProvider.models : [];
        var shownModel = current.model || model || tr(t, 'modelSelect');
        var label = tr(t, 'modelButton').replace('{model}', shownModel);
        var panel = open ? h('div', {
          key: 'panel',
          style: {
            position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 1000,
            minWidth: '320px', maxWidth: '440px', padding: '10px', textAlign: 'left',
            border: '1px solid rgba(127,127,127,.35)', borderRadius: '10px',
            background: 'var(--dsh-bg-elevated, var(--dsh-surface, #25262b))',
            boxShadow: '0 8px 24px rgba(0,0,0,.35)', color: 'inherit', fontSize: '12px'
          }
        }, [
          h('div', { key: 'title', style: { fontWeight: 600, marginBottom: '8px' } }, tr(t, 'modelTitle')),
          busy && !data ? h('div', { key: 'loading', style: { opacity: 0.7 } }, tr(t, 'modelLoading')) : null,
          error ? h('div', { key: 'error', role: 'alert', style: { color: '#ff9b9b', marginBottom: '6px', wordBreak: 'break-word' } }, tr(t, 'modelFailed') + ': ' + error) : null,
          data ? h('label', { key: 'provider', style: { display: 'block', marginBottom: '6px' } }, [
            h('span', { key: 'pl', style: { display: 'block', opacity: 0.75, marginBottom: '2px' } }, tr(t, 'modelProvider')),
            h('select', {
              key: 'ps', value: provider, disabled: busy,
              onChange: function (e) { changeProvider(e.target.value); },
              style: { width: '100%', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid rgba(127,127,127,.35)', borderRadius: '6px', padding: '4px' }
            }, providers.map(function (p) { return h('option', { key: p.id, value: p.id }, p.name || p.id); }))
          ]) : null,
          data ? h('label', { key: 'model', style: { display: 'block', marginBottom: '8px' } }, [
            h('span', { key: 'ml', style: { display: 'block', opacity: 0.75, marginBottom: '2px' } }, tr(t, 'modelModel')),
            h('select', {
              key: 'ms', value: model, disabled: busy || !models.length,
              onChange: function (e) { setModel(e.target.value); },
              style: { width: '100%', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid rgba(127,127,127,.35)', borderRadius: '6px', padding: '4px' }
            }, models.length ? models.map(function (m) { return h('option', { key: m.id, value: m.id }, m.name || m.id); }) : [h('option', { key: '__empty', value: '' }, tr(t, 'modelEmpty'))])
          ]) : null,
          h('div', { key: 'actions', style: { display: 'flex', gap: '6px', justifyContent: 'flex-end', alignItems: 'center' } }, [
            message ? h('span', { key: 'msg', style: { marginRight: 'auto', opacity: 0.75 } }, message) : null,
            h('button', { key: 'cancel', type: 'button', style: buttonStyle(false), onClick: function () { setOpen(false); } }, tr(t, 'modelCancel')),
            h('button', { key: 'apply', type: 'button', style: buttonStyle(busy || !provider || !model), disabled: busy || !provider || !model, onClick: applyModel }, tr(t, 'modelApply'))
          ])
        ]) : null;

        return h('span', {
          className: 'prompt-refiner-model-picker',
          style: { position: 'relative', display: 'inline-block', marginRight: '6px' },
          title: tr(t, 'modelTitle')
        }, [
          h('button', { key: 'button', type: 'button', className: 'pr-btn pr-btn-model', style: buttonStyle(false), onClick: toggle, 'aria-expanded': open ? 'true' : 'false' }, label),
          panel
        ]);
      }

      class ModelPickerBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { failed: false };
        }
        static getDerivedStateFromError() { return { failed: true }; }
        componentDidCatch(error) { try { console.error('[prompt-refiner] model picker render failed', error); } catch (e) { /* ignore */ } }
        render() { return this.state.failed ? null : h(ModelPicker, this.props); }
      }

      class RefinerBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { failed: false };
        }
        static getDerivedStateFromError() {
          return { failed: true };
        }
        componentDidCatch(error) {
          try { console.error('[prompt-refiner] render failed', error); } catch (e) { /* ignore */ }
        }
        render() {
          if (this.state.failed) return null;
          return h(RefinerButtons, this.props);
        }
      }

      return {
        inject: ['slots', 'locale'],
        apply: function (ctx) {
          ctx.effect(function () { return ctx.locale.register(NS, DICT); });
          ctx.slots.inject('conversation.input.right', function () {
            return ctx.slots.register({
              name: 'conversation.input.right',
              id: 'prompt-refiner',
              order: 5,
              locale: NS
            }, RefinerBoundary);
          });
          ctx.slots.inject('plugins.detail.actions', function () {
            return ctx.slots.register({
              name: 'plugins.detail.actions',
              id: 'prompt-refiner-model',
              order: 10,
              locale: NS
            }, ModelPickerBoundary);
          });
        }
      };
    }
  });
})();
