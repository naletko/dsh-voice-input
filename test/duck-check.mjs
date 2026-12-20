/**
 * Audio ducking checks.
 *
 *  1. DuckController drives the platform helper protocol (Windows exe and the
 *     macOS shell script), serializes start/stop, and restores exactly once.
 *  2. The host exposes /duck/start, /duck/stop and /duck/status, honours the
 *     duckOthers setting, and calls the controller with the 15% factor.
 *
 * No real system volume is touched here: the helper process is a fake with the
 * same stdio protocol as windows/VoiceDuck.exe and mac/voice-duck.sh.
 *
 *   node test/duck-check.mjs
 */

import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const failures = [];
function check(label, condition, detail) {
	if (condition) {
		console.log(`  ok   ${label}`);
		return;
	}
	failures.push(label);
	console.log(`  FAIL ${label}${detail === undefined ? "" : ` — ${String(detail).slice(0, 260)}`}`);
}

const { DuckController, DUCK_FACTOR } = await import("../duck.js");
check("duck factor is 15%", DUCK_FACTOR === 0.15, String(DUCK_FACTOR));

const tick = () => new Promise((resolve) => setImmediate(resolve));

class FakeChild extends EventEmitter {
	constructor(behavior = {}) {
		super();
		this.stdout = new EventEmitter();
		this.stderr = new EventEmitter();
		this.behavior = behavior;
		this.written = [];
		this.ended = false;
		this.killed = false;
		const child = this;
		this.stdin = {
			write(value) {
				child.written.push(String(value));
				return true;
			},
			end(value) {
				if (value) child.written.push(String(value));
				if (child.ended) return;
				child.ended = true;
				child.behavior.onEnd?.(child);
			}
		};
	}
	emitLine(value) {
		this.stdout.emit("data", Buffer.from(JSON.stringify(value) + "\n", "utf8"));
	}
	kill() {
		this.killed = true;
		this.emit("exit", null, "SIGKILL");
	}
}

function completedChild(events) {
	const lines = [];
	const child = new FakeChild({
		onEnd(instance) {
			for (const event of events.restored ?? []) instance.emitLine(event);
			setImmediate(() => instance.emit("exit", events.exitCode ?? 0, null));
		}
	});
	queueMicrotask(() => {
		for (const event of events.ready ?? [
			{ event: "ducked", original: 0.5, target: 0.075, changed: true }
		]) child.emitLine(event);
	});
	return child;
}

console.log("DuckController: Windows helper protocol");
{
	const spawned = [];
	const controller = new DuckController({
		platform: "win32",
		root: "C:\\fake-plugin",
		verifyPaths: false,
		spawnImpl(command, args, options) {
			const child = completedChild({
				restored: [{ event: "restored", original: 0.5, changed: true }]
			});
			spawned.push({ command, args, options, child });
			return child;
		}
	});
	const started = await controller.start();
	check("start returns the original and ducked scalar volumes", started.ok === true && started.active === true && started.original === 0.5 && started.target === 0.075, JSON.stringify(started));
	check("the compiled Windows helper is launched instead of a shell", spawned[0]?.command === join("C:\\fake-plugin", "windows", "VoiceDuck.exe"), spawned[0]?.command);
	check("the helper receives the 0.15 factor", Array.isArray(spawned[0]?.args) && spawned[0].args[0] === "0.15", JSON.stringify(spawned[0]?.args));
	check("helper stdio is piped and hidden", spawned[0]?.options?.stdio?.join(",") === "pipe,pipe,pipe" && spawned[0]?.options?.windowsHide === true);
	const again = await controller.start();
	check("a second start while active reuses the same helper", again.ok === true && again.already === true && spawned.length === 1, JSON.stringify(again));
	check("status reports the active duck", controller.status().active === true && controller.status().original === 0.5, JSON.stringify(controller.status()));
	const stopped = await controller.stop();
	check("stop writes restore and closes stdin", spawned[0].child.written.includes("restore\n") && spawned[0].child.ended === true, JSON.stringify(spawned[0].child.written));
	check("stop waits for the helper to restore and exit", stopped.ok === true && stopped.restored === true && stopped.original === 0.5 && controller.status().active === false, JSON.stringify(stopped));
	const restarted = await controller.start();
	check("starting after a restore launches a fresh helper", restarted.ok === true && spawned.length === 2, String(spawned.length));
	await controller.stop();
}

console.log("DuckController: macOS helper protocol");
{
	const spawned = [];
	const controller = new DuckController({
		platform: "darwin",
		root: "/fake-plugin",
		verifyPaths: false,
		spawnImpl(command, args, options) {
			const child = completedChild({
				ready: [{ event: "ducked", original: 80, target: 12, changed: true }],
				restored: [{ event: "restored", original: 80 }]
			});
			spawned.push({ command, args, options, child });
			return child;
		}
	});
	const started = await controller.start();
	check("the macOS shell helper is launched through /bin/sh", spawned[0]?.command === "/bin/sh" && spawned[0]?.args?.[0] === join("/fake-plugin", "mac", "voice-duck.sh"), JSON.stringify(spawned[0]));
	check("the macOS helper receives the 0.15 factor", spawned[0]?.args?.[1] === "0.15", JSON.stringify(spawned[0]?.args));
	check("macOS integer volume is ducked from 80 to 12", started.ok === true && started.original === 80 && started.target === 12, JSON.stringify(started));
	const stopped = await controller.stop();
	check("the macOS helper restores the original integer volume", stopped.ok === true && stopped.restored === true && stopped.original === 80, JSON.stringify(stopped));
}

