// Host service for Voice Input plugin (dsh-voice-input)
import fs from 'node:fs';
import path from 'node:path';
import { DuckController, DUCK_FACTOR } from './duck.js';

export const inject = ['webServer'];

function getConfigFilePaths() {
  const paths = [];
  if (process.env.APPDATA) {
    paths.push(path.join(process.env.APPDATA, 'dsh-desktop', 'voice-input-config.json'));
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) {
    paths.push(path.join(home, '.dsh-voice-input-config.json'));
  }
  return paths;
}

function loadDiskConfig() {
  for (const p of getConfigFilePaths()) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      }
    } catch (e) {}
  }
  return null;
}

function saveDiskConfig(cfg) {
  for (const p of getConfigFilePaths()) {
    try {
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
      break;
    } catch (e) {}
  }
}

/** Read the RIFF payload together with its declared format. */
function wavePayload(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Streaming transcription needs a WAV recording');
  }
  let offset = 12;
  let format = { sampleRate: 0, channels: 0, bits: 0 };
  let data;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 24 <= buffer.length) {
      format = {
        channels: buffer.readUInt16LE(offset + 10),
        sampleRate: buffer.readUInt32LE(offset + 12),
        bits: buffer.readUInt16LE(offset + 22)
      };
    } else if (id === 'data') {
      data = buffer.subarray(offset + 8, Math.min(offset + 8 + size, buffer.length));
    }
    offset += 8 + size + (size % 2);
  }
  if (data === undefined) throw new Error('WAV recording has no data chunk');
  return { pcm: data, format };
}

/** Append one diagnostic line when a stream log path is configured. */
function makeNote(logPath) {
  if (typeof logPath !== 'string' || logPath.trim() === '') return () => {};
  return (line) => {
    try {
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
    } catch (e) {}
  };
}

/**
 * Assemble a transcript from xAI Grok STT's streaming events.
 *
 * `transcript.partial` is not one uniform "snapshot" type. xAI sends three
 * different things under that name, distinguished by `is_final` and
 * `speech_final` and positioned by `start`/`duration`:
 *
 *   - interim:            is_final=false, speech_final=false — may still change;
 *   - chunk final:        is_final=true,  speech_final=false — a locked ~3 s slice;
 *   - utterance final:    is_final=true,  speech_final=true  — the complete
 *                         stitched utterance from its start, superseding the
 *                         chunk finals and interims that covered it.
 *
 * The previous implementation treated every partial as a cumulative snapshot
 * and kept the longest one. A longer later chunk that started after the opening
 * words therefore replaced the opening, and temporary interims leaked into the
 * final text. This assembler keeps utterance finals as authoritative, collects
 * chunk finals for the still-open utterance, and overlays only the latest
 * interim. Events without timing metadata (older providers/tests) fall back to
 * the cumulative-text heuristic.
 */
export class TranscriptAssembler {
  constructor() {
    this.utterances = new Map();
    this.chunks = new Map();
    this.interim = null;
    this.legacyBest = '';
    this.structured = false;
    this.doneText = '';
  }

