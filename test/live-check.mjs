/**
 * Regression checks for live dictation:
 *   1. TranscriptAssembler replays the exact synthetic xAI live event stream
 *      (interim -> chunk final -> utterance final) and produces every sentence
 *      verbatim, including the opening words of later chunks.
 *   2. The host's /api/voice-input/live/* relay opens one upstream socket,
 *      forwards raw PCM16 bytes, reports interim text, and returns the final
 *      transcript after audio.done.
 *
 * No network and no real credential are used: FakeSocket stands in for xAI.
 *
 *   node test/live-check.mjs
 */

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), "dsh-voice-live-"));
process.env.APPDATA = sandbox;
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;

const failures = [];
function check(label, condition, detail) {
	if (condition) {
		console.log(`  ok   ${label}`);
		return;
	}
	failures.push(label);
	console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${String(detail).slice(0, 260)}`}`);
}

const EVENTS = JSON.parse(readFileSync(join(here, "fixtures", "xai-live-ru.json"), "utf8"));
const EXPECTED = "Сегодня мы проверим, как голосовой ввод собирает длинный текст из нескольких фрагментов. "
	+ "Первое предложение должно остаться в начале, даже если распознавание придёт несколькими частями. "
	+ "Затем будет ещё одна длинная мысль, и очень важно не потерять её середину и окончание. "
	+ "Последняя фраза нужна для проверки знаков препинания и пробелов.";

const { apply, TranscriptAssembler } = await import("../index.js");

console.log("TranscriptAssembler: captured xAI live sequence");
{
	const assembler = new TranscriptAssembler();
	const snapshots = [];
	for (const event of EVENTS) {
		assembler.push(event);
		snapshots.push({ event, text: assembler.text() });
	}
	check("the processed events are the real interim/chunk/utterance mix",
		EVENTS.some((e) => e.is_final === false) && EVENTS.some((e) => e.speech_final === true));
	const firstInterim = snapshots.find((x) => x.event.is_final === false && x.event.text === "Сегодня");
	check("an interim is visible before anything is final",
		firstInterim !== undefined && firstInterim.text === "Сегодня", firstInterim?.text);
	const firstChunkFinal = snapshots.find((x) => x.event.is_final === true && x.event.speech_final === false);
	check("a chunk final replaces the provisional interim rather than double-counting it",
		firstChunkFinal?.text === "Сегодня мы проверим, как", firstChunkFinal?.text);
	const afterLaterInterim = snapshots.find((x) => x.event.is_final === false && String(x.event.text).startsWith("голосовой ввод"));
	check("a later interim appends to the locked chunk and keeps the opening",
		afterLaterInterim?.text === "Сегодня мы проверим, как голосовой ввод собирает длинный текст из нескольких", afterLaterInterim?.text);
	const firstUtterance = snapshots.find((x) => x.event.speech_final === true);
	check("the first utterance final supersedes all of its slices",
		firstUtterance?.text === "Сегодня мы проверим, как голосовой ввод собирает длинный текст из нескольких фрагментов.", firstUtterance?.text);
	const withSecondUtterance = snapshots.filter((x) => x.event.speech_final === true)[1];
	check("multiple utterances in one recording are all kept in order",
		withSecondUtterance?.text === "Сегодня мы проверим, как голосовой ввод собирает длинный текст из нескольких фрагментов. Первое предложение должно остаться в начале, даже если распознавание придёт несколькими частями.", withSecondUtterance?.text);
	check("empty transcript.done does not erase the assembled transcript", assembler.finalText() === EXPECTED, assembler.finalText());
}

console.log("TranscriptAssembler: opening words survive a later snapshot");
{
	const assembler = new TranscriptAssembler();
	assembler.push({ type: "transcript.partial", text: "У меня есть этот вот проактивный", start: 0, duration: 2, is_final: true, speech_final: false });
	assembler.push({ type: "transcript.partial", text: "агент, да, уже мы подключили,", start: 2, duration: 2, is_final: true, speech_final: false });
	assembler.push({ type: "transcript.partial", text: "агент, да, уже мы подключили, всё работает.", start: 1.5, duration: 4, is_final: true, speech_final: false });
	check("a longer later slice does not replace the opening chunk",
		assembler.finalText() === "У меня есть этот вот проактивный агент, да, уже мы подключили, всё работает.", assembler.finalText());
	assembler.push({ type: "transcript.partial", text: "У меня есть этот вот проактивный агент, да, уже мы подключили, всё работает.", start: 0, duration: 6, is_final: true, speech_final: true });
	check("the utterance final is authoritative", assembler.finalText() === "У меня есть этот вот проактивный агент, да, уже мы подключили, всё работает.", assembler.finalText());
}