console.log("DuckController: serialization, already-muted and failures");
{
	const spawned = [];
	const controller = new DuckController({
		platform: "win32",
		root: "C:\\fake-plugin",
		verifyPaths: false,
		spawnImpl() {
			const child = completedChild({
				ready: [{ event: "ducked", original: 0.4, target: 0.06, changed: true }]
			});
			spawned.push(child);
			return child;
		}
	});
	const starting = controller.start();
	const stopping = controller.stop();
	const [startResult, stopResult] = await Promise.all([starting, stopping]);
	check("a stop queued immediately after start runs after it", startResult.ok === true && stopResult.ok === true && stopResult.restored === true, JSON.stringify({ startResult, stopResult }));
	check("only one helper was spawned for the racing pair", spawned.length === 1, String(spawned.length));
	check("stdin was ended with restore exactly once", spawned[0].written.filter((line) => line.includes("restore")).length === 1, JSON.stringify(spawned[0].written));
}
{
	const controller = new DuckController({
		platform: "win32",
		root: "C:\\fake-plugin",
		verifyPaths: false,
		spawnImpl() {
			const child = new FakeChild({});
			queueMicrotask(() => {
				child.emitLine({ event: "error", message: "GetDefaultAudioEndpoint failed" });
				setImmediate(() => child.emit("exit", 1, null));
			});
			return child;
		}
	});
	const result = await controller.start();
	check("a helper error is reported, not thrown into the route", result.ok === false && /GetDefaultAudioEndpoint failed/.test(result.error || ""), JSON.stringify(result));
	check("the failed helper is not left active", controller.status().active === false && /GetDefaultAudioEndpoint failed/.test(controller.status().lastError || ""), JSON.stringify(controller.status()));
	const stopped = await controller.stop();
	check("stopping an inactive duck is a safe no-op", stopped.ok === true && stopped.active === false && stopped.already === true, JSON.stringify(stopped));
}
{
	const controller = new DuckController({ platform: "linux", verifyPaths: false });
	const result = await controller.start();
	check("unsupported platforms fail gracefully", result.ok === false && /Windows and macOS/.test(result.error || ""), JSON.stringify(result));
}
{
	const spawned = [];
	const controller = new DuckController({
		platform: "win32",
		root: "C:\\fake-plugin",
		verifyPaths: false,
		spawnImpl() {
			const child = completedChild({
				ready: [{ event: "ducked", original: 0.3, target: 0.3, changed: false }]
			});
			spawned.push(child);
			return child;
		}
	});
	const started = await controller.start();
	check("an already muted or minimum-volume helper reports changed=false", started.ok === true && started.changed === false && started.target === started.original, JSON.stringify(started));
	await controller.stop();
	check("unchanged volume still shuts the helper down cleanly", spawned[0].ended === true);
}

/* ---------------------------------------------------------------- host routes */

const sandbox = mkdtempSync(join(tmpdir(), "dsh-voice-duck-"));
process.env.APPDATA = sandbox;
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
const { apply } = await import("../index.js");

let handler;
const calls = [];
const fakeDuck = {
	status() { return { active: false, supported: true, lastError: null, original: 0.5, target: 0.075 }; },
	async start(factor) { calls.push(["start", factor]); return { ok: true, active: true, original: 0.5, target: 0.075 }; },
	async stop() { calls.push(["stop"]); return { ok: true, active: false, restored: true, original: 0.5 }; }
};
apply({ effect(callback) { callback(); }, webServer: { register(route) { handler = route.handler; } } }, { duckController: fakeDuck });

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

console.log("host duck routes");
{
	const status = await route("GET", "/api/voice-input/duck/status");
	check("status is exposed", status.status === 200 && status.payload?.ok === true && status.payload.enabled === true && status.payload.supported === true, JSON.stringify(status.payload));
	const started = await route("POST", "/api/voice-input/duck/start");
	check("start calls the controller with the 15% factor", started.status === 200 && calls.some(([name, factor]) => name === "start" && factor === 0.15), JSON.stringify(calls));
	const stopped = await route("POST", "/api/voice-input/duck/stop");
	check("stop calls the controller and reports restoration", stopped.status === 200 && stopped.payload?.restored === true && calls.at(-1)?.[0] === "stop", JSON.stringify(stopped.payload));
	const disabled = await route("POST", "/api/voice-input/config", JSON.stringify({ duckOthers: false }));
	check("the ducking preference is saved on the host", disabled.status === 200 && disabled.payload?.config?.duckOthers === false, JSON.stringify(disabled.payload?.config?.duckOthers));
	const before = calls.length;
	const skipped = await route("POST", "/api/voice-input/duck/start");
	check("a disabled preference skips ducking entirely", skipped.status === 200 && skipped.payload?.skipped === true && calls.length === before, JSON.stringify(skipped.payload));
	await route("POST", "/api/voice-input/config", JSON.stringify({ duckOthers: true }));
	const enabled = await route("POST", "/api/voice-input/duck/start");
	check("turning the preference back on re-enables ducking", enabled.status === 200 && calls.at(-1)?.[0] === "start", JSON.stringify(enabled.payload));
	await route("POST", "/api/voice-input/duck/stop");
}

console.log(failures.length === 0 ? "\nAll checks passed." : `\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
