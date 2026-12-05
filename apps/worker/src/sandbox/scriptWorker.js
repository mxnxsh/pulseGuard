'use strict';

/**
 * Sandbox worker entrypoint. Run exclusively via `worker_threads.Worker` with
 * `resourceLimits.maxOldGenerationSizeMb` set — a bad script that OOMs here
 * kills only this worker thread, not the main worker process.
 *
 * The parent thread sends the job via workerData:
 *   { script, vars, secrets, request, flowRunId, timeoutMs, stepName }
 *
 * We execute the user script inside a FRESH V8 context created by `vm`. The
 * context's global has ONLY the explicitly-provided bindings — no `require`,
 * `process`, `global`, `Buffer`, `setImmediate`, `fetch`, `XMLHttpRequest`,
 * `WebSocket`, `clearTimeout`, or `__proto__` escapes available.
 *
 * On completion the worker posts back:
 *   { ok: true, vars, request, log, taintedSecrets }
 * or on failure:
 *   { ok: false, error: '<message>', log, taintedSecrets }
 */

const vm = require('node:vm');
const { parentPort, workerData } = require('node:worker_threads');
const { buildApi } = require('./scriptApi');

function send(message) {
  if (parentPort) parentPort.postMessage(message);
}

function main() {
  const {
    script,
    vars: initialVars,
    secrets: resolvedSecrets,
    request: initialRequest,
    flowRunId,
    stepName,
    timeoutMs,
  } = workerData || {};

  if (typeof script !== 'string') {
    send({ ok: false, error: 'script is required', log: [], taintedSecrets: [] });
    return;
  }

  // The vars/request objects are mutable inside the script; we read them back
  // from the sandbox context after execution to observe side effects.
  const vars = initialVars ? JSON.parse(JSON.stringify(initialVars)) : {};
  const secrets = resolvedSecrets && typeof resolvedSecrets === 'object' ? resolvedSecrets : {};

  const { api, getLog, getTaintedSecrets } = buildApi({
    vars,
    secrets,
    flowRunId: flowRunId || 'run',
  });

  // `request` lets the script read + mutate the outbound HTTP primitives.
  const request = {
    method: initialRequest?.method || 'GET',
    url: initialRequest?.url || '',
    headers: { ...(initialRequest?.headers || {}) },
    body: initialRequest?.body ?? null,
  };

  // Build the sandbox globals. We keep this list extremely tight: anything not
  // on this object is `undefined` to the script. JSON is provided for
  // convenience; Math + Date are needed for most real-world scripts.
  const sandbox = {
    JSON,
    Math,
    Date,
    Error,
    TypeError,
    RangeError,
    Promise, // scripts can be async, but we await the main expression below
    console: api.console,
    vars: api.vars,
    secrets: api.secrets,
    crypto: api.crypto,
    uid: api.uid,
    time: api.time,
    request,
    // Note: no `Buffer`, no `process`, no `require`, no `global`, no
    // `setTimeout`, no `fetch`. The script is pure compute + API surface.
  };

  const context = vm.createContext(sandbox, {
    name: `sandbox:${stepName || 'step'}`,
  });

  // Wrap the user script in an async IIFE so they can use await without a
  // top-level await pragma. Timeout here handles non-looping scripts; a
  // CPU-busy loop is handled by the parent calling worker.terminate().
  const wrapped = `(async () => { ${script}\n })()`;

  let userPromise;
  try {
    userPromise = vm.runInContext(wrapped, context, {
      timeout: Math.max(1, timeoutMs || 5000),
      displayErrors: false,
      breakOnSigint: false,
    });
  } catch (syncError) {
    send({
      ok: false,
      error: `Script error: ${truncate(syncError?.message || String(syncError), 500)}`,
      log: getLog(),
      taintedSecrets: getTaintedSecrets(),
    });
    return;
  }

  Promise.resolve(userPromise)
    .then(() => {
      send({
        ok: true,
        vars,
        request: {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: request.body,
        },
        log: getLog(),
        taintedSecrets: getTaintedSecrets(),
      });
    })
    .catch((error) => {
      send({
        ok: false,
        error: `Script error: ${truncate(error?.message || String(error), 500)}`,
        log: getLog(),
        taintedSecrets: getTaintedSecrets(),
      });
    });
}

function truncate(s, max) {
  if (!s) return '';
  return s.length > max ? s.slice(0, max) : s;
}

main();