  /** Merge one provider event. Returns the visible transcript after it. */
  push(event) {
    if (!event || typeof event !== 'object') return this.text();
    if (event.type === 'transcript.done' || event.type === 'transcript.completed') {
      if (typeof event.text === 'string' && event.text.trim() !== '') this.doneText = event.text.trim();
      return this.text();
    }
    if (event.type !== 'transcript.partial') return this.text();
    const part = typeof event.text === 'string' ? event.text.trim() : '';
    if (part === '') return this.text();

    const start = Number(event.start);
    const duration = Number(event.duration);
    if (Number.isFinite(start) && Number.isFinite(duration) && duration >= 0) {
      this.structured = true;
      const end = start + duration;
      if (event.speech_final === true) {
        // Utterance final: replace any previous snapshot of the same utterance
        // and clear the slices/interim that led up to it.
        const near = [...this.utterances.values()].find((entry) => Math.abs(entry.start - start) < 0.05);
        if (near) near.text = part;
        else this.utterances.set(`${start.toFixed(2)}:${this.utterances.size}`, { start, end, text: part });
        for (const [key, chunk] of this.chunks) {
          if (chunk.start >= start - 0.05 && chunk.start <= end + 0.05) this.chunks.delete(key);
        }
        if (this.interim && this.interim.start >= start - 0.05 && this.interim.start <= end + 0.05) this.interim = null;
      } else if (event.is_final === true) {
        // Chunk final: locked text for this time slice. Supersede any final
        // slice that starts at or after this one, and the provisional interim
        // that covered it.
        for (const [key, chunk] of this.chunks) {
          if (chunk.start >= start - 0.02) this.chunks.delete(key);
        }
        this.chunks.set(`${start.toFixed(2)}:${this.chunks.size}`, { start, end, text: part });
        this.interim = null;
      } else {
        // Interim: replace the previous provisional slice. It starts where the
        // active chunk begins and grows in place.
        this.interim = { start, end, text: part };
      }
      return this.text();
    }

    // Legacy cumulative snapshots. Keep the newer text when it extends the old
    // one; append only a genuinely new suffix; never replace a prefix with a
    // shorter snapshot that merely happens to be longer than some middle piece.
    const current = this.legacyBest;
    if (current === '') this.legacyBest = part;
    else if (part.includes(current)) this.legacyBest = part;
    else if (!current.includes(part) && !current.endsWith(part)) {
      let overlap = 0;
      for (let length = Math.min(current.length, part.length); length > 0; length--) {
        if (current.endsWith(part.slice(0, length))) { overlap = length; break; }
      }
      if (overlap > 0) this.legacyBest = current + part.slice(overlap);
      else if (!current.includes(part)) this.legacyBest = `${current} ${part}`;
    }
    return this.text();
  }

  /** The text to show while the utterance is still being dictated. */
  text() {
    if (this.doneText !== '') return this.doneText;
    if (!this.structured) return this.legacyBest;
    const entries = [];
    for (const entry of this.utterances.values()) entries.push({ start: entry.start, rank: 0, text: entry.text });
    for (const entry of this.chunks.values()) entries.push({ start: entry.start, rank: 1, text: entry.text });
    if (this.interim && this.interim.text) entries.push({ start: this.interim.start, rank: 2, text: this.interim.text });
    entries.sort((a, b) => a.start - b.start || a.rank - b.rank);
    return entries.map((entry) => entry.text.trim()).filter(Boolean).join(' ');
  }

  /** The best complete transcript at end of stream. */
  finalText() {
    return this.text();
  }
}

/** Ask xAI to emit interim results for the live-dictation socket. */
function liveEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (/(^|\.)x\.ai$/i.test(url.hostname)) url.searchParams.set('interim_results', 'true');
    return url.toString();
  } catch (e) {
    return endpoint;
  }
}

/** One line per provider event, with the fields needed to diagnose it. */
function describeEvent(message) {
  if (!message || typeof message !== 'object') return '<- (not an object)';
  const bits = [message.type || 'unknown'];
  if ('is_final' in message) bits.push(`is_final=${message.is_final}`);
  if ('speech_final' in message) bits.push(`speech_final=${message.speech_final}`);
  if (typeof message.start === 'number') bits.push(`start=${message.start}`);
  if (typeof message.duration === 'number') bits.push(`duration=${message.duration}`);
  if (typeof message.text === 'string') bits.push(`text=${JSON.stringify(message.text.slice(0, 1200))}`);
  if (message.message) bits.push(`message=${JSON.stringify(String(message.message).slice(0, 300))}`);
  return '<- ' + bits.join(' ');
}

/** Collect every useful field of a WebSocket error event (plain or DOM style). */
function describeSocketError(event) {
  const parts = [];
  const add = (value) => {
    if (!value) return;
    if (typeof value === 'string') {
      if (!parts.includes(value)) parts.push(value);
      return;
    }
    if (value.message && !parts.includes(value.message)) parts.push(value.message);
    if (value.code && !parts.includes(String(value.code))) parts.push(String(value.code));
    if (value.errno && !parts.includes(String(value.errno))) parts.push(String(value.errno));
    if (value.syscall && !parts.includes(String(value.syscall))) parts.push(String(value.syscall));
    if (value.name && value.name !== 'Error' && value.name !== 'ErrorEvent' && !parts.includes(value.name)) parts.push(value.name);
    if (value.cause) add(value.cause);
    if (value.error) add(value.error);
  };
  add(event);
  return parts.join(' / ') || 'streaming socket error';
}

