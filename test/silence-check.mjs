/**
 * Behaviour check for the automatic stop after 15 seconds without audio or
 * new transcript text.
 *
 * The real client factory runs against a minimal React runtime, stubbed media
 * devices and a fake clock offset for the sleep/wake case. The integration
 * scenarios shorten only the two timing constants in memory (the shipped
 * constants are checked separately); the inactivity rules themselves run
 * against an explicit 15 000 ms clock in the pure checks below.
 *
 *   node test/silence-check.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const originalSource = readFileSync(join(here, "..", "client.js"), "utf8");
const FAST_MS = 300;
const FAST_POLL_MS = 20;

let source = originalSource.replace("const SILENCE_STOP_MS = 15000;", `const SILENCE_STOP_MS = ${FAST_MS};`);
source = source.replace("const INACTIVITY_POLL_MS = 250;", `const INACTIVITY_POLL_MS = ${FAST_POLL_MS};`);
if (!source.includes(`const SILENCE_STOP_MS = ${FAST_MS};`) || !source.includes(`const INACTIVITY_POLL_MS = ${FAST_POLL_MS};`)) {
	throw new Error("Could not accelerate the inactivity constants for the offline check");
}

const failures = [];
function check(label, condition, detail) {
	if (condition) {
		console.log(`  ok   ${label}`);
		return;
	}
	failures.push(label);
	const short = detail === undefined ? "" : ` — ${String(detail).slice(0, 240)}`;
	console.log(`  FAIL ${label}${short}`);
}

/* ---------------------------------------------------------------- browser stubs */

const fakeAudio = new Blob(["fake voice recording"], { type: "audio/webm" });
const BATCH_TEXT = "Это была обычная запись без потоковой расшифровки.";

let issuedTracks = [];
class FakeMediaRecorder {
	static isTypeSupported() { return true; }
	constructor(stream, options = {}) {
		this.stream = stream;
		this.mimeType = options.mimeType || "audio/webm";
		this.state = "inactive";
	}
	start() {
		this.state = "recording";
		if (typeof this.ondataavailable === "function") this.ondataavailable({ data: fakeAudio });
	}
	stop() {
		this.state = "inactive";
		if (typeof this.onstop === "function") this.onstop();
	}
	pause() { this.state = "paused"; }
	resume() { this.state = "recording"; }
}

class FakeFileReader {
	readAsDataURL(blob) {
		blob.arrayBuffer().then((buffer) => {
			this.result = `data:application/octet-stream;base64,${Buffer.from(buffer).toString("base64")}`;
			if (typeof this.onloadend === "function") this.onloadend();
		}, (error) => {
			if (typeof this.onerror === "function") this.onerror(error);
		});
	}
}

const fetchCalls = [];
let fetchHandler = null;
globalThis.fetch = (url, options = {}) => {
	fetchCalls.push(String(url));
	if (fetchHandler) {
		const handled = fetchHandler(String(url), options);
		if (handled !== undefined) return Promise.resolve(handled);
	}
	if (String(url).includes("/api/voice-input/duck/")) {
		return Promise.resolve({
			ok: true,
			status: 200,
			json: async () => ({ ok: true, active: String(url).endsWith("/start") })
		});
	}
	// The settings fetch on mount stays pending: each scenario supplies its
	// own persisted configuration through localStorage.
	return new Promise(() => {});
};

const audioContexts = [];
class FakeAudioContext {
	constructor(options = {}) {
		this.sampleRate = options.sampleRate || 48000;
		this.state = "running";
		this.destination = {};
		this.processor = null;
		audioContexts.push(this);
		globalThis.__lastAudioContext = this;
	}
	createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
	createAnalyser() { return { fftSize: 1024, smoothingTimeConstant: 0, connect: () => {}, disconnect: () => {} }; }
	createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
	createScriptProcessor() {
		this.processor = { onaudioprocess: null, connect: () => {}, disconnect: () => {} };
		return this.processor;
	}
	resume() { return Promise.resolve(); }
	close() { this.state = "closed"; return Promise.resolve(); }
	async decodeAudioData() {
		return { duration: 0.2, getChannelData: () => new Float32Array(3200) };
	}
}

class FakeOfflineAudioContext {
	constructor(channels, length, sampleRate) {
		this.length = length;
		this.sampleRate = sampleRate;
	}
	createBufferSource() { return { buffer: null, connect() {}, start() {} }; }
	async startRendering() { return { getChannelData: () => new Float32Array(Math.max(1, this.length)) }; }
}

