// Deepgram live transcription over a WebSocket (https://developers.deepgram.com/docs/lower-level-websockets).
// Same interface as speechmatics.js: push(audio) / flush() / close(), onTranscript(line), onError(fatal error).
// Audio comes in as 16 kHz mono float and goes out as linear16. The connection opens on the first audio, and
// reopens on the next audio after a recoverable drop (idle timeout, network).
const WebSocket = require('ws');

const ENDPOINT = { url: 'wss://api.deepgram.com/v1/listen' }; // tests point this at a mock server
const RATE = 16000;
const MAX_BUFFER = RATE * 60; // samples held while (re)connecting; older audio is dropped
const FLUSH_TIMEOUT = 1500;   // flush() never holds an Ask up longer than this
const FLUSH_QUIET = 700;      // …or than this when no words are waiting: the service then often doesn't answer at all
const CLOSE_TIMEOUT = 2500;   // close() waits this long for the last words
const KEEPALIVE_MS = 5000;    // Deepgram closes a socket after ~10 s with no audio and no KeepAlive
const MAX_DROPS = 3;          // recoverable drops in a row (with no words in between) before giving up

// Handshake refusals: 400 (e.g. a language the model doesn't have), 401 bad key, 402 out of credit,
// 403 no access to the model, 429 rate/concurrency limit. All end this stream for the session.
const HTTP_REASONS = {
  400: 'the request was refused (language or setting not supported)',
  401: 'the API key was rejected',
  402: 'out of credits',
  403: 'this key has no access to the model',
  429: 'rate or concurrency limit reached',
};

// Doer's language codes → Deepgram's (nova-3 has every language Doer offers). Regional English (en-IN,
// en-GB…) is kept as is, for comparing it with en-US / en in tools/stt-eval.js.
const languageCode = (lang) => {
  const s = String(lang);
  if (s === 'en' || /^en-/.test(s) || s === 'zh-CN') return s;
  if (s === 'yue-HK') return 'zh-HK'; // Cantonese
  return s.split('-')[0].toLowerCase();
};

// float [-1, 1] → 16-bit little-endian PCM
function toLinear16(chunk) {
  const out = new Int16Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    const v = Math.max(-1, Math.min(1, chunk[i]));
    out[i] = Math.round(v * 32767);
  }
  return Buffer.from(out.buffer);
}