function socketFailure(detail, code, reason) {
  const base = detail || 'streaming socket error';
  let message = base.toLowerCase().startsWith('streaming socket error') ? base : 'streaming socket error: ' + base;
  if (typeof code === 'number' && code !== 1000) {
    message += ` (close code ${code}${reason ? ': ' + reason : ''})`;
  }
  return message;
}

/**
 * Open a provider socket and keep a TranscriptAssembler updated from it.
 * Shared by batch transcription and the live-dictation proxy routes.
 */
function openTranscriptStream(endpoint, apiKey, { note = () => {}, timeoutMs = 0, graceMs = 400 } = {}) {
  if (typeof WebSocket !== 'function') {
    throw new Error('This runtime has no WebSocket support for streaming transcription');
  }
  let socket;
  try {
    socket = new WebSocket(endpoint, { headers: { authorization: `Bearer ${apiKey}` } });
  } catch (error) {
    throw new Error('Could not open streaming socket: ' + (error.message || String(error)));
  }
  const assembler = new TranscriptAssembler();
  let state = 'connecting';
  let failure = null;
  let settled = false;
  let doneEvent = false;
  let audioDone = false;
  let audioDoneSent = false;
  let timeout = null;
  let grace = null;
  let errorReport = null;
  let lastSocketError = '';
  let resolveDone;
  let rejectDone;
  const completion = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Live sessions may be cancelled while nobody is awaiting their completion.
  completion.catch(() => {});
  const clearTimers = () => {
    if (timeout !== null) { clearTimeout(timeout); timeout = null; }
    if (grace !== null) { clearTimeout(grace); grace = null; }
    if (errorReport !== null) { clearTimeout(errorReport); errorReport = null; }
  };
  const fail = (error) => {
    if (settled) return;
    settled = true;
    failure = error instanceof Error ? error : new Error(String(error));
    state = 'error';
    clearTimers();
    note(`failed: ${failure.message}`);
    try { socket.close(); } catch (e) {}
    rejectDone(failure);
  };
  const settle = (text) => {
    if (settled) return;
    settled = true;
    state = 'done';
    clearTimers();
    note(`done: ${JSON.stringify(String(text).slice(0, 5000))}`);
    try { socket.close(); } catch (e) {}
    resolveDone(text);
  };
  const afterDone = (delay = graceMs) => {
    if (settled) return;
    if (grace !== null) clearTimeout(grace);
    grace = setTimeout(() => {
      if (settled) return;
      const text = assembler.finalText();
      if (text !== '' || doneEvent) settle(text);
    }, delay);
  };
  const openListeners = [];
  const sendAudioDone = () => {
    if (settled || audioDoneSent || state !== 'open') return;
    audioDoneSent = true;
    try {
      socket.send(JSON.stringify({ type: 'audio.done' }));
      note('sent audio.done');
      afterDone(2500);
    } catch (error) { fail(error); }
  };

  if (timeoutMs > 0) timeout = setTimeout(() => fail(new Error(`Streaming transcription timed out after ${timeoutMs} ms`)), timeoutMs);

  socket.addEventListener('open', () => {
    if (settled) return;
    state = 'open';
    note(`socket open -> ${endpoint}`);
    for (const listener of openListeners) { try { listener(); } catch (e) { fail(e); } }
    if (audioDone) sendAudioDone();
  });
  socket.addEventListener('message', (event) => {
    if (settled) return;
    if (typeof event.data !== 'string') {
      note(`<- binary ${event.data?.byteLength ?? event.data?.size ?? 0} bytes`);
      return;
    }
    let message;
    try { message = JSON.parse(event.data); } catch (e) { note(`<- unparsable ${event.data.slice(0, 200)}`); return; }
    note(describeEvent(message));
    if (message.type === 'transcript.partial') {
      assembler.push(message);
    } else if (message.type === 'transcript.done' || message.type === 'transcript.completed') {
      assembler.push(message);
      doneEvent = true;
      // A late utterance-final may still follow the completion event.
      afterDone(graceMs);
    } else if (message.type === 'error') {
      fail(new Error(message.message || JSON.stringify(message)));
    }
  });
  socket.addEventListener('error', (event) => {
    lastSocketError = describeSocketError(event);
    note(`socket error: ${lastSocketError}`);
    // Give the close event a moment to arrive: it carries the numeric code and
    // reason which make TLS/proxy/handshake failures distinguishable.
    if (errorReport === null) {
      errorReport = setTimeout(() => { fail(new Error(socketFailure(lastSocketError))); }, 60);
      if (typeof errorReport.unref === 'function') errorReport.unref();
    }
  });
  socket.addEventListener('close', (event) => {
    if (settled) return;
    const text = assembler.finalText();
    if (text !== '') settle(text);
    else fail(new Error(socketFailure(lastSocketError || 'streaming socket closed before a transcript', event.code, event.reason)));
  });

  return {
    assembler,
    completion,
    get state() { return state; },
    get error() { return failure; },
    get text() { return assembler.text(); },
    onOpen(listener) {
      if (settled) return;
      if (state === 'open') { try { listener(); } catch (e) { fail(e); } }
      else openListeners.push(listener);
    },
    send(data) {
      if (settled || state !== 'open') return false;
      try { socket.send(data); return true; } catch (error) { fail(error); return false; }
    },
    requestAudioDone() {
      if (settled || audioDone) return;
      audioDone = true;
      sendAudioDone();
    },
    cancel() {
      if (settled) return;
      settled = true;
      state = 'cancelled';
      clearTimers();
      try { socket.close(); } catch (e) {}
      rejectDone(new Error('Streaming transcription cancelled'));
    }
  };
}