globalThis.MediaRecorder = FakeMediaRecorder;
globalThis.FileReader = FakeFileReader;
Object.defineProperty(globalThis, "navigator", {
	value: {
		mediaDevices: {
			async getUserMedia() {
				const track = { stopped: false, stop() { this.stopped = true; } };
				issuedTracks.push(track);
				return { getTracks: () => [track] };
			}
		}
	},
	configurable: true
});

globalThis.window = {
	localStorage: { getItem: () => null, setItem: () => {} },
	AudioContext: FakeAudioContext,
	OfflineAudioContext: FakeOfflineAudioContext,
	addEventListener() {},
	removeEventListener() {},
	matchMedia: () => ({ matches: false }),
	__ModuleLoader__: {
		load(record) {
			globalThis.__voiceBundleRecord = record;
			globalThis.__voiceModule = record;
		}
	}
};

new Function("window", "require", source)(globalThis.window, (id) => {
	if (id === "react") return globalThis.__voiceModuleReact;
	throw new Error(`unexpected require: ${id}`);
});

/* ---------------------------------------------------------------- mini React */

function createRuntime() {
	const instances = new Map();
	const pending = new Set();
	const errors = [];
	let scheduled = false;
	let current = null;

	const sameDeps = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index])));

	const react = {
		createElement(type, props, ...children) {
			return { type, props: props ?? {}, children: children.flat() };
		},
		useState(initial) {
			const inst = current;
			const index = inst.cursor++;
			let slot = inst.hooks[index];
			if (!slot) {
				slot = { value: typeof initial === "function" ? initial() : initial };
				inst.hooks[index] = slot;
			}
			const setter = (next) => {
				const value = typeof next === "function" ? next(slot.value) : next;
				if (Object.is(slot.value, value)) return;
				slot.value = value;
				schedule(inst.component);
			};
			return [slot.value, setter];
		},
		useEffect(fn, deps) {
			const inst = current;
			const index = inst.cursor++;
			let slot = inst.hooks[index];
			const changed = !slot || deps === undefined || !sameDeps(slot.deps, deps);
			if (!slot) {
				slot = { deps, cleanup: null };
				inst.hooks[index] = slot;
			} else {
				slot.deps = deps;
			}
			if (changed) inst.pendingEffects.push({ fn, slot });
		},
		useRef(initial) {
			const inst = current;
			const index = inst.cursor++;
			if (!inst.hooks[index]) inst.hooks[index] = { current: initial ?? null };
			return inst.hooks[index];
		},
		useCallback(fn) { return fn; }
	};

	function schedule(component) {
		pending.add(component);
		if (!scheduled) {
			scheduled = true;
			queueMicrotask(flush);
		}
	}

	function render(component, props) {
		let inst = instances.get(component);
		if (!inst) {
			inst = { component, props, hooks: [], cursor: 0, pendingEffects: [], tree: undefined };
			instances.set(component, inst);
		}
		inst.props = props;
		inst.cursor = 0;
		inst.pendingEffects = [];
		const previous = current;
		current = inst;
		try {
			inst.tree = component(props);
		} finally {
			current = previous;
		}
		const effects = inst.pendingEffects;
		inst.pendingEffects = [];
		for (const effect of effects) {
			try {
				if (typeof effect.slot.cleanup === "function") effect.slot.cleanup();
				const cleanup = effect.fn();
				effect.slot.cleanup = typeof cleanup === "function" ? cleanup : null;
			} catch (error) {
				errors.push(error);
			}
		}
		return inst.tree;
	}

	function flush() {
		scheduled = false;
		try {
			while (pending.size > 0) {
				const components = [...pending];
				pending.clear();
				for (const component of components) {
					const inst = instances.get(component);
					if (inst) render(component, inst.props);
				}
			}
		} catch (error) {
			errors.push(error);
		}
	}

	return {
		react,
		mount(component, props) { return render(component, props); },
		tree(component) { return instances.get(component)?.tree; },
		isIdle() { return pending.size === 0 && !scheduled; },
		errors
	};
}

function walk(node, visit) {
	if (node === null || node === undefined || typeof node !== "object") return;
	if (Array.isArray(node)) {
		node.forEach((child) => walk(child, visit));
		return;
	}
	visit(node);
	for (const child of node.children ?? []) walk(child, visit);
}

function actionsOf(tree) {
	let actions = null;
	walk(tree, (node) => {
		if (Array.isArray(node.props?.actions)) actions = node.props.actions;
	});
	return actions;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, runtime) {
	for (let attempt = 0; attempt < 5000; attempt += 1) {
		if (runtime.errors.length > 0) throw runtime.errors[0];
		if (predicate()) return;
		await sleep(1);
	}
	throw new Error(`timed out waiting for ${label}`);
}

