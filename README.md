# Glance

A small Electron overlay for Windows that lets you ask a question about what's on your screen or what you're hearing, and answers it using your own logged-in ChatGPT or Claude web chat. It's a from-scratch reimplementation modelled on Cluely's behaviour.

## How it works

- **Overlay:** a floating window that can be hidden or made invisible, with global shortcuts.
- **Chat bridge** ([glance/chat-bridge.js](glance/chat-bridge.js)): drives a hidden window logged in to ChatGPT or Claude, selected by chat ID. No API key needed. The page selectors may need fixing when either site changes its markup.
- **Local speech-to-text** ([glance/transcriber.js](glance/transcriber.js)): Whisper via transformers.js. Audio never leaves the machine.
- **Sentence segmentation** ([glance/vad.js](glance/vad.js)): Silero VAD cuts audio into sentences before transcription.
- **Screenshots:** sent only on demand, or with every question if you choose that mode.

Whisper and VAD models are downloaded on first use (about 80 MB for standard quality, about 250 MB for high).

## Run

Requires Node.js.

```
cd glance
npm install
npm start
```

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
npm test
```

## Notes

`*.exe` is git-ignored. The original installer is kept locally for analysis only and is not redistributed.
