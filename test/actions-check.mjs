/**
 * Behaviour check for the voice bar's two transcript actions.
 *
 * The capsule's ringed stop button must transcribe and insert into the draft
 * without sending. The arrow must transcribe, insert, and call the composer's
 * submit action. The test drives the real client factory with a minimal React
 * runtime and stubbed media/fetch APIs, so it verifies the actual handlers
 * rather than matching source text.
 *
 *   node test/actions-check.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "client.js"), "utf8");

const failures = [];
function check(label, condition, detail) {
	if (condition) {
		console.log(`  ok   ${label}`);
		return;
	}
	failures.push(label);
	const short = detail === undefined ? "" : ` — ${String(detail).slice(0, 200)}`;
	console.log(`  FAIL ${label}${short}`);
}

/* ---------------------------------------------------------------- browser stubs */

const fakeAudio = new Blob(["fake voice recording"], { type: "audio/webm" });
const transcript = "hello from the voice bar";

class FakeMediaRecorder {
	static isTypeSupported() { return true; }
	constructor(stream, options = {}) {
		this.stream = stream;
		this.mimeType = options.mimeType || "audio/webm";
		this.state = "inactive";
	}
	start() {
		this.state = "recording";
		if (typeof this.ondataavailable === "function") {
			this.ondataavailable({ data: fakeAudio });
		}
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
	if (String(url).includes("/transcribe")) {
		return Promise.resolve({
			ok: true,
			status: 200,
			json: async () => ({ ok: true, text: transcript })
		});
	}
	// The settings fetch on mount stays pending: the test wants no extra renders.
	return new Promise(() => {});
};

/*
 * Minimal Web Audio surface for the live-dictation scenario. The code under
 * test creates a 16 kHz context with a ScriptProcessor; the test drives
 * `processor.onaudioprocess` by hand with a frame of float samples, exactly as
 * Chromium would after the microphone delivers one buffer.
 */
const audioContexts = [];
class FakeAudioContext {
	constructor(options = {}) {
		this.sampleRate = options.sampleRate || 48000;
		this.state = "running";
		this.destination = {};
		this.connections = [];
		this.analyser = { fftSize: 1024, smoothingTimeConstant: 0, connect: () => {}, getByteTimeDomainData: () => {} };
		this.processor = null;
		audioContexts.push(this);
		globalThis.__lastAudioContext = this;
	}
	createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
	createAnalyser() { return this.analyser; }
	createGain() { return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }; }
	createScriptProcessor() {
		this.processor = { onaudioprocess: null, connect: () => {}, disconnect: () => {} };
		return this.processor;
	}
	resume() { return Promise.resolve(); }
	close() { this.state = "closed"; return Promise.resolve(); }
}

globalThis.MediaRecorder = FakeMediaRecorder;
globalThis.FileReader = FakeFileReader;
Object.defineProperty(globalThis, "navigator", {
	value: {
		mediaDevices: {
			getUserMedia: async () => ({ getTracks: () => [] })
		}
	},
	configurable: true
});

globalThis.window = {
	localStorage: { getItem: () => null, setItem: () => {} },
	AudioContext: FakeAudioContext,
	addEventListener() {},
	removeEventListener() {},
	matchMedia: () => ({ matches: false }),
	__ModuleLoader__: { load(record) { globalThis.__voiceModule = record; } }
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

/* ---------------------------------------------------------------- tree walking */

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
	for (let attempt = 0; attempt < 1000; attempt += 1) {
		if (runtime.errors.length > 0) throw runtime.errors[0];
		if (predicate()) return;
		await sleep(1);
	}
	throw new Error(`timed out waiting for ${label}`);
}

/* ---------------------------------------------------------------- scenarios */

