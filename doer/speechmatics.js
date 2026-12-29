// Speechmatics real-time transcription over a WebSocket (https://docs.speechmatics.com/rt-api-ref).
// One stream per audio source; audio is 16 kHz mono float, sent as-is (pcm_f32le). The connection opens
// on the first audio, and reopens on the next audio after a recoverable drop (idle/session timeout, network).
const WebSocket = require('ws');

const REGIONS = {
  global: 'wss://global.rt.speechmatics.com/v2/', // routed to the nearest region
  eu: 'wss://eu.rt.speechmatics.com/v2/',
  us: 'wss://us.rt.speechmatics.com/v2/',
};
const RATE = 16000;
const MAX_BUFFER = RATE * 60; // samples held while (re)connecting; older audio is dropped
const FLUSH_TIMEOUT = 1500;   // flush() never holds an Ask up longer than this
const FLUSH_QUIET = 700;      // …or than this when no words are waiting: the service then often doesn't answer at all
const CLOSE_TIMEOUT = 2500;   // close() waits this long for the last words
const PING_MS = 30000;        // the server ends a session after 3 min with no audio and no ping/pong
const MAX_DROPS = 3;          // recoverable drops in a row (with no words in between) before giving up

// Error types worth reconnecting after (only once a session had started). Anything else ends the stream:
// a wrong key, no credit left, over the concurrency limit, or a config the server won't take.
const TRANSIENT = new Set(['idle_timeout', 'session_timeout', 'job_error', 'unknown_error']);
const TRANSIENT_CLOSE = new Set([1006, 1008, 1011, 4013]);
const REASONS = {
  not_authorised: 'the API key was rejected',
  quota_exceeded: 'too many sessions at once (the free plan allows 2)',
  timelimit_exceeded: 'your Speechmatics usage quota is used up',
  not_allowed: 'this account isn’t allowed to do that',
  invalid_language: 'this language isn’t available',
  invalid_model: 'this language or accuracy isn’t available',
};

const appendPiece = (text, piece) => (/^[.,!?;:]/.test(piece) ? text.trimEnd() + piece : text + piece);

// Doer's language codes (en-US, yue-HK, zh-CN…) → Speechmatics codes (en, yue, cmn…).
const languageCode = (lang) => {
  const code = String(lang).split('-')[0].toLowerCase();
  return code === 'zh' ? 'cmn' : code;
};

