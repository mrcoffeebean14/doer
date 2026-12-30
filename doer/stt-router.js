// Cloud transcription with automatic failover. One router serves several audio sources (roles: me, them) and
// keeps them all on the same provider. Providers are tried in order; one without a key is skipped, and when
// one fails for good (rejected key, out of credit, quota or rate limit, unreachable…) every role moves to the
// next one mid-session. The speech of the utterance in progress is replayed into the new provider, so the
// words being spoken at the moment of the switch aren't lost.
//
// providers: [{ name, label, apiKey, create({ apiKey, onTranscript, onError }) → stream }], in order, where a
// stream has push(Float32Array) / flush() / close() (see deepgram.js, speechmatics.js).
// When every provider has failed, they're tried again from the first after a few seconds, for as long as the session
// lasts: a dropped connection mustn't end the transcript. The speech in between is kept (the last MAX_REPLAY).
// onPartial(role, text, provider): the unfinished words of the line being spoken ('' once it's a line).
// onChange({ provider, from, error, skipped }): the active provider changed (provider null: none right now).

const MAX_REPLAY = 16000 * 60; // samples kept per role for replay: the current utterance, or what was said while offline

const OVERLAP = 16000 * 5; // kept once a line has arrived: what came after it, so a replay doesn't repeat the line
const RETRY_MS = [2000, 5000, 10000, 20000, 30000];
const OFFLINE_MS = 3000; // a lost connection may be back any moment; a rejected key or used-up quota won't be

function createRouter({ providers, roles, onLine, onPartial = () => {}, onChange = () => {}, retryMs = RETRY_MS }) {
  let list = providers, index = -1, active = null, streams = {}, generation = 0, retry = null, failures = 0, closed = false;
  const pending = Object.fromEntries(roles.map((r) => [r, []])); // speech sent since the last utterance ended

  function trim(role, max) {
    const p = pending[role];
    let total = p.reduce((n, c) => n + c.length, 0);
    while (total > max && p.length > 1) total -= p.shift().length;
  }

  function closeAll() {
    const old = Object.values(streams);
    streams = {};
    return Promise.all(old.map((s) => s.close()));
  }

  function advance(error = null) {
    const from = active;
    closeAll();
    for (const role of roles) onPartial(role, '', from); // a switched-away provider's words-in-progress go
    const gen = ++generation;
    const skipped = [];
    for (index++; index < list.length; index++) {
      const p = list[index];
      if (!p.apiKey) { skipped.push(p.name); continue; }
      active = p.name;
      streams = Object.fromEntries(roles.map((role) => [role, p.create({
        apiKey: p.apiKey,
        onTranscript: (text) => { failures = 0; trim(role, OVERLAP); onLine(role, text, p.name); },
        onPartial: (text) => { if (gen === generation) onPartial(role, text, p.name); },
        // Both roles can fail at once (same key, same quota): only the first error of this generation counts.
        onError: (e) => { if (gen === generation) advance(e); },
      })]));
      for (const role of roles) for (const chunk of pending[role]) streams[role].push(chunk);
      onChange({ provider: p.name, from, error, skipped });
      return;
    }
    active = null;
    onChange({ provider: null, from, error, skipped });
    if (!error || closed) return;
    const wait = retryMs[Math.min(failures++, retryMs.length - 1)];
    const offline = error.code === 1006 || error.type === 'network';
    retry = setTimeout(restart, offline ? Math.min(wait, OFFLINE_MS) : wait);
  }

  function restart() { clearTimeout(retry); index = -1; active = null; advance(); }

  advance();

  return {
    get provider() { return active; },

    push(role, chunk) {
      pending[role].push(chunk);
      trim(role, MAX_REPLAY);
      streams[role]?.push(chunk);
    },

    // The utterance has ended (or an Ask needs the words now): finish it, then forget its audio.
    async flush(role) {
      const which = role ? [role] : roles;
      await Promise.all(which.map(async (r) => {
        if (!streams[r]) return; // no provider right now: kept for when there is one again
        const sent = new Set(pending[r]);
        await streams[r].flush();
        pending[r] = pending[r].filter((c) => !sent.has(c));
      }));
    },

    close() { closed = true; clearTimeout(retry); generation++; active = null; return closeAll(); },

    // Start over from the first provider, e.g. after a key was changed mid-session.
    reset(newProviders = list) { list = newProviders; failures = 0; restart(); },
  };
}

module.exports = { createRouter };