async function runScenario(label, actionTitle) {
	const runtime = createRuntime();
	fetchCalls.length = 0;
	globalThis.__voiceModuleReact = runtime.react;
	const client = globalThis.__voiceModule.factory((id) => {
		if (id === "react") return runtime.react;
		throw new Error(`unexpected require: ${id}`);
	});
	const registrations = [];
	client.apply({
		slots: {
			inject(name, callback) { callback(); },
			register(slot, component) { registrations.push({ slot, component }); }
		}
	});
	const recorder = registrations.find((entry) => entry.slot.name === "conversation.input.activity").component;
	const host = registrations.find((entry) => entry.slot.name === "conversation.input.overlay").component;

	const calls = [];
	const inputActions = {
		captureInsertion() {
			calls.push(["captureInsertion"]);
			return { start: 0, end: 0, draftRev: 0 };
		},
		insertText(text) {
			calls.push(["insertText", text]);
			return true;
		},
		setDraft(text) {
			calls.push(["setDraft", text]);
		},
		submit() {
			calls.push(["submit"]);
		}
	};

	runtime.mount(recorder, { onActiveChange() {}, inputActions, sessionId: `check-${label}` });
	runtime.mount(host, {});
	await waitFor(() => runtime.isIdle(), "mount", runtime);

	let tree = runtime.tree(recorder);
	let record = null;
	walk(tree, (node) => {
		if (node.type === "button" && node.props?.["aria-label"] === "Record voice") record = node;
	});
	check(`${label}: microphone is present`, record !== undefined);
	if (record !== undefined) {
		record.props.onClick();
		await waitFor(() => {
			const actions = actionsOf(runtime.tree(host));
			return Array.isArray(actions) && actions.some((action) => action.title === "Transcribe and insert");
		}, "recording capsule", runtime);
	}

	const actions = actionsOf(runtime.tree(host));
	const titles = (actions ?? []).map((action) => action.title);
	check(`${label}: the stop button offers "Transcribe and insert"`, titles.includes("Transcribe and insert"), titles.join(", "));
	check(`${label}: the arrow offers "Transcribe and send"`, titles.includes("Transcribe and send"), titles.join(", "));

	const action = (actions ?? []).find((candidate) => candidate.title === actionTitle);
	check(`${label}: action "${actionTitle}" is available`, action !== undefined, titles.join(", "));
	if (action === undefined) return;

	action.onClick();
	if (actionTitle === "Transcribe and send") {
		await waitFor(() => calls.some(([name]) => name === "submit"), "submit", runtime);
	} else {
		await waitFor(() => calls.some(([name]) => name === "insertText"), "insertText", runtime);
		await sleep(20);
	}

	check(`${label}: the transcript is inserted`, calls.some(([name, text]) => name === "insertText" && text === transcript), JSON.stringify(calls));
	check(`${label}: the conversation was submitted through the composer API`, calls.some(([name]) => name === "submit") === (actionTitle === "Transcribe and send"), JSON.stringify(calls));
	if (actionTitle === "Transcribe and send") {
		const insertIndex = calls.findIndex(([name]) => name === "insertText");
		const submitIndex = calls.findIndex(([name]) => name === "submit");
		check(`${label}: insertion happens before submission`, insertIndex >= 0 && insertIndex < submitIndex, JSON.stringify(calls));
	}
	check(`${label}: the audio was sent to the transcribe route`, fetchCalls.some((url) => url.includes("/api/voice-input/transcribe")), fetchCalls.join(", "));
	await waitFor(() => fetchCalls.some((url) => url.includes("/api/voice-input/duck/start"))
		&& fetchCalls.some((url) => url.includes("/api/voice-input/duck/stop")), "duck start and stop", runtime);
	check(`${label}: recording asks the host to duck other audio`, fetchCalls.some((url) => url.includes("/api/voice-input/duck/start")), fetchCalls.join(", "));
	check(`${label}: finishing restores the other audio`, fetchCalls.findIndex((url) => url.includes("/api/voice-input/duck/stop"))
		> fetchCalls.findIndex((url) => url.includes("/api/voice-input/duck/start")), fetchCalls.join(", "));
	check(`${label}: no runtime errors`, runtime.errors.length === 0, runtime.errors.map(String).join("; "));
}

console.log("voice bar actions");
await runScenario("insert", "Transcribe and insert");
await runScenario("send", "Transcribe and send");

/* ---------------------------------------------------------------- live dictation */

