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
- **Local speech-to-text**: Silero VAD ([glance/vad.js](glance/vad.js)) cuts audio into sentences, and Whisper ([glance/transcriber.js](glance/transcriber.js)) transcribes them. Audio never leaves the machine.

**Screen UI** (plain HTML: [chat.html](glance/chat.html), [control.html](glance/control.html), [dashboard.html](glance/dashboard.html)): the live transcript, AI answers, past sessions and settings.

Whisper and VAD models are downloaded on first use (about 80 MB for standard quality, about 250 MB for high).

### Speechmatics (optional, cloud)

Under Audio Settings you can switch the transcription provider to Speechmatics real-time ([glance/speechmatics.js](glance/speechmatics.js)). You need an API key, entered there (stored encrypted) or set as `SPEECHMATICS_API_KEY`.

- **Only speech is sent:** Silero VAD still runs locally, and audio goes to Speechmatics only while someone is speaking. When they stop, the utterance is closed so its words arrive promptly.
- **Connections:** a session uses two connections (you + them), which is the free plan's limit, so Test Microphone uses local Whisper while a session runs.
- **Fallback:** if Speechmatics fails (rejected key, quota or credits used up, no connection), the session switches to local Whisper and says so.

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
