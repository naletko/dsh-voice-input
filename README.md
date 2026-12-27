# Voice Input for DeepSeek Harness

A feature-rich, high-performance voice recording and transcription plugin for **DeepSeek Harness (DSH)**. It places a clean microphone icon directly beside the model selector in your composer bar, allowing you to record, pause, listen back to your audio, and transcribe it into your message draft using any OpenAI-compatible API or multimodal model (such as `gemini-3.8-flash-high`).

**Compatibility:** version 1.5.1 supports DSH `0.2.x`, `0.3.x` and `0.4.x` (`engines.dsh: >=0.2.0-rc.1 <0.5.0-0`) and is qualified against DSH `0.4.0-rc.1`. The package exports the canonical `./icon` resource alongside `./icon.svg`.

---

## ✨ Features

- **Toolbar Integration**: Docked right beside the model selector in the composer toolbar.
- **One-Click Recording**: Click the microphone icon to begin recording audio immediately.
- **Real-time Recording Timer**: Live elapsed time counter (`MM:SS`) with a visual recording indicator.
- **Pause & Resume**: Pause recording anytime, and resume right from where you stopped.
- **Audio Playback & Review**: If transcription fails, the recording stays available with Play, Pause Playback, and Stop Playback controls.
- **Discard / Cancel**: Discard the recording at any stage with a single click.
- **Insert or Send**: The ringed stop button transcribes the recording and inserts the text into your conversation draft, ready for review before you send it. The blue arrow button transcribes, inserts, and sends the message immediately. The audio is converted to standard 16kHz mono WAV in the browser and forwarded to your configured provider.
- **Automatic stop on silence**: a recording ends by itself after 15 seconds without audible input and without any newly recognised text. The transcript is left in the draft, never sent automatically.
- **Draft Insertion**: Transcribed text is inserted at the current cursor position without discarding what you already typed.
- **Custom Provider & Model Settings**:
  - Easily configure your **Provider API Base URL**, **API Key**, and **Model ID** directly from the UI via the ⚙ (gear) icon.
  - Includes a Show/Hide toggle for the API key.
  - Preferences persist across sessions in local storage.

---

## 📦 What Is Included vs. What Is Not

### Included:
- **Client Web UI Module (`client.js`)**: Pure JavaScript component that mounts into the `conversation.input.activity` slot, managing recording, timers, playback, and settings modal.
- **Host Backend Service (`index.js`)**: Fast Node.js service that hosts `/api/voice-input/transcribe` and `/api/voice-input/config`, forwarding audio to your OpenAI-compatible endpoint.
- **Multi-Modal & Whisper Fallback**: Supports both OpenAI Chat Completions with `input_audio` (e.g. Gemini 3.8 / GPT-4o multimodal models) and traditional `/v1/audio/transcriptions` (Whisper endpoints).
- **Desktop Microphone Enabler Utility (`enable-desktop-mic.cjs`)**: Automates patching the DeepSeek Harness Desktop Electron app on Windows to grant media/microphone access.

### NOT Included:
- **No API Keys or Private URLs**: By default, no API keys or backend URLs are bundled. You must supply your own provider endpoint and credentials in the Settings modal.
- **No Heavy Native Dependencies**: Uses native browser Web Audio API (`AudioContext`, `MediaRecorder`) and Node.js standard built-ins (`fetch`, `Buffer`, `Blob`).

---

## 🎙 Transcription System Instruction

When transcribing speech through multimodal LLMs (e.g. `gemini-3.8-flash-high`), the backend applies this transcription directive:

> *"You are an expert transcriber and translator. Translate or transcribe the exact meaning of the audio into clean English. Remove any spoken filler words, stutters, repetitions, and hesitation marks (like 'um', 'uh', 'you know'). Do NOT add any summaries, conversational responses, or formatting. Output ONLY the raw, clean translated text."*

---

## 🛠 DeepSeek Harness Desktop App: Microphone Permission Fix