function makeEditor() {
	const calls = [];
	const editor = { draft: "Заметка: ", rev: 0 };
	const inputActions = {
		get state() { return { getSnapshot: () => ({ draft: editor.draft, draftRev: editor.rev }) }; },
		captureInsertion() { return { start: editor.draft.length, end: editor.draft.length, draftRev: editor.rev }; },
		insertText(text, span) {
			calls.push(["insertText", text, span]);
			if (!span || span.draftRev !== editor.rev) return false;
			editor.draft = editor.draft.slice(0, span.start) + text + editor.draft.slice(span.end);
			editor.rev += 1;
			return true;
		},
		setDraft(text) { calls.push(["setDraft", text]); editor.draft = text; editor.rev += 1; },
		submit() { calls.push(["submit"]); }
	};
	return { editor, calls, inputActions };
}

let savedConfig = null;
const localStorageStub = { getItem: () => savedConfig, setItem: () => {} };

async function mountScenario(name, config, handler) {
	const runtime = createRuntime();
	fetchCalls.length = 0;
	audioContexts.length = 0;
	issuedTracks = [];
	fetchHandler = handler;
	savedConfig = JSON.stringify(config);
	globalThis.__lastAudioContext = null;
	globalThis.__voiceModuleReact = runtime.react;
	globalThis.window.localStorage = localStorageStub;
	const client = globalThis.__voiceBundleRecord.factory((id) => {
		if (id === "react") return runtime.react;
		throw new Error(`unexpected require: ${id}`);
	});
	const registrations = [];
	client.apply({
		slots: {
			inject(slotName, callback) { callback(); },
			register(slot, component) { registrations.push({ slot, component }); }
		}
	});
	const recorder = registrations.find((entry) => entry.slot.name === "conversation.input.activity").component;
	const host = registrations.find((entry) => entry.slot.name === "conversation.input.overlay").component;
	const { editor, calls, inputActions } = makeEditor();
	runtime.mount(recorder, { onActiveChange() {}, inputActions, sessionId: `silence-${name}` });
	runtime.mount(host, {});
	await waitFor(() => runtime.isIdle(), `${name}: mount`, runtime);
	return { runtime, recorder, host, editor, calls };
}

function clickRecord(harness) {
	let record = null;
	walk(harness.runtime.tree(harness.recorder), (node) => {
		if (node.type === "button" && node.props?.["aria-label"] === "Record voice") record = node;
	});
	if (!record) throw new Error("Record voice button not found");
	record.props.onClick();
}

function actionNamed(harness, title) {
	const live = actionsOf(harness.runtime.tree(harness.recorder));
	if (Array.isArray(live)) {
		const found = live.find((action) => action.title === title);
		if (found) return found;
	}
	const capsule = actionsOf(harness.runtime.tree(harness.host));
	return capsule?.find((action) => action.title === title) ?? null;
}

function hasRecordButton(harness) {
	let found = false;
	walk(harness.runtime.tree(harness.recorder), (node) => {
		if (node.type === "button" && node.props?.["aria-label"] === "Record voice") found = true;
	});
	return found;
}

function hasClass(harness, className) {
	let found = false;
	walk(harness.runtime.tree(harness.recorder), (node) => {
		if (typeof node.props?.className === "string" && node.props.className.split(/\s+/).includes(className)) found = true;
	});
	return found;
}

function liveReply(session, text, state = "open", ok = true) {
	return { ok, status: ok ? 200 : 502, json: async () => ({ ok, sessionId: session, text, state }) };
}

function silentFrame() { return new Float32Array(4096); }
function loudFrame() { const frame = new Float32Array(4096); frame.fill(0.25); return frame; }
function feed(context, frame) {
	if (!context?.processor?.onaudioprocess) throw new Error("audio processor is not attached");
	context.processor.onaudioprocess({ inputBuffer: { getChannelData: () => frame } });
}

/* ---------------------------------------------------------------- pure rules */

const client = globalThis.__voiceBundleRecord.factory((id) => {
	if (id === "react") return {};
	throw new Error(`unexpected require: ${id}`);
});
const silence = client.silence;

console.log("inactivity rules at the real 15 second window");
check("the shipped silence window is 15 000 ms", /const SILENCE_STOP_MS = 15000;/.test(originalSource));
check("the microphone floor is 1% RMS", silence.VOICE_ACTIVITY_RMS === 0.01);
check("quiet and loud microphone frames are distinguished",
	silence.isAudibleFrame(silentFrame()) === false
	&& silence.isAudibleFrame(new Float32Array(4096).fill(0.005)) === false
	&& silence.isAudibleFrame(new Float32Array(4096).fill(-0.25)) === true);