/**
 * Stream one finished recording to a provider socket and resolve with its
 * final text. Frames are paced rather than fired in one burst, and the
 * transcript is assembled by TranscriptAssembler from final utterance chunks.
 */
function transcribeOverSocket(endpoint, apiKey, wavBuffer, timeoutMs, note = () => {}) {
  if (typeof WebSocket !== 'function') {
    return Promise.reject(new Error('This runtime has no WebSocket support for streaming transcription'));
  }
  let parsed;
  try {
    parsed = wavePayload(wavBuffer);
  } catch (error) {
    return Promise.reject(error);
  }
  const { pcm, format } = parsed;

  let peak = 0;
  let energy = 0;
  const sampleCount = Math.max(1, Math.floor(pcm.length / 2));
  for (let index = 0; index + 1 < pcm.length; index += 2) {
    const sample = pcm.readInt16LE(index) / 32768;
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
    energy += sample * sample;
  }
  const bytesPerSecond = format.sampleRate * format.channels * (format.bits / 8);
  note(`audio ${pcm.length} bytes | ${format.sampleRate} Hz ${format.channels} ch ${format.bits} bit`
    + ` | ${bytesPerSecond > 0 ? (pcm.length / bytesPerSecond).toFixed(2) : '?'} s`
    + ` | rms ${Math.sqrt(energy / sampleCount).toFixed(4)} peak ${peak.toFixed(3)}`);

  let stream;
  try {
    stream = openTranscriptStream(endpoint, apiKey, { note, timeoutMs });
  } catch (error) {
    note(`failed: ${error.message}`);
    return Promise.reject(error);
  }
  stream.onOpen(async () => {
    const frameBytes = 3200; // 100 ms of 16 kHz mono PCM16
    let frames = 0;
    for (let offset = 0; offset < pcm.length; offset += frameBytes) {
      if (stream.state !== 'open') return;
      if (!stream.send(pcm.subarray(offset, offset + frameBytes))) return;
      frames += 1;
      await new Promise((pause) => setTimeout(pause, 8));
    }
    if (stream.state !== 'open') return;
    note(`sent ${frames} frames`);
    stream.requestAudioDone();
  });
  return stream.completion;
}

function isXaiEndpoint(endpoint) {
  try { return /(^|\.)x\.ai$/i.test(new URL(endpoint).hostname); } catch (e) { return false; }
}

/**
 * xAI also offers the same speech-to-text model over plain HTTPS multipart.
 * If the WebSocket handshake is refused on a machine (the Mac failure was an
 * otherwise undetailed "streaming socket error"), a finished WAV can still be
 * transcribed through the REST endpoint. Live partial text needs the socket,
 * so the client's backup-recording fallback lands here after it gives up on WS.
 */