If you are using the **DSH Desktop** (Windows Electron desktop app), you might encounter:
```
Microphone access denied or unavailable: Permission denied
```

### Why This Happens:
DeepSeek Harness Desktop is an Electron application. In its main process (`out/main/index.js`), it enforces a strict permission check:
```javascript
function canGrantWindowPermission(permission, requestingUrl, isMainFrame) {
  return (permission === "clipboard-sanitized-write" || permission === "notifications") && ...
}
```
Because the `media` (microphone) permission was omitted from this whitelist, Electron automatically denies all microphone requests before Windows even sees them. Consequently, DeepSeek Desktop never prompts for microphone access and does not show up in Windows Privacy Settings.

### How to Fix It (Automated):

This repository provides an automated patch script: `enable-desktop-mic.cjs`.

1. Close **DSH Desktop**.
2. Run the patch script from your terminal:
   ```bash
   node enable-desktop-mic.cjs
   ```
   *The script automatically creates a backup (`app.asar.bak`) and patches `app.asar` to include `media` in the permission check.*
3. Ensure Windows Desktop microphone access is enabled:
   - Open Windows **Settings** (`Win + I`) → **Privacy & security** → **Microphone**.
   - Make sure **Microphone access** is **ON**.
   - Make sure **Let apps access your microphone** is **ON**.
   - Scroll to the bottom and ensure **Let desktop apps access your microphone** is **ON**.
4. Relaunch **DSH Desktop**.

---

## 🌐 Web Browser Access

You can also use DeepSeek Harness directly through any web browser (Google Chrome, Microsoft Edge, Brave, Firefox):

1. Find your local Harness port (displayed when starting DSH, typically `http://127.0.0.1:43129` or similar).
2. Open that URL in your browser.
3. Click the microphone icon — your browser will display the standard permission prompt:
   > *"127.0.0.1 wants to use your microphone: [Allow] [Block]"*
4. Click **Allow**.

---

## 🚀 Installation into DeepSeek Harness

1. Clone or copy this repository into your workspace or plugins directory:
   ```bash
   git clone https://github.com/likhonmain/voice-input.git
   ```

2. Install the bundle using the Harness Plugin Manager or CLI:
   - From DSH chat: ask the agent to install bundle `dsh-voice-input` from this folder path.
   - Or install via profile manifest.

3. Open Settings by clicking the **⚙ (gear)** icon next to the microphone icon in the composer bar:
   - **Provider API Base URL**: (e.g., `http://your-proxy-host:8000/v1`)
   - **API Key**: (e.g., `your-api-key`)
   - **Model ID**: (e.g., `gemini-3.8-flash-high`)
4. Click **Save** and start speaking!

---

## 📄 License

MIT License. Feel free to use, modify, and distribute.

---

## 🔧 Local changes in this checkout