const onlySilence = silence.createInactivityGuard(15000);
onlySilence.start(1000);
check("silence does not expire one millisecond early", onlySilence.check(15999) === false && onlySilence.isExpired() === false);
check("silence expires at exactly 15 seconds", onlySilence.check(16000) === true && onlySilence.isExpired() === true);
check("an expired guard does not fire twice", onlySilence.check(17000) === false);
check("pure silence reports no sound and no recognition", onlySilence.status().heardSound === false && onlySilence.status().hadRecognition === false);

const soundGuard = silence.createInactivityGuard(15000);
soundGuard.start(0);
soundGuard.sound(10000);
check("sound restarts the full 15 second window", soundGuard.check(24999) === false && soundGuard.check(25000) === true);
check("sound is remembered for the finalizer", soundGuard.status().heardSound === true && soundGuard.status().hadRecognition === false);

const textGuard = silence.createInactivityGuard(15000);
textGuard.start(0);
textGuard.recognition(12000);
check("a new transcript fragment restarts the full window without sound", textGuard.check(26999) === false && textGuard.check(27000) === true);
check("recognition is remembered for the finalizer", textGuard.status().hadRecognition === true);
const lateText = silence.createInactivityGuard(15000);
lateText.start(0);
lateText.recognition(1000);
check("a later fragment moves the deadline forward", lateText.check(15999) === false && lateText.check(16000) === true);

const pausedGuard = silence.createInactivityGuard(15000);
pausedGuard.start(0);
pausedGuard.pause();
check("a manually paused recording never expires in silence", pausedGuard.check(1000000) === false && pausedGuard.isExpired() === false);
pausedGuard.sound(500000);
pausedGuard.recognition(500000);
check("activity while paused does not count", pausedGuard.status().heardSound === false && pausedGuard.status().hadRecognition === false);
pausedGuard.resume(900000);
check("resuming gives another full 15 seconds", pausedGuard.check(914999) === false && pausedGuard.check(915000) === true);

const stoppedGuard = silence.createInactivityGuard(15000);
stoppedGuard.start(0);
stoppedGuard.stop();
stoppedGuard.sound(1000);
stoppedGuard.recognition(1200);
check("an explicitly stopped guard is inactive", stoppedGuard.check(1000000) === false && stoppedGuard.isExpired() === false && stoppedGuard.status().heardSound === false);

/* ---------------------------------------------------------------- integration */

async function pureSilentLiveStop() {
	console.log("live dictation: no sound and no transcript");
	let session = "";
	let finishRequests = 0;
	let chunks = 0;
	let batchRequests = 0;
	const harness = await mountScenario("live-silent", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) { chunks += 1; return liveReply(session, ""); }
		if (url.includes("/live/state")) return liveReply(session, "");
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			return { ok: false, status: 502, json: async () => ({ ok: false, error: "No speech was recognised", text: "" }) };
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) { batchRequests += 1; return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected batch" }) }; }
		return undefined;
	});
	const startedAt = Date.now();
	clickRecord(harness);
	await waitFor(() => actionsOf(harness.runtime.tree(harness.recorder))?.some((action) => action.title === "Pause recording") && audioContexts.length >= 2, "live bar", harness.runtime);
	const live = globalThis.__lastAudioContext;
	const meter = audioContexts.find((context) => context !== live);
	check("pure silence live: microphone is still held before the timeout", issuedTracks.length === 1 && issuedTracks[0].stopped === false);
	await waitFor(() => finishRequests === 1, "automatic live finish", harness.runtime);
	const elapsed = Date.now() - startedAt;
	check("pure silence live: recording stops only after the silence window", elapsed >= FAST_MS - 30, `${elapsed} ms`);
	await waitFor(() => issuedTracks[0].stopped && hasRecordButton(harness), "microphone released and idle", harness.runtime);
	await waitFor(() => fetchCalls.some((url) => url.includes("/duck/stop")), "duck restored", harness.runtime);
	check("pure silence live: only one finish was requested", finishRequests === 1, String(finishRequests));
	check("pure silence live: no PCM was uploaded for silent blocks", chunks === 0, String(chunks));
	check("pure silence live: the empty recording was not replayed through batch STT", batchRequests === 0 && !fetchCalls.some((url) => url.includes("/transcribe")), fetchCalls.join(", "));
	check("pure silence live: the draft is untouched and nothing was sent", harness.editor.draft === "Заметка: " && !harness.calls.some(([name]) => name === "submit"), harness.editor.draft);
	check("pure silence live: returning to idle shows no error toast", !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	check("pure silence live: microphone stream and both capture contexts are closed", live.state === "closed" && meter.state === "closed", `${live.state}, ${meter.state}`);
	check("pure silence live: ducking started before it was restored", fetchCalls.findIndex((url) => url.includes("/duck/start")) >= 0
		&& fetchCalls.findIndex((url) => url.includes("/duck/stop")) > fetchCalls.findIndex((url) => url.includes("/duck/start")), fetchCalls.join(", "));
	fetchHandler = null;
}