async function transcribeXaiRest(endpoint, apiKey, model, audioBuffer) {
  const url = new URL(endpoint);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.search = '';
  url.hash = '';
  const restModel = /^grok-/.test(String(model || '')) ? model : 'grok-voice-transcribe-2.0';
  const form = new FormData();
  form.append('model', restModel);
  form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'recording.wav');
  const response = await fetch(url.toString(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.text()).slice(0, 500); } catch (e) {}
    throw new Error(`xAI REST fallback failed (HTTP ${response.status})${detail ? ': ' + detail : ''}`);
  }
  const data = await response.json();
  const text = data && typeof data.text === 'string' ? data.text.trim() : '';
  if (!text) throw new Error('xAI REST fallback returned an empty transcript');
  return text;
}

export function apply(ctx, config) {
  const diskConfig = loadDiskConfig() || {};
  const currentConfig = {
    url: (diskConfig.url || config?.url || '').replace(/\/+$/, ''),
    apiKey: diskConfig.apiKey || config?.apiKey || '',
    model: diskConfig.model || config?.model || 'gemini-3.8-flash-high',
    // Live dictation is the default for xAI: interim text is shown in the
    // composer while the recording is still being written. The settings page
    // can turn it off to keep the original transcribe-on-stop behaviour.
    liveStreaming: diskConfig.liveStreaming !== false,
    // Lower the default playback volume while the microphone is recording.
    duckOthers: diskConfig.duckOthers !== false
  };
  const duckNote = makeNote(config?.debugLog || diskConfig.debugLog);
  const duck = config?.duckController || new DuckController({ logger: (line) => duckNote('[duck] ' + line) });

  const parseJsonBody = (req) => new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 50 * 1024 * 1024) {
        reject(new Error('Audio payload exceeds 50MB limit'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('Invalid JSON payload: ' + err.message));
      }
    });
    req.on('error', reject);
  });

  const readBinaryBody = (req, limit = 4 * 1024 * 1024) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        reject(new Error('Audio chunk exceeds limit'));
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

  const sendJson = (res, statusCode, data) => {
    const json = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end(json);
  };

  // Live dictation: the browser captures 16 kHz PCM16 and posts it here while
  // the user is still speaking. Each session owns one upstream xAI socket; the
  // API key stays on the host. The same TranscriptAssembler that builds batch
  // transcripts also produces the interim text returned by /live/state.
  const liveSessions = new Map();
  let liveSequence = 0;

  const clearLiveSession = (session) => {
    if (!session) return;
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
    liveSessions.delete(session.id);
  };
  const cancelLiveSession = (session) => {
    if (!session) return;
    clearLiveSession(session);
    try { session.stream.cancel(); } catch (e) {}
  };
  const touchLiveSession = (session) => {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => cancelLiveSession(session), 180000);
    if (session.idleTimer && typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
  };
  const liveState = (session) => {
    const text = session.stream.text;
    if (text !== session.lastText) {
      session.lastText = text;
      session.revision += 1;
    }
    return {
      text,
      state: session.stream.state,
      error: session.stream.error ? session.stream.error.message : null,
      revision: session.revision
    };
  };
  const finishLiveSession = (session) => {
    if (session.finishPromise) return session.finishPromise;
    session.finishPromise = (async () => {
      let timer = null;
      try {
        session.stream.requestAudioDone();
        return await Promise.race([
          session.stream.completion,
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Timed out waiting for the final live transcript')), 15000);
            if (timer && typeof timer.unref === 'function') timer.unref();
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        clearLiveSession(session);
      }
    })();
    return session.finishPromise;
  };

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: '/api/voice-input',
      handler: async (req, res) => {
        try {
          const urlObj = new URL(req.url, 'http://127.0.0.1');
          const pathname = urlObj.pathname;

          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Headers': 'Content-Type, Authorization',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
            });
            res.end();
            return;
          }

          // Configuration endpoints
          if (pathname === '/api/voice-input/config' || pathname === '/api/voice-recorder/config') {
            if (req.method === 'GET') {
              sendJson(res, 200, { ok: true, config: currentConfig });
              return;
            }
            if (req.method === 'POST') {
              const body = await parseJsonBody(req);
              if (body.url !== undefined) currentConfig.url = String(body.url).trim().replace(/\/+$/, '');
              if (body.apiKey !== undefined) currentConfig.apiKey = String(body.apiKey).trim();
              if (body.model !== undefined) currentConfig.model = String(body.model).trim();
              if (body.liveStreaming !== undefined) currentConfig.liveStreaming = Boolean(body.liveStreaming);
              if (body.duckOthers !== undefined) currentConfig.duckOthers = Boolean(body.duckOthers);
              saveDiskConfig(currentConfig);
              sendJson(res, 200, { ok: true, config: currentConfig });
              return;
            }
          }

          // Playback ducking. The browser calls these around every recording,
          // live or batch. The host owns the helper process and its restore.
          if (pathname === '/api/voice-input/duck/status' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, enabled: currentConfig.duckOthers !== false, ...duck.status() });
            return;
          }
          if (pathname === '/api/voice-input/duck/start' && req.method === 'POST') {
            if (currentConfig.duckOthers === false) {
              sendJson(res, 200, { ok: true, active: false, skipped: true, reason: 'disabled' });
              return;
            }
            const result = await duck.start(DUCK_FACTOR);
            sendJson(res, result.ok ? 200 : 502, result);
            return;
          }
          if (pathname === '/api/voice-input/duck/stop' && req.method === 'POST') {
            const result = await duck.stop();
            sendJson(res, result.ok ? 200 : 502, result);
            return;
          }

          // Live dictation relay. The browser posts PCM16 frames in small
          // chunks and reads back the text assembled so far.
          if (pathname.startsWith('/api/voice-input/live/')) {
            const action = pathname.slice('/api/voice-input/live/'.length);

            if (action === 'start' && req.method === 'POST') {
              const body = await parseJsonBody(req);
              const targetUrl = (body.url || currentConfig.url || '').replace(/\/+$/, '');
              const apiKey = body.apiKey || currentConfig.apiKey || '';
              const model = body.model || currentConfig.model || 'gemini-3.8-flash-high';
              if (!targetUrl) {
                sendJson(res, 400, { ok: false, error: 'Provider API URL is not set' });
                return;
              }
              if (!apiKey) {
                sendJson(res, 400, { ok: false, error: 'API Key is not set' });
                return;
              }
              if (!/^wss?:\/\//i.test(targetUrl)) {
                sendJson(res, 400, { ok: false, error: 'Live dictation needs a WebSocket provider URL such as wss://api.x.ai/v1/stt' });
                return;
              }
              const requested = typeof body.sessionId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(body.sessionId)
                ? body.sessionId
                : `live-${Date.now()}-${++liveSequence}`;
              const existing = liveSessions.get(requested);
              if (existing) cancelLiveSession(existing);
              const note = makeNote(config?.debugLog || diskConfig.debugLog);
              note(`--- live transcribe -> ${targetUrl} (model ${model})`);
              let stream;
              try {
                stream = openTranscriptStream(liveEndpoint(targetUrl), apiKey, { note, timeoutMs: 0, graceMs: 600 });
              } catch (error) {
                note(`failed: ${error.message}`);
                sendJson(res, 502, { ok: false, error: 'Live streaming failed: ' + error.message });
                return;
              }
              const session = { id: requested, stream, pending: [], idleTimer: null, finishPromise: null, lastText: '', revision: 0 };
              stream.onOpen(() => {
                touchLiveSession(session);
                while (session.pending.length > 0) {
                  const chunk = session.pending.shift();
                  if (!stream.send(chunk)) {
                    session.pending.unshift(chunk);
                    break;
                  }
                }
              });
              liveSessions.set(requested, session);
              touchLiveSession(session);
              sendJson(res, 200, { ok: true, sessionId: requested, ...liveState(session) });
              return;
            }

            const sessionId = urlObj.searchParams.get('sid') || '';
            const session = liveSessions.get(sessionId);
            if (!session) {
              sendJson(res, 404, { ok: false, error: 'Live transcription session not found' });
              return;
            }
            touchLiveSession(session);

            if (action === 'chunk' && req.method === 'POST') {
              const chunk = await readBinaryBody(req);
              if (chunk.length > 0) {
                if (session.stream.state === 'connecting') session.pending.push(chunk);
                else if (session.stream.state === 'open') session.stream.send(chunk);
              }
              const state = liveState(session);
              if (state.state === 'error') {
                sendJson(res, 502, { ok: false, ...state, error: state.error || 'Live streaming failed' });
                return;
              }
              sendJson(res, 200, { ok: true, ...state });
              return;
            }

            if (action === 'state' && req.method === 'GET') {
              const state = liveState(session);
              if (state.state === 'error') {
                sendJson(res, 502, { ok: false, ...state, error: state.error || 'Live streaming failed' });
                return;
              }
              sendJson(res, 200, { ok: true, ...state });
              return;
            }

            if (action === 'finish' && req.method === 'POST') {
              try {
                const text = await finishLiveSession(session);
                if (text && text.trim()) sendJson(res, 200, { ok: true, text });
                else sendJson(res, 502, { ok: false, error: 'No speech was recognised in the recording (the provider returned an empty transcript)', text: '' });
              } catch (error) {
                sendJson(res, 502, { ok: false, error: 'Live streaming failed: ' + (error.message || String(error)), text: session.stream.text || '' });
              }
              return;
            }

            if (action === 'cancel' && req.method === 'POST') {
              cancelLiveSession(session);
              sendJson(res, 200, { ok: true });
              return;
            }

            sendJson(res, 404, { ok: false, error: 'Route not found' });
            return;
          }

          // Audio Transcription endpoint
          if ((pathname === '/api/voice-input/transcribe' || pathname === '/api/voice-recorder/transcribe') && req.method === 'POST') {
            const body = await parseJsonBody(req);
            const { audioBase64, format = 'wav' } = body;

            if (!audioBase64) {
              sendJson(res, 400, { ok: false, error: 'audioBase64 is required' });
              return;
            }

            const targetUrl = (body.url || currentConfig.url || '').replace(/\/+$/, '');
            const apiKey = body.apiKey || currentConfig.apiKey || '';
            const model = body.model || currentConfig.model || 'gemini-3.8-flash-high';

            if (!targetUrl) {
              sendJson(res, 400, {
                ok: false,
                error: 'Provider API URL is not set. Please click the ⚙ (gear) icon to configure your Custom Provider URL.'
              });
              return;
            }

            if (!apiKey) {
              sendJson(res, 400, {
                ok: false,
                error: 'API Key is not set. Please click the ⚙ (gear) icon to enter your API Key.'
              });
              return;
            }

            const audioBuffer = Buffer.from(audioBase64, 'base64');

            // Streaming-only providers (xAI Grok STT) have no HTTP transcription
            // endpoint: base URL carries a ws:// or wss:// scheme.
            if (/^wss?:\/\//i.test(targetUrl)) {
              const note = makeNote(config?.debugLog || diskConfig.debugLog);
              note(`--- transcribe ${audioBuffer.length} bytes -> ${targetUrl} (model ${model})`);
              try {
                const text = await transcribeOverSocket(targetUrl, apiKey, audioBuffer, 60000, note);
                if (text) {
                  sendJson(res, 200, { ok: true, text });
                } else {
                  sendJson(res, 502, { ok: false, error: 'No speech was recognised in the recording (the provider returned an empty transcript)' });
                }
              } catch (streamError) {
                const message = streamError.message || String(streamError);
                if (isXaiEndpoint(targetUrl)) {
                  note(`streaming failed: ${message}; trying xAI HTTPS transcription`);
                  try {
                    const text = await transcribeXaiRest(targetUrl, apiKey, model, audioBuffer);
                    note(`REST fallback done: ${JSON.stringify(text.slice(0, 500))}`);
                    sendJson(res, 200, { ok: true, text, fallback: 'rest' });
                    return;
                  } catch (restError) {
                    note(`REST fallback failed: ${restError.message || String(restError)}`);
                    sendJson(res, 502, { ok: false, error: 'Streaming transcription failed: ' + message + '; ' + (restError.message || String(restError)) });
                    return;
                  }
                }
                sendJson(res, 502, { ok: false, error: 'Streaming transcription failed: ' + message });
              }
              return;
            }

            let transcribedText = '';
            const errors = [];
            const systemPrompt = "You are an expert transcriber and translator. Translate or transcribe the exact meaning of the audio into clean English. Remove any spoken filler words, stutters, repetitions, and hesitation marks (like 'um', 'uh', 'you know'). Do NOT add any summaries, conversational responses, or formatting. Output ONLY the raw, clean translated text.";

            // Attempt 1: Chat Completions with input_audio (for Gemini and OpenAI multimodal LLMs)
            try {
              const chatPayload = {
                model: model,
                messages: [
                  {
                    role: 'system',
                    content: systemPrompt
                  },
                  {
                    role: 'user',
                    content: [
                      {
                        type: 'text',
                        text: systemPrompt
                      },
                      {
                        type: 'input_audio',
                        input_audio: {
                          data: audioBase64,
                          format: format === 'webm' ? 'wav' : (format || 'wav')
                        }
                      }
                    ]
                  }
                ],
                temperature: 0.1
              };

              const response = await fetch(`${targetUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${apiKey}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify(chatPayload),
                signal: AbortSignal.timeout(60000)
              });

              if (response.ok) {
                const data = await response.json();
                const content = data.choices?.[0]?.message?.content;
                if (content && typeof content === 'string' && content.trim()) {
                  transcribedText = content.trim();
                }
              } else {
                const errText = await response.text();
                errors.push(`chat/completions input_audio (HTTP ${response.status}): ${errText.slice(0, 300)}`);
              }
            } catch (err) {
              errors.push(`chat/completions input_audio error: ${err.message}`);
            }

            // Attempt 2: Standard OpenAI Audio Transcriptions API (Whisper endpoints)
            if (!transcribedText) {
              try {
                const formData = new FormData();
                const mimeType = format === 'webm' ? 'audio/webm' : 'audio/wav';
                const audioBlob = new Blob([audioBuffer], { type: mimeType });
                formData.append('file', audioBlob, `audio.${format || 'wav'}`);
                formData.append('model', model);

                const response = await fetch(`${targetUrl}/audio/transcriptions`, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${apiKey}`
                  },
                  body: formData,
                  signal: AbortSignal.timeout(60000)
                });

                if (response.ok) {
                  const data = await response.json();
                  if (data && typeof data.text === 'string' && data.text.trim()) {
                    transcribedText = data.text.trim();
                  }
                } else {
                  const errText = await response.text();
                  errors.push(`audio/transcriptions (HTTP ${response.status}): ${errText.slice(0, 300)}`);
                }
              } catch (err) {
                errors.push(`audio/transcriptions request error: ${err.message}`);
              }
            }

            // Attempt 3: Chat Completions with data URI in image_url (fallback format for some proxy servers)
            if (!transcribedText) {
              try {
                const mimeType = format === 'webm' ? 'audio/webm' : 'audio/wav';
                const chatPayload = {
                  model: model,
                  messages: [
                    {
                      role: 'system',
                      content: systemPrompt
                    },
                    {
                      role: 'user',
                      content: [
                        {
                          type: 'text',
                          text: systemPrompt
                        },
                        {
                          type: 'image_url',
                          image_url: {
                            url: `data:${mimeType};base64,${audioBase64}`
                          }
                        }
                      ]
                    }
                  ],
                  temperature: 0.1
                };

                const response = await fetch(`${targetUrl}/chat/completions`, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify(chatPayload),
                  signal: AbortSignal.timeout(60000)
                });

                if (response.ok) {
                  const data = await response.json();
                  const content = data.choices?.[0]?.message?.content;
                  if (content && typeof content === 'string' && content.trim()) {
                    transcribedText = content.trim();
                  }
                } else {
                  const errText = await response.text();
                  errors.push(`chat/completions data_uri (HTTP ${response.status}): ${errText.slice(0, 300)}`);
                }
              } catch (err) {
                errors.push(`chat/completions data_uri error: ${err.message}`);
              }
            }

            if (transcribedText) {
              sendJson(res, 200, { ok: true, text: transcribedText });
            } else {
              sendJson(res, 502, {
                ok: false,
                error: errors.join('; ') || 'Transcription failed across all attempts'
              });
            }
            return;
          }

          sendJson(res, 404, { ok: false, error: 'Route not found' });
        } catch (fatalError) {
          sendJson(res, 500, { ok: false, error: fatalError.message || String(fatalError) });
        }
      }
    });
    return () => {
      try {
        const stopping = duck.stop();
        if (stopping && typeof stopping.catch === 'function') stopping.catch(() => {});
      } catch (e) {}
      if (typeof dispose === 'function') dispose();
    };
  });
}