function createStream({
  apiKey, model = 'nova-3', language = 'en-US', url = ENDPOINT.url, keepAliveMs = KEEPALIVE_MS, keyterms = [],
  onTranscript, onPartial = () => {}, onError = () => {}, onStatus = () => {},
}) {
  let ws = null, open = false, keepAlive = null, lastSent = 0, drops = 0;
  let dead = false, closing = null, finishClose = null;
  let buffer = [], buffered = 0;
  let text = '', waiting = false, sentSinceFlush = false, flushing = null, flushWaiters = [];

  const emit = () => {
    const t = text.trim();
    text = ''; waiting = false;
    if (t) { drops = 0; onTranscript(t); onPartial(''); }
  };
  // The words of the line in progress, as they're heard: finished words not yet in a line + interim ones.
  const showPartial = (interim = '') => { const t = `${text} ${interim}`.trim(); waiting = !!t; onPartial(t); };
  const settleFlush = () => { flushWaiters.splice(0).forEach((r) => r()); flushing = null; };
  const fatal = (reason, extra) => Object.assign(new Error(`Deepgram: ${reason}`), { provider: 'deepgram', ...extra });

  function teardown() {
    clearInterval(keepAlive);
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {}); // a late socket error must not crash the app
      if (ws.readyState === WebSocket.OPEN) ws.close(1000); else ws.terminate();
    }
    ws = null;
    open = false;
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
    const q = new URLSearchParams({
      model, language: languageCode(language), encoding: 'linear16', sample_rate: String(RATE), channels: '1',
      smart_format: 'true', punctuate: 'true', interim_results: 'true',
    });
    for (const k of keyterms) q.append('keyterm', k); // names / jargon to listen for (nova-3)
    ws = new WebSocket(`${url}?${q}`, { headers: { Authorization: `Token ${apiKey}` } });
    ws.on('unexpected-response', (_req, res) => {
      const detail = res.headers['dg-error'];
      fail(fatal(HTTP_REASONS[res.statusCode] ?? `refused the connection (HTTP ${res.statusCode})`, { code: res.statusCode, detail }));
    });
    ws.on('open', () => {
      open = true;
      onStatus('connected');
      for (const c of buffer.splice(0)) sendAudio(c);
      buffered = 0;
      // Silence isn't sent (only speech), so keep the socket alive in between.
      keepAlive = setInterval(() => {
        if (Date.now() - lastSent >= keepAliveMs && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }, keepAliveMs);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.type === 'Results' && m.is_final) {
        const t = m.channel?.alternatives?.[0]?.transcript?.trim();
        if (t) text += ` ${t}`;
        // A line per sentence, like Speechmatics: at end punctuation, or when the utterance is finalized (Doer's
        // VAD heard the speaker stop). Not at speech_final: with Deepgram's default 10 ms endpointing it fires at
        // any small pause and splits sentences ("Can you explain how a hashmap" / "works?").
        if (m.from_finalize || /[.?!]$/.test(t ?? '')) emit();
        else showPartial();
        if (m.from_finalize) settleFlush();
      } else if (m.type === 'Results') {
        showPartial(m.channel?.alternatives?.[0]?.transcript ?? ''); // interim: may still change
      } else if (m.type === 'Metadata') {
        finishClose?.(); // sent after the last Results when the stream is closed
      }
    });
    ws.on('error', () => {}); // the close that follows decides what happens
    ws.on('close', (code) => {
      if (closing || dead) return;
      // 1008 DATA-0000: the audio couldn't be decoded, which retrying won't fix. 1011 (NET-0001/0002 idle
      // timeouts) and dropped connections reconnect on the next audio.
      if (code === 1008 || !open || ++drops > MAX_DROPS) return fail(fatal(code === 1008 ? 'the audio was rejected' : `connection closed (code ${code})`, { code }));
      emit();
      settleFlush();
      teardown();
      onStatus('reconnecting');
    });
  }

  function sendAudio(chunk) {
    ws.send(toLinear16(chunk));
    lastSent = Date.now();
    sentSinceFlush = true;
  }

  return {
    // Audio in (Float32Array, 16 kHz mono). Held until the socket is open, at most MAX_BUFFER samples.
    push(chunk) {
      if (dead || closing || !chunk.length) return;
      if (!ws) connect();
      if (open) return sendAudio(chunk);
      buffer.push(chunk);
      buffered += chunk.length;
      while (buffered > MAX_BUFFER && buffer.length > 1) buffered -= buffer.shift().length;
    },

    // Finish the words heard so far: Finalize, then wait for its result or FLUSH_TIMEOUT (Deepgram may not
    // answer when there's too little audio left to process).
    flush() {
      if (!open || !sentSinceFlush) return flushing ?? Promise.resolve();
      sentSinceFlush = false;
      ws.send(JSON.stringify({ type: 'Finalize' }));
      const p = new Promise((resolve) => {
        flushWaiters.push(resolve);
        setTimeout(() => { if (flushing !== p) return; emit(); settleFlush(); }, waiting ? FLUSH_TIMEOUT : FLUSH_QUIET);
      });
      flushing = p;
      return p;
    },

    // End the session: CloseStream, wait for the last words (Metadata / socket close) or CLOSE_TIMEOUT.
    close() {
      if (closing) return closing;
      if (dead || !ws) { dead = true; return Promise.resolve(); }
      closing = new Promise((resolve) => {
        const timer = setTimeout(() => finishClose(), CLOSE_TIMEOUT);
        finishClose = () => { clearTimeout(timer); finishClose = null; emit(); settleFlush(); teardown(); dead = true; resolve(); };
        ws.on('close', () => finishClose?.());
        if (open) ws.send(JSON.stringify({ type: 'CloseStream' }));
        else finishClose();
      });
      return closing;
    },
  };
}

module.exports = { createStream, languageCode, toLinear16, ENDPOINT };