async function speechThenSilence() {
	console.log("live dictation: speech, then silence finalizes into the draft");
	const PREFIX = "Заметка: ";
	const INTERIM = "Сегодня проверим голосовой ввод";
	const FINAL = "Сегодня проверим голосовой ввод целиком.";
	let session = "";
	let finishRequests = 0;
	let chunksAfterFinish = null;
	let chunks = 0;
	const harness = await mountScenario("live-speech", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) { chunks += 1; return liveReply(session, INTERIM); }
		if (url.includes("/live/state")) return liveReply(session, INTERIM);
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			chunksAfterFinish ??= chunks;
			return liveReply(session, FINAL);
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected batch" }) };
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionsOf(harness.runtime.tree(harness.recorder))?.some((action) => action.title === "Pause recording") && audioContexts.length >= 2, "live bar", harness.runtime);
	const live = globalThis.__lastAudioContext;
	feed(live, loudFrame());
	await waitFor(() => harness.editor.draft === PREFIX + INTERIM, "live interim", harness.runtime);
	const lastActivityAt = Date.now();
	// A real microphone keeps delivering blocks while the room is quiet. Those
	// blocks must not extend the window or produce new text.
	const quiet = silentFrame();
	const silentFrames = setInterval(() => {
		try { feed(live, quiet); } catch (error) {}
	}, 25);
	await sleep(Math.max(0, FAST_MS - 90));
	check("speech then silence: still recording shortly after the speaker stops", finishRequests === 0 && issuedTracks[0].stopped === false, `finish=${finishRequests}`);
	await waitFor(() => finishRequests === 1, "automatic finish after speech", harness.runtime);
	clearInterval(silentFrames);
	const elapsed = Date.now() - lastActivityAt;
	check("speech then silence: stop waits the full quiet window after the last activity", elapsed >= FAST_MS - 35, `${elapsed} ms`);
	await waitFor(() => harness.editor.draft === PREFIX + FINAL, "final live transcript", harness.runtime);
	await waitFor(() => issuedTracks[0].stopped && hasClass(harness, "dsh-vr-check"), "microphone released and success shown", harness.runtime);
	const chunksAtStop = chunks;
	await sleep(60);
	check("speech then silence: final text replaces the interim in place and keeps the typed prefix", harness.editor.draft === PREFIX + FINAL, harness.editor.draft);
	check("speech then silence: only one finalization ran and no audio arrived afterwards", finishRequests === 1 && chunksAfterFinish === chunksAtStop && chunks === chunksAtStop, `finish=${finishRequests}, chunks=${chunksAtStop}/${chunks}`);
	check("speech then silence: the automatically inserted draft was not sent", !harness.calls.some(([name]) => name === "submit"), JSON.stringify(harness.calls.map((call) => call[0])));
	check("speech then silence: no batch request and no error", !fetchCalls.some((url) => url.includes("/transcribe")) && !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	await waitFor(() => fetchCalls.some((url) => url.includes("/duck/stop")), "duck restored after speech", harness.runtime);
	fetchHandler = null;
}

