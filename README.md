# Doer

A small Electron overlay for Windows that lets you ask a question about what's on your screen or what you're hearing, and answers it using your own logged-in ChatGPT or Claude web chat.

## How it works

Doer has three layers.

**Rust native module** ([doer/native/](doer/native/)), Windows only:
- Records the speakers (the other person, through WASAPI loopback) and your mic, as 16 kHz mono.
- Removes speaker echo from the mic with a pure-Rust port of WebRTC's AEC3, so the other person isn't transcribed as you when you don't wear headphones.
- Spots Zoom, Teams or Google Meet using the mic, from Windows' microphone privacy records and window titles.
- Checks that the overlay really is excluded from screen capture.

**Main process** ([doer/main.js](doer/main.js)):
- Overlay windows that can be made invisible to screen shares, with global shortcuts and screenshots.
- Offers to start listening when a meeting starts.
- Updates itself from GitHub Releases.
- **Chat bridge** ([doer/chat-bridge.js](doer/chat-bridge.js)): drives a hidden window logged in to ChatGPT or Claude, selected by chat ID. No API key needed. The chat is opened ahead of the first question, and answers stream in as the page changes. If the main service fails before answering (logged out, limit reached, site down…), the question goes to the other one, if it has a chat link. Meeting notes go to a new chat in a separate window. When a site changes its markup, fixed page selectors can be published without a release (see below).
- **Transcription:** Deepgram ([doer/deepgram.js](doer/deepgram.js)) and Speechmatics ([doer/speechmatics.js](doer/speechmatics.js)) real-time, one primary and the other as automatic fallback ([doer/stt-router.js](doer/stt-router.js)). Silero VAD ([doer/vad.js](doer/vad.js)) runs locally first and decides what to send: audio goes out only while someone is speaking, and when they stop, the utterance is closed so its words arrive promptly.

**Screen UI** (plain HTML: [chat.html](doer/chat.html), [control.html](doer/control.html), [dashboard.html](doer/dashboard.html)): the live transcript, AI answers, past sessions and settings.

### AI chat setup

In AI chat settings, pick the main service (ChatGPT or Claude), and for each service you use, log in (inside Doer) and paste the link of the chat Doer should post into. Anything written at the top of that chat applies to every answer.

- **Log in with email**, not "Continue with Google": Google refuses sign-ins inside apps' built-in browsers ("This browser or app may not be secure"), and Doer then says so. If your account only ever used Google, set a password with "Forgot password" on the login page first.
- **Switching:** questions stay with your main service. If it fails, Doer says why and offers a button to ask the other one; the chat window always shows which service is answering, and clicking its name switches. To have Doer switch by itself, turn on Settings → AI chat → Switch services automatically.
- **Screenshots:** a question with a screenshot goes out only once the picture has really been uploaded. If it can't be, Doer says so instead of sending the question without it.
- **Humanize:** the ✍ Humanize button next to Follow-up questions and Recap asks the chat to rewrite its last answer so it sounds natural, the way you'd say it aloud. The new version appears under the original. Free: it's one more message in your chat.
- **New chat for each session** (optional): each session starts new chats instead of using the links, with your mode sent first.
- **Answer speed:** the Sessions page shows the median and slowest time to first words and to a finished answer; each answer in a session shows its own.

### Transcription setup

In Audio Settings, choose the primary provider (Deepgram or Speechmatics) and add API keys. Keys are stored encrypted, or can be set as `DEEPGRAM_API_KEY` / `SPEECHMATICS_API_KEY`.