/** Scripted provider socket used by the live relay. */
let scripts = [];
class FakeSocket {
	static last = null;
	constructor(url, options) {
		FakeSocket.last = this;
		this.url = url;
		this.options = options;
		this.listeners = new Map();
		this.binary = [];
		this.control = [];
		this.closed = false;
		queueMicrotask(() => this.emit("open", {}));
	}
	addEventListener(type, listener) {
		if (!this.listeners.has(type)) this.listeners.set(type, []);
		this.listeners.get(type).push(listener);
	}
	emit(type, event) {
		for (const listener of this.listeners.get(type) ?? []) listener({ data: undefined, ...event });
	}
	send(data) {
		if (typeof data !== "string") { this.binary.push(Buffer.from(data)); return; }
		this.control.push(data);
		let message;
		try { message = JSON.parse(data); } catch { return; }
		if (message.type !== "audio.done") return;
		const events = scripts.shift() ?? [];
		for (const event of events) queueMicrotask(() => this.emit("message", { data: JSON.stringify(event) }));
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		queueMicrotask(() => this.emit("close", { code: 1000, reason: "" }));
	}
}
globalThis.WebSocket = FakeSocket;

let handler;
apply({ effect(callback) { callback(); }, webServer: { register(route) { handler = route.handler; } } }, {});

async function route(method, url, body) {
	let status = 0;
	let text = "";
	const res = { writeHead(code) { status = code; }, end(value) { text = value || ""; } };
	const req = {
		method,
		url,
		on(event, callback) {
			if (body !== undefined && body !== null && event === "data") callback(body);
			else if (event === "end") callback();
			return req;
		}
	};
	await handler(req, res);
	let payload = null;
	try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text }; }
	return { status, payload };
}

console.log("host live relay");
scripts = [];
const started = await route("POST", "/api/voice-input/live/start", JSON.stringify({
	sessionId: "live-check-session",
	url: "wss://api.x.ai/v1/stt",
	apiKey: "test-key",
	model: "test-model"
}));
check("start answers 200 with its session id", started.status === 200 && started.payload?.ok === true && started.payload.sessionId === "live-check-session", JSON.stringify(started));
const socket = FakeSocket.last;
await new Promise((resolve) => setTimeout(resolve, 5));
check("the upstream xAI URL asks for interim results", /^wss:\/\/api\.x\.ai\/v1\/stt\?.*interim_results=true/.test(socket?.url || ""), socket?.url);
check("authorization stays on the host side", socket?.options?.headers?.authorization === "Bearer test-key");

// Interim before any finalized result.
socket.emit("message", { data: JSON.stringify(EVENTS.find((e) => e.is_final === false && e.text === "Сегодня")) });
let state = await route("GET", "/api/voice-input/live/state?sid=live-check-session");
check("poll returns the growing interim text", state.status === 200 && state.payload?.text === "Сегодня", JSON.stringify(state.payload));

// Raw PCM16 goes upstream as binary, not base64 JSON.
const pcm = Buffer.alloc(3200, 7);
const chunk = await route("POST", "/api/voice-input/live/chunk?sid=live-check-session", pcm);
check("chunk answers 200", chunk.status === 200 && chunk.payload?.ok === true, JSON.stringify(chunk.payload));
check("the relay forwards the exact raw PCM16 bytes", socket.binary.length === 1 && socket.binary[0].equals(pcm), `${socket.binary.length} binary frame(s)`);

// Feed the complete captured stream to the upstream socket. The state poll
// should now expose the latest assembled text.
for (const event of EVENTS) socket.emit("message", { data: JSON.stringify(event) });
state = await route("GET", "/api/voice-input/live/state?sid=live-check-session");
check("poll returns the assembled final text from the live stream", state.status === 200 && state.payload?.text === EXPECTED, state.payload?.text);
check("no provider credentials are echoed by state", state.payload && !JSON.stringify(state.payload).includes("test-key"));

scripts.push([{ type: "transcript.done", text: "", words: [], duration: 32.59 }]);
const finishStarted = Date.now();
const finished = await route("POST", "/api/voice-input/live/finish?sid=live-check-session");
check("finish returns the full transcript", finished.status === 200 && finished.payload?.ok === true && finished.payload.text === EXPECTED, JSON.stringify(finished.payload).slice(0, 300));
check("finish sent audio.done upstream", socket.control.some((line) => line.includes('"audio.done"')));
check("finish waits for late final events before settling", Date.now() - finishStarted >= 300, String(Date.now() - finishStarted));
check("the session is removed after finish", (await route("GET", "/api/voice-input/live/state?sid=live-check-session")).status === 404);