async function newTranscriptResetsWindow() {
	console.log("live dictation: a new recognised fragment restarts the window");
	const PREFIX = "Заметка: ";
	const FIRST = "Первая часть";
	const SECOND = "Первая часть, продолжение";
	const FINAL = "Первая часть, продолжение.";
	let session = "";
	let chunkCount = 0;
	let lastText = "";
	let finishRequests = 0;
	const harness = await mountScenario("live-late-text", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) {
			chunkCount += 1;
			lastText = chunkCount === 1 ? FIRST : SECOND;
			return liveReply(session, lastText);
		}
		if (url.includes("/live/state")) return liveReply(session, lastText);
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			return liveReply(session, FINAL);
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected batch" }) };
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionsOf(harness.runtime.tree(harness.recorder))?.some((action) => action.title === "Pause recording") && audioContexts.length >= 2, "live bar", harness.runtime);
	const live = globalThis.__lastAudioContext;
	feed(live, loudFrame());
	await waitFor(() => harness.editor.draft === PREFIX + FIRST, "first fragment", harness.runtime);
	const firstRecognizedAt = Date.now();
	await sleep(120);
	// No sound at all: only a late transcript fragment arrives for already
	// uploaded audio. It must still count as new recognition.
	feed(live, silentFrame());
	await waitFor(() => harness.editor.draft === PREFIX + SECOND, "second recognised fragment", harness.runtime);
	const secondRecognizedAt = Date.now();
	const firstDeadline = firstRecognizedAt + FAST_MS;
	while (Date.now() < firstDeadline + 25) await sleep(1);
	check("new transcript: the recording survives past the first deadline without sound", finishRequests === 0 && issuedTracks[0].stopped === false && actionNamed(harness, "Pause recording") !== null,
		`finish=${finishRequests}, since first=${Date.now() - firstRecognizedAt} ms, since second=${Date.now() - secondRecognizedAt} ms`);
	await waitFor(() => finishRequests === 1, "finish after the extended deadline", harness.runtime);
	const finishObservedAt = Date.now();
	check("new transcript: the deadline moved to 15 seconds after the latest fragment", finishObservedAt - secondRecognizedAt >= FAST_MS - 30 && finishObservedAt - secondRecognizedAt < FAST_MS + 250,
		`${finishObservedAt - secondRecognizedAt} ms after second fragment`);
	await waitFor(() => harness.editor.draft === PREFIX + FINAL && issuedTracks[0].stopped, "final and released", harness.runtime);
	check("new transcript: both fragments survived into the final draft", harness.editor.draft === PREFIX + FINAL && chunkCount === 2, `${harness.editor.draft}; chunks=${chunkCount}`);
	check("new transcript: no submit and no batch fallback", !harness.calls.some(([name]) => name === "submit") && !fetchCalls.some((url) => url.includes("/transcribe")), fetchCalls.join(", "));
	check("new transcript: no runtime errors", harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	fetchHandler = null;
}

async function manualPauseIsRespected() {
	console.log("live dictation: manual pause suspends the inactivity timer");
	let session = "";
	let finishRequests = 0;
	const harness = await mountScenario("live-pause", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) return liveReply(session, "");
		if (url.includes("/live/state")) return liveReply(session, "");
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			return { ok: false, status: 502, json: async () => ({ ok: false, error: "No speech was recognised", text: "" }) };
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected batch" }) };
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionNamed(harness, "Pause recording") !== null && audioContexts.length >= 2, "live controls", harness.runtime);
	const meter = audioContexts.find((context) => context.sampleRate !== 16000);
	const live = globalThis.__lastAudioContext;
	actionNamed(harness, "Pause recording").onClick();
	await waitFor(() => actionNamed(harness, "Resume recording") !== null && harness.runtime.isIdle(), "paused bar", harness.runtime);
	check("manual pause: the microphone meter is released while paused", meter.state === "closed" && live.state === "running", `${meter.state}, ${live.state}`);
	await sleep(FAST_MS * 2 + 120);
	check("manual pause: no automatic stop happens while paused", finishRequests === 0 && issuedTracks[0].stopped === false && actionNamed(harness, "Resume recording") !== null, `finish=${finishRequests}`);
	const resumedAt = Date.now();
	actionNamed(harness, "Resume recording").onClick();
	await sleep(FAST_MS / 2);
	check("manual resume: the countdown starts from the resume, not from the pause", finishRequests === 0 && issuedTracks[0].stopped === false, `finish=${finishRequests}`);
	await waitFor(() => finishRequests === 1, "finish after resumed silence", harness.runtime);
	const elapsed = Date.now() - resumedAt;
	check("manual resume: silence after resume ends the recording after a fresh window", elapsed >= FAST_MS - 30, `${elapsed} ms`);
	await waitFor(() => issuedTracks[0].stopped && hasRecordButton(harness), "idle after resumed silence", harness.runtime);
	check("manual resume: empty paused recording is released without batch or error", !fetchCalls.some((url) => url.includes("/transcribe")) && !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	fetchHandler = null;
}

