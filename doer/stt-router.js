// Cloud transcription with automatic failover. One router serves several audio sources (roles: me, them) and
// keeps them all on the same provider. Providers are tried in order; one without a key is skipped, and when
// one fails for good (rejected key, out of credit, quota or rate limit, unreachable…) every role moves to the
// next one mid-session. The speech of the utterance in progress is replayed into the new provider, so the
// words being spoken at the moment of the switch aren't lost.
//
// providers: [{ name, label, apiKey, create({ apiKey, onTranscript, onError }) → stream }], in order, where a
// stream has push(Float32Array) / flush() / close() (see deepgram.js, speechmatics.js).
// onPartial(role, text, provider): the unfinished words of the line being spoken ('' once it's a line).
// onChange({ provider, from, error, skipped }): the active provider changed (provider null: none left).

const MAX_REPLAY = 16000 * 15; // samples of the current utterance kept per role for replay

function createRouter({ providers, roles, onLine, onPartial = () => {}, onChange = () => {} }) {
  let list = providers, index = -1, active = null, streams = {}, generation = 0;
  const pending = Object.fromEntries(roles.map((r) => [r, []])); // speech sent since the last utterance ended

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
        onTranscript: (text) => onLine(role, text, p.name),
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
  }

  advance();

  return {
    get provider() { return active; },

    push(role, chunk) {
      const p = pending[role];
      p.push(chunk);
      let total = p.reduce((n, c) => n + c.length, 0);
      while (total > MAX_REPLAY && p.length > 1) total -= p.shift().length;
      streams[role]?.push(chunk);
    },

    // The utterance has ended (or an Ask needs the words now): finish it, then forget its audio.
    async flush(role) {
      const which = role ? [role] : roles;
      await Promise.all(which.map(async (r) => {
        const sent = pending[r].length;
        await streams[r]?.flush();
        pending[r].splice(0, sent);
      }));
    },

    close() { generation++; active = null; return closeAll(); },

    // Start over from the first provider, e.g. after a key was changed mid-session.
    reset(newProviders = list) { list = newProviders; index = -1; active = null; advance(); },
  };
}

module.exports = { createRouter };