async function runLiveScenario() {
	const runtime = createRuntime();
	fetchCalls.length = 0;
	globalThis.__voiceModuleReact = runtime.react;
	const client = globalThis.__voiceModule.factory((id) => {
		if (id === "react") return runtime.react;
		throw new Error(`unexpected require: ${id}`);
	});
	const registrations = [];
	client.apply({
		slots: {
			inject(name, callback) { callback(); },
			register(slot, component) { registrations.push({ slot, component }); }
		}
	});
	const recorder = registrations.find((entry) => entry.slot.name === "conversation.input.activity").component;
	const host = registrations.find((entry) => entry.slot.name === "conversation.input.overlay").component;

	// A tiny stateful stand-in for DSH's InputActions: enough to prove that
	// interim text is replaced in place and the pre-existing draft is preserved.
	const calls = [];
	const editor = { draft: "Заметка: ", rev: 0 };
	const liveInputActions = {
		get state() { return { getSnapshot: () => ({ draft: editor.draft, draftRev: editor.rev }) }; },
		captureInsertion() {
			return { start: editor.draft.length, end: editor.draft.length, draftRev: editor.rev };
		},
		insertText(text, span) {
			calls.push(["insertText", text, span]);
			if (!span || span.draftRev !== editor.rev) return false;
			editor.draft = editor.draft.slice(0, span.start) + text + editor.draft.slice(span.end);
			editor.rev += 1;
			return true;
		},
		setDraft(text) {
			calls.push(["setDraft", text]);
			editor.draft = text;
			editor.rev += 1;
		},
		submit() { calls.push(["submit"]); }
	};

	const FINAL = "Сегодня мы проверим голосовой ввод целиком.";
	const savedChunkTexts = ["Сегодня", "Сегодня мы проверим", FINAL];
	const chunkBodies = [];
	let liveSessionId = null;
	const liveFetchCalls = [];
	fetchHandler = (url, options) => {
		liveFetchCalls.push([url, options?.method || "GET"]);
		if (url.includes("/api/voice-input/live/start")) {
			const body = JSON.parse(options.body);
			liveSessionId = body.sessionId;
			return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: liveSessionId, text: "", state: "connecting" }) };
		}
		if (url.includes("/api/voice-input/live/chunk")) {
			chunkBodies.push(options.body);
			const text = savedChunkTexts.shift() || FINAL;
			return { ok: true, status: 200, json: async () => ({ ok: true, text, state: "open" }) };
		}
		if (url.includes("/api/voice-input/live/state")) {
			// Polling is intentionally quiet here: chunks drive the visible text,
			// which makes the assertions deterministic.
			return { ok: true, status: 200, json: async () => ({ ok: true, text: "", state: "open" }) };
		}
		if (url.includes("/api/voice-input/live/finish")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, text: FINAL }) };
		}
		if (url.includes("/api/voice-input/live/cancel")) {
			return { ok: true, status: 200, json: async () => ({ ok: true }) };
		}
		return undefined;
	};
	globalThis.window.localStorage.getItem = () => JSON.stringify({
		url: "wss://api.x.ai/v1/stt",
		apiKey: "test-key",
		model: "test-model",
		liveStreaming: true
	});

	const activityChanges = [];
	runtime.mount(recorder, {
		onActiveChange(active) { activityChanges.push(active); },
		inputActions: liveInputActions,
		sessionId: "live-check"
	});
	runtime.mount(host, {});
	await waitFor(() => runtime.isIdle(), "mount live", runtime);

	let tree = runtime.tree(recorder);
	let record = null;
	walk(tree, (node) => {
		if (node.type === "button" && node.props?.["aria-label"] === "Record voice") record = node;
	});
	check("live: microphone is present", record !== undefined);
	record.props.onClick();

	await waitFor(() => globalThis.__lastAudioContext?.processor?.onaudioprocess !== null
		&& globalThis.__lastAudioContext?.processor?.onaudioprocess !== undefined, "live capture processor", runtime);
	const liveContext = globalThis.__lastAudioContext;
	check("live: a 16 kHz capture context was opened for PCM", liveContext.sampleRate === 16000, String(liveContext.sampleRate));
	await waitFor(() => runtime.isIdle(), "live mount settled", runtime);

	tree = runtime.tree(recorder);
	const classes = [];
	walk(tree, (node) => { if (typeof node.props?.className === "string") classes.push(...node.props.className.split(/\s+/)); });
	let inlineBar = null;
	walk(tree, (node) => { if (node.props?.inline === true && Array.isArray(node.props.actions)) inlineBar = node; });
	check("live: the recorder expands the toolbar activity", activityChanges.includes(true), JSON.stringify(activityChanges));
	check("live: the capsule does not cover the composer", runtime.tree(host) === null);
	check("live: an inline control bar is rendered in the toolbar", inlineBar !== null && /dsh-vr-live-inline/.test(source), classes.join(" | ").slice(0, 250));
	const liveContainerCss = source.match(/\.dsh-vr-container\.dsh-vr-container-live\s*\{([^}]*)\}/)?.[1] ?? "";
	check("live: the activity container fills the composer row as a flex item",
		/display:\s*flex/.test(liveContainerCss) && /width:\s*100%/.test(liveContainerCss),
		liveContainerCss.replace(/\s+/g, " ").slice(0, 220));
	check("live: the host send/stop buttons are hidden while the voice bar owns the row",
		/\[data-dsh-vr-live-owner\]\s*>\s*button\s*\{[^}]*display:\s*none/.test(source));
	check("live: the recorder marks the host trailing group and clears the mark on cleanup",
		/ref: containerRef/.test(source)
		&& /owner\.setAttribute\('data-dsh-vr-live-owner'/.test(source)
		&& /owner\.removeAttribute\('data-dsh-vr-live-owner'\)/.test(source));

	const frame = new Float32Array(4096);
	frame.fill(0.25);
	const audioEvent = { inputBuffer: { getChannelData: () => frame } };
	liveContext.processor.onaudioprocess(audioEvent);
	await waitFor(() => editor.draft === "Заметка: Сегодня", "first live interim", runtime);
	check("live: the first interim appears at the caret without erasing typed text", editor.draft === "Заметка: Сегодня", editor.draft);

	liveContext.processor.onaudioprocess(audioEvent);
	await waitFor(() => editor.draft === "Заметка: Сегодня мы проверим", "second live interim", runtime);
	check("live: later interim replaces only the dictated range", editor.draft === "Заметка: Сегодня мы проверим", editor.draft);
	check("live: two raw PCM16 chunks were posted", chunkBodies.length === 2 && chunkBodies.every((b) => b.byteLength === 8192), chunkBodies.map((b) => b.byteLength).join(", "));
	check("live: the temporary text was inserted in two guarded steps", calls.filter(([name]) => name === "insertText").length === 2, JSON.stringify(calls.map((c) => c[0])));

	const liveActions = actionsOf(runtime.tree(recorder));
	const finishInsert = liveActions?.find((action) => action.title === "Transcribe and insert");
	check("live: the inline stop action is available", finishInsert !== undefined, (liveActions || []).map((a) => a.title).join(", "));
	finishInsert.onClick();
	await waitFor(() => editor.draft === "Заметка: " + FINAL, "live final replacement", runtime);
	check("live: the final transcript replaces the interim in place", editor.draft === "Заметка: " + FINAL, editor.draft);
	check("live: finishing used the live endpoint", liveFetchCalls.some(([url]) => url.includes("/api/voice-input/live/finish")));
	check("live: stop action did not submit the message", !calls.some(([name]) => name === "submit"), JSON.stringify(calls.map((c) => c[0])));
	check("live: no batch /transcribe request was needed", !liveFetchCalls.some(([url]) => url.includes("/api/voice-input/transcribe")), liveFetchCalls.map(([url]) => url).join(", "));
	await waitFor(() => liveFetchCalls.some(([url]) => url.includes("/api/voice-input/duck/start"))
		&& liveFetchCalls.some(([url]) => url.includes("/api/voice-input/duck/stop")), "live duck start and stop", runtime);
	const liveDuckStart = liveFetchCalls.findIndex(([url]) => url.includes("/api/voice-input/duck/start"));
	const liveDuckStop = liveFetchCalls.findIndex(([url]) => url.includes("/api/voice-input/duck/stop"));
	check("live: recording ducks other audio and finishing restores it", liveDuckStart >= 0 && liveDuckStop > liveDuckStart, liveFetchCalls.map(([url]) => url).join(", "));
	check("live: no runtime errors", runtime.errors.length === 0, runtime.errors.map(String).join("; "));
	fetchHandler = null;
}