async function wakeFromSleepStopsBeforeUpload() {
	console.log("live dictation: returning from sleep stops before a new loud block uploads");
	const PREFIX = "Заметка: ";
	const INTERIM = "До сна";
	const FINAL = "До сна.";
	let session = "";
	let chunkCount = 0;
	let finishRequests = 0;
	const harness = await mountScenario("live-wake", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) { chunkCount += 1; return liveReply(session, INTERIM); }
		if (url.includes("/live/state")) return liveReply(session, INTERIM);
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			return liveReply(session, FINAL);
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected batch" }) };
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionNamed(harness, "Pause recording") !== null && audioContexts.length >= 2, "live controls", harness.runtime);
	const live = globalThis.__lastAudioContext;
	feed(live, loudFrame());
	await waitFor(() => harness.editor.draft === PREFIX + INTERIM, "interim before sleep", harness.runtime);
	const realNow = Date.now;
	Date.now = () => realNow() + FAST_MS + 60000;
	try {
		// The first block after waking is loud. The elapsed wall clock has to
		// win: it must neither reset the countdown nor be posted upstream.
		feed(live, loudFrame());
		await waitFor(() => finishRequests === 1, "finish immediately on wake", harness.runtime);
	} finally {
		Date.now = realNow;
	}
	check("sleep wake: the stale recording expires immediately on the first block", finishRequests === 1, `finish=${finishRequests}`);
	check("sleep wake: the loud wake-up block was not uploaded as new speech", chunkCount === 1, `chunks=${chunkCount}`);
	await waitFor(() => harness.editor.draft === PREFIX + FINAL && issuedTracks[0].stopped, "final after wake", harness.runtime);
	check("sleep wake: existing speech is finalized into the draft without sending", harness.editor.draft === PREFIX + FINAL && !harness.calls.some(([name]) => name === "submit"), harness.editor.draft);
	check("sleep wake: no batch replay and no error", !fetchCalls.some((url) => url.includes("/transcribe")) && !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	await waitFor(() => fetchCalls.some((url) => url.includes("/duck/stop")), "duck restored after wake", harness.runtime);
	fetchHandler = null;
}

