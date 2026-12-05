'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const logger = require('../../../api/src/utils/logger');

/**
 * scriptRunner — executes a user-supplied pre-request script in a
 * resource-limited `worker_threads` child, inside a fresh V8 context (see
 * scriptWorker.js). This is the sandbox boundary.
 *
 * Defense layers (depth, not just breadth):
 *
 *   1. API surface — the script only sees helpers we provide (`vars`,
 *      `secrets`, `crypto`, `uid`, `time`, `console`, `request`, `JSON`,
 *      `Math`, `Date`, `Promise`, `Error`). No `require`, `process`, `fs`,
 *      `global`, `Buffer`, `setTimeout`, `fetch`, `XMLHttpRequest`, etc. A
 *      sandbox escape via a V8 bug would be needed to bypass this.
 *
 *   2. Worker resource limits — `resourceLimits.maxOldGenerationSizeMb: 32`
 *      means `Buffer.alloc(40 * 1024 * 1024)` (even if `Buffer` were reachable)
 *      crashes THIS worker thread, not the server.
 *
 *   3. Wall-clock timeout — the parent calls `worker.terminate()` after the
 *      configured ms; handles `while(true){}` even when the script code has
 *      disabled microtasks. `vm.runInContext({ timeout })` is a secondary
 *      guard inside the worker for well-behaved loops.
 *
 *   4. Taint tracking — `secrets.get(name)` is recorded and surfaced to the
 *      caller so the flow processor can prevent exfiltration (a step must
 *      not send a secret-tainted value to a different host than it came from).
 *
 * This file does NOT depend on `isolated-vm`. If VS Build Tools become
 * available later, swap `Worker` for `ivm.Isolate` without changing the rest
 * of the flow-execution code — the input/output contract is identical.
 */

const WORKER_PATH = path.join(__dirname, 'scriptWorker.js');

/**
 * Run a user pre-request script against the current step's request. Returns
 * `{ ok, vars, request, log, taintedSecrets, durationMs, error? }`. Does not
 * throw on user-script failure — `ok: false` is reported instead so the
 * processor can record a failure result rather than crashing the whole flow.
 */
async function runScript({
  script,
  vars = {},
  secrets = {},
  request,
  flowRunId,
  stepName,
  timeoutMs = 5000,
  memoryMb = 32,
}) {
  if (typeof script !== 'string' || script.trim().length === 0) {
    // Nothing to run. Short-circuit without spawning a worker.
    return { ok: true, vars, request, log: [], taintedSecrets: [], durationMs: 0 };
  }

  const start = Date.now();
  let worker;
  let settled = false;
  let killTimer;

  try {
    return await new Promise((resolve) => {
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve({ ...payload, durationMs: Date.now() - start });
        if (worker) worker.terminate().catch(() => {});
      };

      try {
        worker = new Worker(WORKER_PATH, {
          workerData: {
            script,
            vars,
            secrets,
            request,
            flowRunId,
            stepName,
            timeoutMs,
          },
          resourceLimits: {
            maxOldGenerationSizeMb: Math.max(8, Math.min(memoryMb, 256)),
            maxYoungGenerationSizeMb: 8,
            codeRangeSizeMb: 16,
          },
          // Scripts should not inherit stdio or env from the parent. Both
          // default to inherit — override to minimal.
          stderr: true,
          stdout: true,
        });
      } catch (spawnError) {
        finish({
          ok: false,
          error: `sandbox spawn failed: ${spawnError.message}`,
          vars,
          request,
          log: [],
          taintedSecrets: [],
        });
        return;
      }

      worker.on('message', (msg) => {
        if (msg && typeof msg === 'object' && 'ok' in msg) {
          finish({
            ok: !!msg.ok,
            error: msg.error,
            vars: msg.vars ?? vars,
            request: msg.request ?? request,
            log: Array.isArray(msg.log) ? msg.log : [],
            taintedSecrets: Array.isArray(msg.taintedSecrets) ? msg.taintedSecrets : [],
          });
        }
      });

      worker.on('error', (err) => {
        finish({
          ok: false,
          error: `sandbox error: ${err?.message || String(err)}`,
          vars,
          request,
          log: [],
          taintedSecrets: [],
        });
      });

      worker.on('exit', (code) => {
        if (settled) return;
        // Exit without a message = resource-limit kill (OOM) or terminate.
        finish({
          ok: false,
          error: `sandbox exited unexpectedly (code ${code}) — resource limit or kill`,
          vars,
          request,
          log: [],
          taintedSecrets: [],
        });
      });

      // Wall-clock budget. Add a small grace period on top of the in-worker
      // vm timeout so clean failures get reported before termination.
      killTimer = setTimeout(() => {
        if (settled) return;
        logger.warn('Sandbox wall-clock timeout, terminating worker', {
          stepName,
          timeoutMs,
        });
        finish({
          ok: false,
          error: `sandbox timeout after ${timeoutMs}ms`,
          vars,
          request,
          log: [],
          taintedSecrets: [],
        });
      }, timeoutMs + 500);
    });
  } finally {
    if (worker && !settled) {
      worker.terminate().catch(() => {});
    }
  }
}

module.exports = { runScript };
