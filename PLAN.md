# Plan: making Doer better than Cluely and ParakeetAI

**Fixed constraint:** answers always come from the user's own logged-in ChatGPT or Claude chat, driven in a browser window (`chat-bridge.js`). No AI API keys.

**Rule:** measure first, change one thing at a time, and keep a change only if the numbers support it.

Starting point (2026-12-08): Doer about 6/10, Cluely about 7.5, ParakeetAI about 8. Doer is ahead on cost, privacy and switching providers automatically. It is behind on answer speed and reliability (the browser path), setup, and platforms (Windows only).

---

## Phase 0: Measure
1. **Answer timing for every Ask**, saved in the session file: Ask pressed → first words → finished, plus provider, whether a screenshot was attached, and message length. A median and slowest-case summary on the dashboard.
2. **Stage 1 transcription clips**: `tools/stt-eval.js record --raw` for normal voice, quiet mic, no headphones, and a real call.
3. **`tools/bridge-check.js`**: opens the real logged-in ChatGPT and Claude, checks that every page element Doer uses is still there, sends one test message and reports timings. Run before each release.

## Phase 1: A fast and robust browser answer path (`chat-bridge.js`)
1. Open the chat page in advance, at app start and session start, instead of on the first Ask.
2. Push answer text from the page as it changes (a page watcher), instead of polling every 300 ms.
3. "Finished" = the stop button disappears, checked over about 400 ms; the 2.5 s quiet rule stays only as a backup.
4. Paste long messages in one go instead of typing them, if measured faster.
5. Recognise logged out, captcha, message limit reached, rate limited and page errors, each with a clear message.
6. If the main provider fails or is at its limit, switch between ChatGPT and Claude, as transcription already switches providers.
7. Fetch the list of page elements Doer looks for from a signed JSON file in GitHub Releases (data only, never code), checked and cached, with the built-in list as fallback.
8. Fallback element lookup: the main editable box near the bottom, then the newest assistant message.
9. A second hidden window for meeting notes, so generating notes never blocks live questions.
10. Optional: a new chat for each session, with the mode instructions sent first.

Accepted risk: OpenAI's and Anthropic's consumer terms may restrict automated use of their websites. Switching providers (1.6) and rate limits on asking (3.1) reduce the impact.

## Phase 2: Setup and polish
1. A first-run walkthrough: log in inside Doer → Doer creates or picks the chat itself → transcription → mic and speaker test → shortcuts.
2. Show shortcut conflicts in Settings, with a fix.
3. A signed installer (for example Azure Trusted Signing).
4. Ready-made modes with our own prompts: Interview, Sales call, Lecture, General meeting.
5. A status light on the pill: chat ready / logged out / at limit, plus the transcription provider.

## Phase 3: Features that beat them
1. Optional auto-answer: when the other person finishes a question, ask it straight away. One at a time, with a minimum gap between asks.
2. Spoken-time ordering, and joining a speaker's lines based on the gap in their speech rather than when text arrived. This also fixes step 2 of `test/stt-e2e.js`.
3. Word hints per mode (support already exists in `deepgram.js` and `speechmatics.js`; only the mode settings field is missing).
4. Searchable past sessions and export to Markdown.

## Phase 4: Transcription accuracy
1. Stage 3 experiments on the Phase 0 clips: post filter, gain control, regional English, Speechmatics Enhanced, word hints.
2. Replace the speech-slice blips in `test/stt-e2e.js` and `test/vad.js` with real clicks and short noise bursts. Silero keeps scoring high for several frames after a burst, so a 64 ms speech slice and a 250 ms word overlap in frame counts.

## Phase 5: Only if users ask
- macOS: means rewriting the Rust audio module for macOS's own capture system.

## Open decisions
1. Transcription still needs Deepgram or Speechmatics keys. Should there be a local option with no keys as a last fallback? Add one only if Phase 0 shows it is good enough.
2. Auto-answer on or off by default? Suggested: off.
