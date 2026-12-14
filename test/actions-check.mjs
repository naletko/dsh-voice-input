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
globalThis.fetch = (url) => {
	fetchCalls.push(String(url));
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
	check(`${label}: no runtime errors`, runtime.errors.length === 0, runtime.errors.map(String).join("; "));
}

console.log("voice bar actions");
await runScenario("insert", "Transcribe and insert");
await runScenario("send", "Transcribe and send");

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
