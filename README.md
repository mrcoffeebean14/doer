# Glance

A small Electron overlay for Windows that lets you ask a question about what's on your screen or what you're hearing, and answers it using your own logged-in ChatGPT or Claude web chat.

## How it works

Glance has three layers.

**Rust native module** ([glance/native/](glance/native/)), Windows only:
- Records the speakers (the other person, through WASAPI loopback) and your mic, as 16 kHz mono.
- Removes speaker echo from the mic with a pure-Rust port of WebRTC's AEC3, so the other person isn't transcribed as you when you don't wear headphones.
- Spots Zoom, Teams or Google Meet using the mic, from Windows' microphone privacy records and window titles.
- Checks that the overlay really is excluded from screen capture.

**Main process** ([glance/main.js](glance/main.js)):
- Overlay windows that can be made invisible to screen shares, with global shortcuts and screenshots.
- Offers to start listening when a meeting starts.
- Updates itself from GitHub Releases.
- **Chat bridge** ([glance/chat-bridge.js](glance/chat-bridge.js)): drives a hidden window logged in to ChatGPT or Claude, selected by chat ID. No API key needed. The page selectors may need fixing when either site changes its markup.
- **Transcription:** Deepgram ([glance/deepgram.js](glance/deepgram.js)) and Speechmatics ([glance/speechmatics.js](glance/speechmatics.js)) real-time, one primary and the other as automatic fallback ([glance/stt-router.js](glance/stt-router.js)). Silero VAD ([glance/vad.js](glance/vad.js)) runs locally first and decides what to send: audio goes out only while someone is speaking, and when they stop, the utterance is closed so its words arrive promptly.

**Screen UI** (plain HTML: [chat.html](glance/chat.html), [control.html](glance/control.html), [dashboard.html](glance/dashboard.html)): the live transcript, AI answers, past sessions and settings.

### Transcription setup

In Audio Settings, choose the primary provider (Deepgram or Speechmatics) and add API keys. Keys are stored encrypted, or can be set as `DEEPGRAM_API_KEY` / `SPEECHMATICS_API_KEY`.

- **Failover:** if the primary fails mid-session (key rejected, out of credit, quota or rate limit, unreachable), the session switches to the other provider and says so. The utterance in progress is replayed there, so it isn't lost. A provider without a key is skipped, and changing a key mid-session retries from the primary.
- **No provider left:** without any working provider the session still runs (asking about the screen works) but has no transcript.
- **Brief drops:** short disconnects reconnect on their own.
- **Models:** Deepgram uses Nova-3. Speechmatics uses Standard or Enhanced, following the accuracy setting.
- **Connections:** a session uses two connections (you + them), which is Speechmatics' free-plan limit, so Test Microphone can't transcribe while a session runs.
- **Model download:** the VAD model (about 2 MB) is downloaded on first use.

## Run

Requires Node.js, plus Rust with the MSVC toolchain (`rustup default stable-msvc`) to build the native module.

```
cd glance
npm install
npm start        # builds the native module, then starts the app
```

## Build an installer and release

```
npm run dist     # dist/Glance Setup <version>.exe, unsigned
npm run release  # builds and publishes a GitHub Release; needs GH_TOKEN with repo access
```

To ship an update, bump `version` in `glance/package.json` and run `npm run release`. Installed copies check every 6 hours and install the update on the next quit. The installer is unsigned, so Windows SmartScreen warns on first install.

## Default shortcuts

| Action | Shortcut |
|---|---|
| Show / hide | Ctrl+\ |
| Ask | Ctrl+Enter |
| Ask with screenshot | Ctrl+Shift+Enter |
| Clear | Ctrl+R |
| Start / stop session | Ctrl+Shift+\ |
| Move window | Ctrl+Arrows |
| Scroll answer | Ctrl+Shift+Up / Down |

## Tests

```
cd glance
npm test   # Rust tests (echo cancellation, meeting detection) + the app's Electron tests
```