scripts = [];
const second = await route("POST", "/api/voice-input/live/start", JSON.stringify({
	sessionId: "live-check-cancel",
	url: "wss://api.x.ai/v1/stt",
	apiKey: "test-key",
	model: "test-model"
}));
check("a second live session starts", second.status === 200 && second.payload?.sessionId === "live-check-cancel", JSON.stringify(second.payload));
const cancelled = await route("POST", "/api/voice-input/live/cancel?sid=live-check-cancel");
check("cancel closes and removes the session", cancelled.status === 200 && (await route("GET", "/api/voice-input/live/state?sid=live-check-cancel")).status === 404);

scripts = [];
const third = await route("POST", "/api/voice-input/live/start", JSON.stringify({
	sessionId: "live-check-error",
	url: "wss://api.x.ai/v1/stt",
	apiKey: "test-key",
	model: "test-model"
}));
check("an error-diagnostic session starts", third.status === 200, JSON.stringify(third.payload));
const errorSocket = FakeSocket.last;
await new Promise((resolve) => setTimeout(resolve, 5));
const cause = Object.assign(new Error("connect ETIMEDOUT 203.0.113.7:443"), { code: "ETIMEDOUT" });
errorSocket.emit("error", { message: "WebSocket error", error: cause });
errorSocket.closed = true;
errorSocket.emit("close", { code: 1006, reason: "" });
const failedState = await route("GET", "/api/voice-input/live/state?sid=live-check-error");
check("a failed socket returns its underlying error, not just 'streaming socket error'",
	failedState.status === 502 && /ETIMEDOUT/.test(failedState.payload?.error || "") && /1006/.test(failedState.payload?.error || ""), JSON.stringify(failedState.payload));
await route("POST", "/api/voice-input/live/cancel?sid=live-check-error");

console.log("HTTPS fallback when the xAI WebSocket fails");
{
	class FailingXaiSocket {
		constructor(url, options) {
			this.url = url;
			this.options = options;
			this.listeners = new Map();
			queueMicrotask(() => {
				this.emit("error", { message: "WebSocket error", error: Object.assign(new Error("connect ETIMEDOUT 203.0.113.7:443"), { code: "ETIMEDOUT" }) });
				this.emit("close", { code: 1006, reason: "" });
			});
		}
		addEventListener(type, listener) {
			if (!this.listeners.has(type)) this.listeners.set(type, []);
			this.listeners.get(type).push(listener);
		}
		emit(type, event) { for (const listener of this.listeners.get(type) ?? []) listener({ data: undefined, ...event }); }
		send() {}
		close() {}
	}
	globalThis.WebSocket = FailingXaiSocket;
	let restRequest = null;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, options) => {
		restRequest = { url: String(url), options };
		return { ok: true, status: 200, json: async () => ({ text: "Резервное распознавание.", duration: 7.86 }) };
	};
	const seconds = 1;
	const bytes = Math.round(16000 * seconds) * 2;
	const wav = Buffer.alloc(44 + bytes);
	wav.write("RIFF", 0, "ascii");
	wav.writeUInt32LE(36 + bytes, 4);
	wav.write("WAVE", 8, "ascii");
	wav.write("fmt ", 12, "ascii");
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(16000, 24);
	wav.writeUInt32LE(32000, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36, "ascii");
	wav.writeUInt32LE(bytes, 40);
	const fallback = await route("POST", "/api/voice-input/transcribe", JSON.stringify({
		audioBase64: wav.toString("base64"),
		format: "wav",
		url: "wss://api.x.ai/v1/stt",
		apiKey: "test-key",
		model: "test-model"
	}));
	check("a broken xAI WebSocket falls back to HTTPS transcription", fallback.status === 200 && fallback.payload?.ok === true && fallback.payload.text === "Резервное распознавание.", JSON.stringify(fallback.payload));
	check("the fallback posts multipart to https://api.x.ai/v1/stt", restRequest?.url === "https://api.x.ai/v1/stt" && restRequest.options.method === "POST", restRequest?.url);
	check("the fallback sends authorization and the WAV form fields", restRequest?.options?.headers?.Authorization === "Bearer test-key"
		&& restRequest?.options?.body instanceof FormData
		&& restRequest.options.body.get("model") === "grok-voice-transcribe-2.0"
		&& restRequest.options.body.get("file") instanceof Blob);
	globalThis.fetch = originalFetch;
}

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