async function failedFinalKeepsAlreadyRecognisedText() {
	console.log("live dictation: an unsuccessful finalization keeps the interim without a batch replay");
	const PREFIX = "Заметка: ";
	const INTERIM = "Уже распознанная фраза";
	let session = "";
	let finishRequests = 0;
	let batchRequests = 0;
	const harness = await mountScenario("live-final-fail", { url: "wss://api.x.ai/v1/stt", apiKey: "test-key", model: "test-model", liveStreaming: true }, (url, options) => {
		if (url.includes("/live/start")) {
			session = JSON.parse(options.body).sessionId;
			return liveReply(session, "", "connecting");
		}
		if (url.includes("/live/chunk")) return liveReply(session, INTERIM);
		if (url.includes("/live/state")) return liveReply(session, INTERIM);
		if (url.includes("/live/finish")) {
			finishRequests += 1;
			return { ok: false, status: 502, json: async () => ({ ok: false, error: "Timed out waiting for the final live transcript", text: "" }) };
		}
		if (url.includes("/live/cancel")) return { ok: true, status: 200, json: async () => ({ ok: true }) };
		if (url.includes("/transcribe")) { batchRequests += 1; return { ok: true, status: 200, json: async () => ({ ok: true, text: "SHOULD NOT BE USED" }) }; }
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionNamed(harness, "Pause recording") !== null && audioContexts.length >= 2, "live controls", harness.runtime);
	feed(globalThis.__lastAudioContext, loudFrame());
	await waitFor(() => harness.editor.draft === PREFIX + INTERIM, "interim before failed final", harness.runtime);
	await waitFor(() => finishRequests === 1, "automatic finish with failed final", harness.runtime);
	await waitFor(() => issuedTracks[0].stopped && hasRecordButton(harness), "cleanup after failed final", harness.runtime);
	check("failed final: the already recognised draft survives in place", harness.editor.draft === PREFIX + INTERIM, harness.editor.draft);
	check("failed final: no backup replay and nothing sent", batchRequests === 0 && !fetchCalls.some((url) => url.includes("/transcribe")) && !harness.calls.some(([name]) => name === "submit"), fetchCalls.join(", "));
	check("failed final: the recording closes quietly", !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	fetchHandler = null;
}

async function batchFallbackAndHttpRecordings() {
	console.log("record-then-transcribe: the microphone meter drives the same limit");
	const PREFIX = "Заметка: ";
	let batchRequests = 0;
	let batchBody = null;
	const harness = await mountScenario("batch-speech", { url: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "whisper-test", liveStreaming: false, duckOthers: true }, (url, options) => {
		if (url.includes("/api/voice-input/transcribe")) {
			batchRequests += 1;
			batchBody = JSON.parse(options.body);
			return { ok: true, status: 200, json: async () => ({ ok: true, text: BATCH_TEXT }) };
		}
		if (url.includes("/transcribe")) return { ok: true, status: 200, json: async () => ({ ok: true, text: BATCH_TEXT }) };
		if (url.includes("/live/")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected live request" }) };
		return undefined;
	});
	clickRecord(harness);
	await waitFor(() => actionNamed(harness, "Transcribe and insert") !== null && audioContexts.length === 1 && audioContexts[0].processor?.onaudioprocess, "batch capsule and meter", harness.runtime);
	const meter = audioContexts[0];
	feed(meter, loudFrame());
	const soundAt = Date.now();
	await sleep(Math.max(0, FAST_MS - 80));
	check("http batch: speech above the floor keeps the recording alive before the window ends", batchRequests === 0 && issuedTracks[0].stopped === false, `requests=${batchRequests}`);
	await waitFor(() => batchRequests === 1, "batch transcription after silence", harness.runtime);
	const elapsed = Date.now() - soundAt;
	check("http batch: transcription is requested only after the quiet window", elapsed >= FAST_MS - 35, `${elapsed} ms`);
	check("http batch: audio is sent as WAV through the normal endpoint", batchBody?.format === "wav" && typeof batchBody.audioBase64 === "string" && batchBody.audioBase64.length > 0, JSON.stringify({ format: batchBody?.format, bytes: batchBody?.audioBase64?.length }));
	await waitFor(() => harness.editor.draft === PREFIX + BATCH_TEXT && issuedTracks[0].stopped, "automatic batch insertion", harness.runtime);
	check("http batch: the final transcript lands in the draft without sending", harness.editor.draft === PREFIX + BATCH_TEXT && !harness.calls.some(([name]) => name === "submit"), harness.editor.draft);
	check("http batch: live relay was not used and no error was shown", !fetchCalls.some((url) => url.includes("/live/")) && !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0, harness.runtime.errors.map(String).join("; "));
	await waitFor(() => fetchCalls.some((url) => url.includes("/duck/stop")), "duck restored after batch", harness.runtime);
	fetchHandler = null;
}

async function silentBatchIsDiscardedQuietly() {
	console.log("record-then-transcribe: a completely silent recording closes without a request");
	let batchRequests = 0;
	const harness = await mountScenario("batch-silent", { url: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "whisper-test", liveStreaming: false }, (url) => {
		if (url.includes("/transcribe")) { batchRequests += 1; return { ok: true, status: 200, json: async () => ({ ok: true, text: "SHOULD NOT BE USED" }) }; }
		if (url.includes("/live/")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "unexpected live request" }) };
		return undefined;
	});
	const startedAt = Date.now();
	clickRecord(harness);
	await waitFor(() => actionNamed(harness, "Transcribe and insert") !== null && audioContexts.length === 1 && audioContexts[0].processor?.onaudioprocess, "batch capsule", harness.runtime);
	const meter = audioContexts[0];
	// Silent blocks below the floor must not keep it alive, even when they
	// carry a little microphone noise.
	const quietNoise = new Float32Array(4096).fill(0.005);
	const noiseFeed = setInterval(() => { try { if (meter.state !== "closed") feed(meter, quietNoise); } catch (error) {} }, 20);
	await waitFor(() => issuedTracks[0].stopped && hasRecordButton(harness), "silent batch cleanup", harness.runtime);
	clearInterval(noiseFeed);
	const elapsed = Date.now() - startedAt;
	check("silent http batch: closes only after the silence window", elapsed >= FAST_MS - 30, `${elapsed} ms`);
	check("silent http batch: low-level noise does not count as speech", batchRequests === 0, String(batchRequests));
	check("silent http batch: draft is untouched, no submit, no error", harness.editor.draft === "Заметка: " && !harness.calls.some(([name]) => name === "submit") && !hasClass(harness, "dsh-vr-error-toast") && harness.runtime.errors.length === 0,
		`${harness.editor.draft}; ${harness.runtime.errors.map(String).join("; ")}`);
	check("silent http batch: capture contexts are closed", audioContexts.every((context) => context.state === "closed"), audioContexts.map((context) => context.state).join(","));
	await waitFor(() => fetchCalls.some((url) => url.includes("/duck/stop")), "duck restored after silent batch", harness.runtime);
	fetchHandler = null;
}

await pureSilentLiveStop();
await speechThenSilence();
await newTranscriptResetsWindow();
await manualPauseIsRespected();
await wakeFromSleepStopsBeforeUpload();
await failedFinalKeepsAlreadyRecognisedText();
await batchFallbackAndHttpRecordings();
await silentBatchIsDiscardedQuietly();

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