function createStream({
  apiKey, region = 'global', url = REGIONS[region] ?? REGIONS.global, language = 'en-US', operatingPoint = 'standard', maxDelay = 1.5, keyterms = [],
  onTranscript, onPartial = () => {}, onError = () => {}, onStatus = () => {},
}) {
  let ws = null, started = false, lastError = null, ping = null, drops = 0;
  let dead = false, closing = null, finishClose = null;
  let buffer = [], buffered = 0, seqNo = 0;
  let text = '', waiting = false, sentSinceFlush = false, flushing = null, flushWaiters = [];

  // Speechmatics sends finished words a few at a time; they're joined into one line per sentence/utterance.
  const emit = () => { const t = text.trim(); text = ''; waiting = false; if (t) { drops = 0; onTranscript(t); onPartial(''); } };
  // The words of the line in progress, as they're heard: finished words not yet in a line + partial ones.
  const showPartial = (partial = '') => { const t = appendPiece(text, partial).trim(); waiting = !!t; onPartial(t); };
  const settleFlush = () => { flushWaiters.splice(0).forEach((r) => r()); flushing = null; };

  function teardown() {
    clearInterval(ping);
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {}); // a late socket error must not crash the app
      if (ws.readyState === WebSocket.OPEN) ws.close(1000); else ws.terminate();
    }
    ws = null;
    started = false;
  }

  function fail(err) {
    if (dead) return;
    dead = true;
    emit();
    settleFlush();
    teardown();
    onError(err);
  }

  function connect() {
    started = false; seqNo = 0; lastError = null;
    ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    ws.on('unexpected-response', (_req, res) => fail(Object.assign(
      new Error(res.statusCode === 401 ? 'Speechmatics: the API key was rejected' : `Speechmatics: refused the connection (HTTP ${res.statusCode})`),
      { provider: 'speechmatics', type: res.statusCode === 401 ? 'not_authorised' : 'http_error', code: res.statusCode })));
    ws.on('open', () => {
      ws.send(JSON.stringify({
        message: 'StartRecognition',
        audio_format: { type: 'raw', encoding: 'pcm_f32le', sample_rate: RATE },
        transcription_config: {
          language: languageCode(language),
          // `model` is the current name for what used to be `operating_point` (same values).
          model: operatingPoint === 'enhanced' ? 'enhanced' : 'standard',
          max_delay: maxDelay,
          enable_partials: true,
          ...(keyterms.length && { additional_vocab: keyterms.map((content) => ({ content })) }), // names / jargon
        },
      }));
      ping = setInterval(() => ws?.ping(), PING_MS);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      switch (m.message) {
        case 'RecognitionStarted':
          started = true;
          onStatus('connected');
          for (const c of buffer.splice(0)) sendAudio(c);
          buffered = 0;
          break;
        case 'AddTranscript':
          // Punctuation arrives as its own piece ("? "), attached to the previous word: no space before it.
          text = appendPiece(text, m.metadata?.transcript ?? '');
          if (m.results?.some((r) => r.is_eos)) emit(); // end of a sentence
          else showPartial();
          break;
        case 'AddPartialTranscript': // may still change; replaced by the next one
          showPartial(m.metadata?.transcript ?? '');
          break;
        case 'EndOfUtterance':
          emit();
          settleFlush();
          break;
        case 'EndOfTranscript':
          emit();
          settleFlush();
          finishClose?.();
          break;
        case 'Error':
          lastError = m; // the server closes the connection next
          break;
      }
    });
    ws.on('error', (e) => { lastError ??= { type: 'network', reason: e.message }; });
    ws.on('close', (code) => {
      if (closing || dead) return;
      const recoverable = started && (lastError ? TRANSIENT.has(lastError.type) : TRANSIENT_CLOSE.has(code)) && ++drops <= MAX_DROPS;
      if (!recoverable) {
        const why = REASONS[lastError?.type] ?? lastError?.reason ?? `connection closed (code ${code})`;
        return fail(Object.assign(new Error(`Speechmatics: ${why}`), { provider: 'speechmatics', type: lastError?.type ?? 'closed', code }));
      }
      emit();
      settleFlush();
      teardown(); // reconnects on the next audio
      onStatus('reconnecting');
    });
  }

  function sendAudio(chunk) {
    ws.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    seqNo++;
    sentSinceFlush = true;
  }

  return {
    // Audio in (Float32Array, 16 kHz mono). Held until recognition has started, at most MAX_BUFFER samples.
    push(chunk) {
      if (dead || closing || !chunk.length) return;
      if (!ws) connect();
      if (started) return sendAudio(chunk);
      buffer.push(chunk);
      buffered += chunk.length;
      while (buffered > MAX_BUFFER && buffer.length > 1) buffered -= buffer.shift().length;
    },

    // Finish the words heard so far (used when the speaker stops, and before an Ask). Resolves when they've
    // arrived or after FLUSH_TIMEOUT, whichever is first.
    flush() {
      if (!started || !sentSinceFlush) return flushing ?? Promise.resolve();
      sentSinceFlush = false;
      ws.send(JSON.stringify({ message: 'ForceEndOfUtterance' }));
      const p = new Promise((resolve) => {
        flushWaiters.push(resolve);
        setTimeout(() => { if (flushing === p) settleFlush(); }, waiting ? FLUSH_TIMEOUT : FLUSH_QUIET);
      });
      flushing = p;
      return p;
    },

    // End the session: EndOfStream, wait for the last words (EndOfTranscript) or CLOSE_TIMEOUT, disconnect.
    close() {
      if (closing) return closing;
      if (dead || !ws) { dead = true; return Promise.resolve(); }
      closing = new Promise((resolve) => {
        const timer = setTimeout(() => finishClose(), CLOSE_TIMEOUT);
        finishClose = () => { clearTimeout(timer); finishClose = null; emit(); settleFlush(); teardown(); dead = true; resolve(); };
        if (started) ws.send(JSON.stringify({ message: 'EndOfStream', last_seq_no: seqNo }));
        else finishClose();
      });
      return closing;
    },

    get seqNo() { return seqNo; },
  };
}

module.exports = { createStream, languageCode, appendPiece, REGIONS };