- **Failover:** if the primary fails mid-session (key rejected, out of credit, quota or rate limit, unreachable), the session switches to the other provider and says so. The utterance in progress is replayed there, so it isn't lost. A provider without a key is skipped, and changing a key mid-session retries from the primary.
- **No provider left:** without any working provider the session still runs (asking about the screen works) but has no transcript.
- **Brief drops:** short disconnects reconnect on their own.
- **Models:** Deepgram uses Nova-3. Speechmatics uses Standard or Enhanced, following the accuracy setting.
- **Other person missing?** Set Audio Settings → Speaker / Output Source to the device your call app plays through. Teams and other call apps often use Windows' default communications device.
- **Connections:** a session uses two connections (you + them), which is Speechmatics' free-plan limit, so Test Microphone can't transcribe while a session runs.
- **Speech detection model:** included (Silero VAD, about 2 MB, MIT licence); nothing is downloaded.
- **When something goes wrong:** `%APPDATA%\doer\doer.log` lists errors with their time. It never contains your questions, answers or transcript, so it can be attached to a bug report.

## Run

Requires Node.js, plus Rust with the MSVC toolchain (`rustup default stable-msvc`) to build the native module.

```
cd doer
npm install
npm start        # builds the native module, then starts the app
```

## Measure

From `doer/`:

```
node tools/bridge-check.js --provider all        # live ChatGPT + Claude: page elements, then one real answer, timed
node tools/bridge-check.js --no-send --typing    # page elements, and typing vs pasting a long message; sends nothing
node tools/bridge-check.js --fake                # the same against test/fake-chat.html, no account needed

node --env-file=../.env tools/stt-eval.js record clips/normal.wav --raw   # read the paragraph aloud
node --env-file=../.env tools/stt-eval.js eval clips/normal.wav --aec     # word error rate and speed per variant
```

`bridge-check` uses Doer's chat login, so close Doer first, and it sends one short message into the saved chat. `record --raw` saves the mic without echo cancellation plus the speaker audio, so `eval` can replay the same clip with `--post-filter`, `--gain-control`, `--lang`, `--quality` or `--keyterms` (see the top of [tools/stt-eval.js](doer/tools/stt-eval.js)). Next steps and their order: [PLAN.md](PLAN.md).

## Build an installer and release

```
npm run dist     # dist/Doer Setup <version>.exe, unsigned
npm run release  # builds and publishes a GitHub Release; needs GH_TOKEN with repo access
```

With the GitHub CLI logged in, `GH_TOKEN=$(gh auth token) npm run release` provides the token. Before a release, run `bridge-check` (above) against the live sites.

To ship an update, bump `version` in `doer/package.json` and run `npm run release`. Installed copies check every 6 hours and install the update on the next quit. The installer is unsigned, so Windows SmartScreen warns on first install.

### Fixing the chat sites' selectors without a release

Write a `selectors.json` with only the fields that changed, e.g. `{ "providers": { "chatgpt": { "send": "…" } } }` (fields: `input`, `send`, `reply`, `busy`), then:

```
node tools/sign-selectors.js selectors.json          # needs the private key: ~/.doer/selectors.key or SELECTORS_SIGNING_KEY
gh release upload selectors selectors.json selectors.sig --clobber
```

The first time, create the release: `gh release create selectors --prerelease --title "Selector updates" --notes ""` (a prerelease, so auto-update ignores it). Installed copies pick the files up within 6 hours, or right after a page element goes missing. Keep the private key out of the repo, and back it up: without it, no update can be signed.

## Default shortcuts

| Action | Shortcut |
|---|---|
| Show / hide | Ctrl+\ |
| Ask | Ctrl+Enter |
| Ask with screenshot | Ctrl+Shift+Enter |
| Clear | Ctrl+R |
| Start / stop session | Ctrl+Shift+\ |
| Move window | Drag the logo, or Ctrl+Arrows |
| Scroll answer | Ctrl+Shift+Up / Down |

Double-click the logo to put the pill back at the top of the screen. Near the bottom of the screen, the chat opens above the pill.

## Suggest an improvement

Have an idea? **[Fill in the suggestion form](https://github.com/mrcoffeebean14/doer/issues/new?template=suggestion.yml)**. It asks which part of Doer the idea is about, what should change, and why it helps. You need a GitHub account to send it.

## Tests

```
cd doer
npm test   # Rust tests (echo cancellation, meeting detection) + the app's Node and Electron tests
```