This is a fork of [likhonmain/voice-input](https://github.com/likhonmain/voice-input)
(MIT). It carries the local modifications below on top of upstream; `git diff`
against the `upstream` remote shows exactly what changed.

1. **Provider settings moved out of the composer** (`client.js`). The gear button
   beside the microphone is gone; the same three fields now render on the
   plugin's own page in **Plugins**, registered through the `plugins.bundle.config`
   slot (key `dsh-voice-input`) and the `plugins.row.config` slot
   (key `dsh-voice-input#voice-input`). Nothing else about the recorder changed.
2. **Settings take effect without a reload** (`client.js`). The transcribe request
   reads the newest persisted provider settings instead of a copy captured when
   the recorder mounted, so saving the form is enough.
3. **Streaming speech providers are supported** (`index.js`). A base URL with a
   `ws://` or `wss://` scheme now takes a dedicated path instead of the three HTTP
   attempts: the canonical 16 kHz mono PCM16 payload of the recording is streamed
   as binary frames, followed by `{"type":"audio.done"}`, and the transcript is
   taken from the server's `transcript.done` event. This is what xAI's Grok STT
   needs, because it exposes only `wss://api.x.ai/v1/stt` and has no HTTP
   transcription endpoint (`POST /v1/audio/transcriptions` answers 404).

   Working configuration for xAI:

   - **Provider API Base URL:** `wss://api.x.ai/v1/stt`
   - **API Key:** an xAI key with speech-to-text permission
   - **Model ID:** unused by the streaming path; keep whatever the account names

   An empty transcript means the provider heard no speech; the message says so
   explicitly instead of reporting a transport failure. Frames are paced instead
   of sent as one burst, and the exchange ends after a quiet period so a late
   final result is kept. With `debugLog` configured, the host appends the audio
   format, its loudness, the frames sent and every provider event (with its
   `is_final`, `speech_final`, `start` and `duration`) to that file.

   **Transcript assembly (fixed in 1.2.0).** xAI sends three kinds of
   `transcript.partial`: interim (`is_final=false, speech_final=false`), a locked
   ~3-second chunk (`is_final=true, speech_final=false`), and the complete
   stitched utterance (`speech_final=true`). The previous longest-snapshot
   heuristic could let a longer later chunk replace the earlier opening words
   (several of the 17 Dec recordings lost their first phrase or sentence).
   `TranscriptAssembler` now treats the utterance final as authoritative, keeps
   the locked chunks of the still-open utterance in `start` order, and overlays
   only the latest interim. For live dictation
   `wss://api.x.ai/v1/stt?interim_results=true` is used, so the visible text
   grows while the user is still speaking.

4. **Live dictation mode** (on by default for WebSocket endpoints, switch in the
   plugin settings: **Live dictation while recording**). The browser keeps the
   original MediaRecorder recording as a backup, and at the same time captures
   16 kHz mono PCM16 through Web Audio (`AudioContext` + `ScriptProcessor`) and
   posts it in ~256 ms chunks to the local host. The host keeps the API key and
   one upstream xAI socket per session:

   - `POST /api/voice-input/live/start` opens the socket with
     `interim_results=true` and returns a session id;
   - `POST /api/voice-input/live/chunk?sid=…` forwards raw PCM16 binary;
   - `GET  /api/voice-input/live/state?sid=…` returns the transcript assembled
     so far plus a monotonic `revision`;
   - `POST /api/voice-input/live/finish?sid=…` sends `audio.done`, waits for the
     final events and returns the complete text;
   - `POST /api/voice-input/live/cancel?sid=…` closes and forgets the session.

   The recorder updates the real composer through DSH's `InputActions`
   (`captureInsertion` / `insertText`): the first interim is inserted at the
   caret, later interims replace only that inserted range, and the final
   replacement keeps any text the user typed before pressing the microphone.
   The stop control finishes and leaves the text in the draft, the arrow also
   submits it, and the X discards the recording and removes the provisional
   text. While live dictation is active the overlay capsule is deliberately not
   rendered and the composer card keeps its normal visible editor; the wave and
   pause/stop/send controls move into an inline expanded toolbar activity.
   Discard, finish and send use the same functions in both layouts.
   In live mode the bar fills that activity row from edge to edge
   (`display: flex; width: 100%`); the inline-flex container used to
   shrink-wrap to the canvas's intrinsic width. The recorder also marks the
   host's trailing button group, so the host's own send/stop buttons are
   hidden while the voice bar owns the row — only the bar's X, pause, stop and
   send remain visible and clickable, and the right-hand submit cannot fire
   mid-dictation.

   If the live socket fails, the provisional text is removed and the complete
   MediaRecorder backup is sent through the original `/transcribe` path. For an
   `x.ai` target, a failed WebSocket batch transcription also falls back to the
   HTTPS multipart endpoint (`https://api.x.ai/v1/stt`) with the same WAV, so a
   machine whose WebSocket handshake is refused can still transcribe on stop.
   Socket errors now carry their underlying message/code and close code instead
   of only “streaming socket error”.
5. **The recording UI is one capsule over the composer input** (`client.js`),
   modelled on the voice bar of ChatGPT: a full-width pill with an X on the
   left, a waveform in the middle and round controls on the right. The ticking
   `mm:ss` counter, the label with its pulsing dot and the wide Send/Resume
   buttons are gone. The microphone stays in the composer toolbar; everything
   else is registered in the `conversation.input.overlay` slot, which anchors to
   the composer card, carried there by a tiny store (`recorderView`) the
   recorder publishes into and the bar host (`VoiceStripHost`) subscribes to.

   While a recording exists the host adds `dsh-vr-recording` to the composer
   card, and the plugin's CSS makes that card drop its own background, border
   and shadow, so only the pill is visible and it reads as a replaced input.

   - *Recording* draws the live microphone level on a canvas driven by an
     `AnalyserNode` (routed through a muted gain node, so nothing is monitored
     audibly). Bars are 2 px wide with a 3 px gap, newest at the right edge, so
     silence shows the dotted baseline of the reference; brightness tracks
     amplitude. Controls: X discards, pause, the ringed stop transcribes and
     inserts into the draft (review it, then send yourself), the blue arrow
     transcribes, inserts and sends the message at once.
   - *Paused* shows the shape recorded so far, measured by decoding the partial
     recording (`measurePeaks`).
   - *Review* shows the whole recording with a playhead; the part already played
     is drawn in the accent colour and the rest muted.
   - *Sending* clears the capsule at once: the composer comes back immediately
     and the wait shows as a small spinner beside the microphone, replaced by a
     brief check when the transcript lands. Both live in the toolbar, never over
     the input.
   - The accent colour is `--dsw-alias-state-business-primary` (the DeepSeek
     blue); `--dsw-alias-brand-primary` is a neutral in this theme and painted
     the buttons white.
   - `prefers-reduced-motion` disables the shimmer sweep and control
     transitions.

   `docs/voice-bar.html` and `docs/voice-settings.html` render the bar states and
   the settings form with mock data, for a quick look without touching DSH; the
   plugin's own `WaveStrip` and form remain the authoritative code.

6. **Automatic playback ducking while recording** (on by default, switch in the
   plugin settings: **Quiet other apps while recording**). As soon as the
   microphone is live, system playback volume is lowered to 15% of its original
   value. Music, video, calls and browser audio therefore fall quiet without
   being paused or closed; DSH's own notification sounds use the same output and
   drop too. The original value returns when recording is stopped or discarded.
   Pausing a recording keeps it ducked. The client serializes its duck/restore
   requests through one promise chain, so a fast start→stop can never leave a
   late-starting duck behind. The fallback from failed live dictation to the
   backup recording deliberately keeps the duck active.

   The host owns one helper child process per recording and exposes
   `GET /duck/status` plus `POST /duck/start` and `/duck/stop` under
   `/api/voice-input`. The configuration field is `duckOthers`; the factor and
   the safety ceiling are in `duck.js` (`DUCK_FACTOR = 0.15`, `DUCK_MAX_MS = 15
   min`). The helpers receive `restore` on stdin at the normal stop. If the host
   dies, its end of the stdin pipe closes, the helper sees EOF and restores the
   original value anyway; the host's process-exit handler is a second safety
   net, and the 15-minute ceiling bounds an abandoned recording.

   - **Windows:** `windows/VoiceDuck.exe` (source in `VoiceDuck.cs`, rebuilt by
     `windows/build-duck.ps1` with the .NET Framework 4.x C# compiler) talks to
     the default playback endpoint through the Core Audio COM interfaces
     `IMMDeviceEnumerator` → `IMMDevice` → `IAudioEndpointVolume`, reads
     `GetMasterVolumeLevelScalar`, writes `SetMasterVolumeLevelScalar(original ×
     0.15)`, and restores the exact float. It uses the console subsystem on
     purpose because the host controls its lifetime through stdin/stdout.
   - **macOS:** `mac/voice-duck.sh` runs with the built-in `/bin/sh` and
     `osascript`. It reads `output volume` and `output muted` from `get volume
     settings`, writes the rounded 15% integer through `set volume output
     volume`, and restores it in an EXIT trap. Already muted or already at
     minimum/1% is left untouched. No compiler, Homebrew or extra permission is
     needed. `test/duck-check.mjs` verifies the helper protocol with a fake
     process; the real `VoiceDuck.exe`/Core Audio path was exercised on this
     Windows machine, including EOF restoration.

7. **Automatic stop after 15 seconds without sound or new recognition**
   (`client.js`, always on). The microphone stream feeds a silent level meter
   next to the waveform analyser, so the same rule covers live dictation, an
   HTTP provider, and a live socket that fell back to the backup recording.
   Each 4096-sample block counts as sound only when its RMS reaches 1% of full
   scale (`VOICE_ACTIVITY_RMS = 0.01`, about -40 dBFS); quieter background noise
   and digital silence do not hold the recording open. Newly recognised text
   also counts as activity, even when no new sound arrives: any changed
   non-empty interim or final fragment restarts the window. The deadline is the
   later of the last audible block and the last new transcript fragment.

   The timeout is wall-clock based (`SILENCE_STOP_MS = 15000`). After a pause,
   sleep or a throttled background tab, the first audio block or transcript
   response is checked against that clock before it is accepted. If 15 seconds
   have already passed, the stale recording is closed instead of letting a
   wake-up burst restart it or upload itself as fresh speech. Manually pausing
   suspends the countdown; resuming starts a fresh 15 seconds.

   When live dictation times out, the microphone tracks and meter are closed
   first. The already displayed transcript stays in the draft, the pending
   `audio.done` finalization may replace it with the provider's complete final
   text, and the playback volume is restored. The message is never submitted.
   If the final replacement is unavailable, the last displayed interim is kept;
   an automatic stop never sends the backup through batch transcription, so an
   abandoned recording cannot be recognised later. A recording that contained
   no sound and no recognised text at all simply returns to idle without a
   request or an error toast. For a normal record-then-transcribe provider, or
   a live fallback already running on the backup, an automatic stop finishes
   the normal batch path and inserts its transcript; a completely silent
   backup closes quietly without uploading.

Verification ships in `test/`, runs on plain Node and needs no network or
credential:

```
node test/settings-check.mjs   # slots, composer, bar structure, form styling, render
node test/actions-check.mjs    # stop inserts only; arrow sends; live interim/final replace in the draft
node test/silence-check.mjs    # 15 s inactivity: sound/text restart, pause, sleep/wake, live and batch stop
node test/stream-check.mjs     # batch streaming parsing and legacy cumulative events
node test/live-check.mjs       # replayed xAI live events, live relay routes, socket diagnostics, HTTPS fallback
node test/duck-check.mjs       # duck controls, helper protocol, start/stop ordering, host routes and the setting
node test/metadata-check.mjs   # the card's title, description and icon contract
```

## Plugin display metadata

The Plugins page shows a plugin's title and description from
`locale/<language>.json` (`meta.title`, `meta.description`) and its icon from the
`icon` field of `package.json`. Both are resolved **through the package's
`exports` map**, so `./package.json` and `./locale/*.json` have to stay exported:
without those subpaths the manager cannot read the manifest at all and the card
falls back to the bare module name with no description — even though the files
exist. Icons must be a relative path inside the package, one of SVG, PNG, JPEG or
WebP, and at most 256 KiB; `test/metadata-check.mjs` guards the whole contract.

Current metadata: title **Voice Input by Alex Naletko**, a one-line description of
what the plugin does, and `icon.svg` (a blue waveform). `locale/ru.json` carries
the Russian translation, which the UI uses when its language is Russian.
