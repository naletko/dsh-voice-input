// System playback ducking for Voice Input.
//
// Both helpers lower the default playback volume to 15% for the duration of a
// recording and write the original value back when the host says "restore" or
// closes their stdin. Keeping them as child processes makes restore-on-exit a
// pipe-EOF operation, so a closed DSH or a lost host process does not leave the
// speakers quiet.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));

export const DUCK_FACTOR = 0.15;
export const DUCK_MAX_MS = 15 * 60 * 1000;

export class DuckController {
  constructor({
    platform = process.platform,
    root = here,
    spawnImpl = spawn,
    verifyPaths = true,
    factor = DUCK_FACTOR,
    maxMs = DUCK_MAX_MS,
    startTimeoutMs = 8000,
    stopTimeoutMs = 5000,
    logger = () => {}
  } = {}) {
    this.platform = platform;
    this.root = root;
    this.spawnImpl = spawnImpl;
    this.verifyPaths = verifyPaths;
    this.factor = factor;
    this.maxMs = maxMs;
    this.startTimeoutMs = startTimeoutMs;
    this.stopTimeoutMs = stopTimeoutMs;
    this.logger = logger;
    this.queue = Promise.resolve();
    this.state = null;
    this.lastError = null;
  }

  /** Serialize HTTP calls: a fast start->stop can never overtake itself. */
  _enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  start(factor = this.factor) {
    return this._enqueue(() => this._start(factor));
  }

  stop() {
    return this._enqueue(() => this._stop());
  }

  status() {
    return {
      active: this.state !== null,
      supported: this.platform === 'win32' || this.platform === 'darwin',
      lastError: this.lastError,
      ...(this.state ? this.state.info : {})
    };
  }

  _spawn(factor) {
    let command;
    let args;
    if (this.platform === 'win32') {
      command = path.join(this.root, 'windows', 'VoiceDuck.exe');
      args = [String(factor)];
      if (this.verifyPaths && !fs.existsSync(command)) {
        throw new Error('The Windows audio-ducking helper is missing: ' + command);
      }
    } else if (this.platform === 'darwin') {
      const script = path.join(this.root, 'mac', 'voice-duck.sh');
      if (this.verifyPaths && !fs.existsSync(script)) {
        throw new Error('The macOS audio-ducking helper is missing: ' + script);
      }
      command = '/bin/sh';
      args = [script, String(factor)];
    } else {
      throw new Error('Audio ducking is supported on Windows and macOS only');
    }
    const child = this.spawnImpl(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    if (!child || !child.stdout || !child.stdin) {
      throw new Error('The audio-ducking helper did not expose stdio pipes');
    }
    return child;
  }

  _waitReady(child) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch (e) {}
        finish(reject, new Error('The audio-ducking helper did not become ready in time'));
      }, this.startTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        let newline;
        while ((newline = stdout.indexOf('\n')) >= 0) {
          const line = stdout.slice(0, newline).trim();
          stdout = stdout.slice(newline + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch (e) { continue; }
          if (event.event === 'ducked') {
            finish(resolve, {
              original: event.original,
              target: event.target,
              changed: event.changed !== false
            });
          } else if (event.event === 'error') {
            finish(reject, new Error(event.message || 'The audio-ducking helper failed'));
          }
        }
      });
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          stderr = (stderr + chunk.toString()).slice(-2000);
        });
      }
      child.once('error', (error) => {
        finish(reject, new Error('Could not start the audio-ducking helper: ' + (error.message || String(error))));
      });
      child.once('exit', (code, signal) => {
        finish(reject, new Error(
          `The audio-ducking helper exited before it became ready (code ${code ?? 'null'}${signal ? ', ' + signal : ''})`
          + (stderr.trim() ? ': ' + stderr.trim() : '')
        ));
      });
    });
  }

  async _start(factor) {
    if (this.state !== null) {
      return { ok: true, active: true, already: true, ...this.state.info };
    }
    try {
      const child = this._spawn(factor);
      let info;
      try {
        info = await this._waitReady(child);
      } catch (error) {
        try { child.kill(); } catch (e) {}
        throw error;
      }
      const state = {
        child,
        info,
        stopping: false,
        exited: false,
        exitInfo: null,
        maxTimer: null,
        processExitHandler: null
      };
      this.state = state;
      this.lastError = null;
      child.once('exit', (code, signal) => {
        state.exited = true;
        state.exitInfo = { code, signal };
        if (state.maxTimer) { clearTimeout(state.maxTimer); state.maxTimer = null; }
        if (this.state === state) this.state = null;
        if (!state.stopping) {
          const detail = `code ${code ?? 'null'}${signal ? ', ' + signal : ''}`;
          this.lastError = 'The audio-ducking helper exited unexpectedly (' + detail + ')';
          this.logger(this.lastError);
        }
      });
      if (this.maxMs > 0) {
        state.maxTimer = setTimeout(() => { this.stop().catch(() => {}); }, this.maxMs);
        if (typeof state.maxTimer.unref === 'function') state.maxTimer.unref();
      }
      // Closing stdin on host exit is the second safety net in addition to the
      // helper's own restore trap/finally block.
      if (typeof process !== 'undefined' && typeof process.once === 'function') {
        state.processExitHandler = () => {
          try { child.stdin.end('restore\n'); } catch (e) {}
        };
        process.once('exit', state.processExitHandler);
      }
      this.logger(`started: original=${info.original} target=${info.target} changed=${info.changed}`);
      return { ok: true, active: true, ...info };
    } catch (error) {
      this.lastError = error.message || String(error);
      this.logger(`start failed: ${this.lastError}`);
      return { ok: false, active: false, error: this.lastError };
    }
  }

  async _stop() {
    const state = this.state;
    if (state === null) return { ok: true, active: false, already: true };
    state.stopping = true;
    if (state.maxTimer) { clearTimeout(state.maxTimer); state.maxTimer = null; }
    if (state.processExitHandler) {
      process.removeListener('exit', state.processExitHandler);
      state.processExitHandler = null;
    }
    try {
      state.child.stdin.write('restore\n');
      state.child.stdin.end();
    } catch (e) {}

    let timedOut = false;
    if (!state.exited) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { timedOut = true; try { state.child.kill(); } catch (e) {} resolve(); }, this.stopTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        state.child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (this.state === state) this.state = null;
    if (timedOut) {
      const error = 'The audio-ducking helper did not restore the volume in time';
      this.lastError = error;
      this.logger(error);
      return { ok: false, active: false, error };
    }
    const code = state.exitInfo ? state.exitInfo.code : null;
    if (code !== 0) {
      const error = 'The audio-ducking helper exited with code ' + code + ' while restoring';
      this.lastError = error;
      this.logger(error);
      return { ok: false, active: false, error };
    }
    this.lastError = null;
    this.logger(`restored: original=${state.info.original}`);
    return { ok: true, active: false, restored: true, original: state.info.original };
  }
}
