// Local stand-ins for the Deepgram and Speechmatics real-time services (no keys or network needed).
// Each "recognises" mock.line when asked to finish an utterance (or the next of mock.lines, if any), and
// records what it receives. Deepgram also sends an interim (not final) result once audio starts arriving.
// Set mock.reject to an HTTP status (401, 402, 429…) to refuse new connections the way the real service does.
const { WebSocketServer } = require('ws');

function server(onConnection) {
  const mock = { conns: [], reject: 0, line: 'Can you explain how a HashMap works?', lines: [] };
  mock.next = () => mock.lines.shift() ?? mock.line;
  const wss = new WebSocketServer({ port: 0, verifyClient: (_i, cb) => (mock.reject ? cb(false, mock.reject, 'Refused', { 'dg-error': 'mock refusal' }) : cb(true)) });
  wss.on('connection', (ws, req) => {
    const c = { url: new URL(req.url, 'ws://x'), auth: req.headers.authorization, json: [], frames: [], ws };
    mock.conns.push(c);
    ws.on('message', (data, isBinary) => {
      if (isBinary) { c.frames.push(Buffer.from(data)); return onConnection(mock, c, { audio: true }, (o) => ws.send(JSON.stringify(o))); }
      const m = JSON.parse(data);
      c.json.push(m);
      onConnection(mock, c, m, (o) => ws.send(JSON.stringify(o)));
    });
  });
  mock.ready = new Promise((resolve) => wss.on('listening', resolve));
  mock.url = () => `ws://127.0.0.1:${wss.address().port}/v2/`;
  mock.stop = () => wss.close();
  return mock;
}

const mockSpeechmatics = () => server((mock, c, m, say) => {
  if (m.message === 'StartRecognition') say({ message: 'RecognitionStarted' });
  if (m.message === 'ForceEndOfUtterance') {
    say({ message: 'AddTranscript', forced: true, metadata: { transcript: mock.next() }, results: [] });
    say({ message: 'EndOfUtterance' });
  }
  if (m.message === 'EndOfStream') say({ message: 'EndOfTranscript' });
});

const mockDeepgram = () => server((mock, c, m, say) => {
  const result = (extra) => say({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: mock.next() }] }, ...extra });
  if (m.audio && c.frames.length % 5 === 3) say({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Can you' }] } });
  if (m.type === 'Finalize') result({ from_finalize: true });
  if (m.type === 'CloseStream') {
    say({ type: 'Metadata', request_id: 'mock' });
    c.ws.close(1000);
  }
});

// For app tests: start both and point the clients at them.
function installMocks() {
  const deepgram = mockDeepgram(), speechmatics = mockSpeechmatics();
  const ready = Promise.all([deepgram.ready, speechmatics.ready]).then(() => {
    require('../deepgram').ENDPOINT.url = deepgram.url();
    require('../speechmatics').REGIONS.global = speechmatics.url();
  });
  return { deepgram, speechmatics, ready };
}

module.exports = { mockDeepgram, mockSpeechmatics, installMocks };