console.log("live dictation");
await runLiveScenario();

/* ------------------------------------------------- live fails -> normal capsule + batch */

async function runLiveFallbackScenario() {
	const runtime = createRuntime();
	globalThis.__voiceModuleReact = runtime.react;
	const client = globalThis.__voiceModule.factory((id) => {
		if (id === "react") return runtime.react;
		throw new Error(`unexpected require: ${id}`);
	});
	const registrations = [];
	client.apply({
		slots: {
			inject(name, callback) { callback(); },
			register(slot, component) { registrations.push({ slot, component }); }
		}
	});
	const recorder = registrations.find((entry) => entry.slot.name === "conversation.input.activity").component;
	const host = registrations.find((entry) => entry.slot.name === "conversation.input.overlay").component;

	const calls = [];
	const editor = { draft: "Заметка: ", rev: 0 };
	const inputActions = {
		get state() { return { getSnapshot: () => ({ draft: editor.draft, draftRev: editor.rev }) }; },
		captureInsertion() { return { start: editor.draft.length, end: editor.draft.length, draftRev: editor.rev }; },
		insertText(text, span) {
			calls.push(["insertText", text]);
			if (!span || span.draftRev !== editor.rev) return false;
			editor.draft = editor.draft.slice(0, span.start) + text + editor.draft.slice(span.end);
			editor.rev += 1;
			return true;
		},
		setDraft(text) { editor.draft = text; editor.rev += 1; calls.push(["setDraft", text]); },
		submit() { calls.push(["submit"]); }
	};

	fetchCalls.length = 0;
	let chunkRequests = 0;
	let cancelRequests = 0;
	fetchHandler = (url, options) => {
		if (url.includes("/api/voice-input/live/start")) {
			const body = JSON.parse(options.body);
			return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: body.sessionId, text: "", state: "connecting" }) };
		}
		if (url.includes("/api/voice-input/live/chunk")) {
			chunkRequests++;
			return { ok: false, status: 502, json: async () => ({ ok: false, error: "streaming socket error: connect ETIMEDOUT (close code 1006)" }) };
		}
		if (url.includes("/api/voice-input/live/cancel")) {
			cancelRequests++;
			return { ok: true, status: 200, json: async () => ({ ok: true }) };
		}
		if (url.includes("/api/voice-input/live/state")) {
			return { ok: true, status: 200, json: async () => ({ ok: true, text: "", state: "open" }) };
		}
		return undefined;
	};
	globalThis.window.localStorage.getItem = () => JSON.stringify({
		url: "wss://api.x.ai/v1/stt",
		apiKey: "test-key",
		model: "test-model",
		liveStreaming: true
	});

	const activityChanges = [];
	runtime.mount(recorder, {
		onActiveChange(active) { activityChanges.push(active); },
		inputActions,
		sessionId: "live-fallback"
	});
	runtime.mount(host, {});
	await waitFor(() => runtime.isIdle(), "mount fallback", runtime);
	let tree = runtime.tree(recorder);
	let record = null;
	walk(tree, (node) => { if (node.type === "button" && node.props?.["aria-label"] === "Record voice") record = node; });
	record.props.onClick();
	await waitFor(() => globalThis.__lastAudioContext?.processor?.onaudioprocess !== null
		&& globalThis.__lastAudioContext?.processor?.onaudioprocess !== undefined, "fallback live capture", runtime);
	await waitFor(() => runtime.isIdle(), "fallback live mount settled", runtime);

	const frame = new Float32Array(4096);
	frame.fill(0.25);
	globalThis.__lastAudioContext.processor.onaudioprocess({ inputBuffer: { getChannelData: () => frame } });
	await waitFor(() => chunkRequests === 1 && runtime.tree(host) !== null, "automatic fallback to the normal capsule", runtime);
	await waitFor(() => runtime.isIdle(), "fallback rendered", runtime);

	check("live failure: one failed chunk triggers the automatic fallback", chunkRequests === 1, String(chunkRequests));
	check("live failure: provisional text is removed and the pre-existing draft survives", editor.draft === "Заметка: ", editor.draft);
	check("live failure: toolbar expansion is released", activityChanges.includes(true) && activityChanges.at(-1) === false, JSON.stringify(activityChanges));
	check("live failure: the normal overlay capsule returns while recording continues", actionsOf(runtime.tree(host))?.some((action) => action.title === "Transcribe and insert") === true);
	check("live failure: the dead live session is cancelled", cancelRequests >= 1, String(cancelRequests));
	await waitFor(() => fetchCalls.some((url) => url.includes("/api/voice-input/duck/start")), "fallback duck start", runtime);
	check("live failure: the backup recording stays ducked after the live leg fails",
		fetchCalls.some((url) => url.includes("/api/voice-input/duck/start"))
		&& !fetchCalls.some((url) => url.includes("/api/voice-input/duck/stop")), fetchCalls.join(", "));

	const stop = actionsOf(runtime.tree(host)).find((action) => action.title === "Transcribe and insert");
	stop.onClick();
	await waitFor(() => editor.draft === "Заметка: " + transcript, "batch fallback insertion", runtime);
	check("live failure: stopping sends the backup through the batch /transcribe path", fetchCalls.some((url) => url.includes("/api/voice-input/transcribe")), fetchCalls.join(", "));
	await waitFor(() => fetchCalls.some((url) => url.includes("/api/voice-input/duck/stop")), "fallback duck stop", runtime);
	check("live failure: stopping the backup restores other audio", fetchCalls.some((url) => url.includes("/api/voice-input/duck/stop")), fetchCalls.join(", "));
	check("live failure: the backup transcript lands in the draft without a duplicate prefix", editor.draft === "Заметка: " + transcript, editor.draft);
	check("live failure: stop did not submit", !calls.some(([name]) => name === "submit"));
	check("live failure: no runtime errors", runtime.errors.length === 0, runtime.errors.map(String).join("; "));
	fetchHandler = null;
}

console.log("live fallback to the backup recording");
await runLiveFallbackScenario();

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
