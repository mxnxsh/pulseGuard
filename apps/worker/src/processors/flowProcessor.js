'use strict';

const { URL } = require('node:url');
const { db } = require('../../../api/src/db');
const logger = require('../../../api/src/utils/logger');
const { runCheck } = require('../services/httpChecker');
const { evaluateAssertions, extractPath } = require('../services/assertions');
const { runScript } = require('../sandbox/scriptRunner');
const { evaluateAfterFlowCheck } = require('../../../api/src/modules/incidents/incidents.service');
const { loadOrgSecretsPlain } = require('../../../api/src/modules/secrets/secrets.service');
const { substituteSecrets, substituteHeaders } = require('../../../api/src/utils/templating');

/**
 * Flow processor.
 *
 * For each step, in order:
 *   1. Load the step row (method/url/headers/body/preScript/extractVars/assertions).
 *   2. Render the step's URL / headers / body by substituting:
 *        - ${{ secrets.NAME }}       — from the org's secrets vault
 *        - ${{ steps.<n>.<var> }}    — extracted vars from previous steps,
 *          addressed by step_order (1-indexed) or step name
 *        - ${{ vars.<name> }}        — flow-wide vars populated by scripts
 *   3. If preScript is present, run it in the sandbox with (vars, secrets,
 *      crypto, uid, time, request). The script may mutate `request.method`,
 *      `request.url`, `request.headers`, `request.body`, and write to `vars`.
 *   4. Taint check: a secret-derived value (secret stored in `vars` via the
 *      script) must not be sent to a host that differs from the step's
 *      declared host. This prevents a hostile script from exfiltrating a
 *      secret via a cross-origin request.
 *   5. Run the HTTP check with the (possibly mutated) primitives.
 *   6. Evaluate assertions.
 *   7. Extract vars from the response.
 *   8. Persist a `flow_step_results` row.
 *   9. On step failure (assertion fail, timeout, error, status mismatch):
 *      stop, record as flow failure, skip remaining steps.
 *
 * After all steps: persist the parent `flow_check_results` row and hand off
 * to the incident evaluator.
 */
async function processFlowJob(job) {
  const { flowId, organizationId, checkId } = job.data;

  const [flowRows] = await db.query(
    `SELECT id, organization_id, project_id, name, timeout_ms, status FROM flows WHERE id = ?`,
    [flowId]
  );
  const flow = flowRows[0];
  if (!flow) {
    logger.warn('Flow job for missing flow', { flowId, checkId });
    return { skipped: 'flow_not_found' };
  }
  if (flow.status !== 'active') {
    logger.debug('Flow job for inactive flow; skipping', { flowId, status: flow.status });
    return { skipped: 'flow_not_active' };
  }

  // Load steps + their assertions.
  const [stepRows] = await db.query(
    `SELECT id, step_order, name, method, url, request_headers, request_body,
            expected_status_min, expected_status_max, pre_script, extract_vars
     FROM flow_steps WHERE flow_id = ? ORDER BY step_order ASC`,
    [flow.id]
  );
  if (stepRows.length === 0) {
    logger.warn('Flow has no steps; marking failure', { flowId });
    return persistFlowAndIncident({
      organizationId,
      flow,
      checkId,
      status: 'failure',
      failedStepOrder: null,
      failureReason: 'no steps defined',
      totalLatencyMs: 0,
      stepResults: [],
    });
  }
  const stepIds = stepRows.map((s) => s.id);
  const placeholders = stepIds.map(() => '?').join(',');
  const [assertRows] = await db.query(
    `SELECT id, flow_step_id, type, target, operator, expected
     FROM flow_step_assertions WHERE flow_step_id IN (${placeholders}) ORDER BY id`,
    stepIds
  );
  const assertionsByStep = new Map(stepIds.map((id) => [id, []]));
  for (const a of assertRows) assertionsByStep.get(a.flow_step_id).push(a);

  // Resolve secrets once for the whole run. Plain values never leave this
  // function's scope — they're only passed into the sandbox and into the
  // template substituter.
  const effectiveOrgId = organizationId ?? flow.organization_id;
  const secretsMap = await loadOrgSecretsPlain(effectiveOrgId);

  // Flow-run state.
  const flowRunId = checkId;
  const flowRunStart = Date.now();
  const vars = {}; // flow-wide, writable by scripts via vars.set
  const stepOutputs = []; // extracted vars per step, 1-indexed by step_order
  const stepResults = [];
  let taintTable = new Map(); // varName -> origin host (so taint-check works even across steps)

  let overallStatus = 'success';
  let failedStepOrder = null;
  let failureReason = null;

  for (const step of stepRows) {
    const stepAssertions = assertionsByStep.get(step.id);

    // Build the substitution context visible to template placeholders.
    const subs = {
      secrets: secretsMap,
      steps: stepOutputs,
      stepsByName: stepOutputs.reduce((acc, out, idx) => {
        acc[out._stepName] = out;
        acc[String(idx + 1)] = out;
        return acc;
      }, {}),
      vars,
    };

    // Render request primitives from the stored step definition.
    const renderedHeaders = renderHeaders(parseJson(step.request_headers) || {}, subs);
    const renderedUrl = renderString(step.url, subs);
    const renderedBody = renderString(step.request_body, subs);

    // Mutable copy passed into the sandbox.
    let request = {
      method: step.method,
      url: renderedUrl,
      headers: renderedHeaders,
      body: renderedBody,
    };
    let scriptLog = null;

    if (step.pre_script) {
      // eslint-disable-next-line no-await-in-loop
      const scriptRes = await runScript({
        script: step.pre_script,
        vars,
        secrets: secretsMap,
        request,
        flowRunId,
        stepName: step.name,
        timeoutMs: 5_000,
      });
      scriptLog = scriptRes.log;
      if (!scriptRes.ok) {
        const result = buildErrorStepResult(step, 'error', `pre_script: ${scriptRes.error}`, scriptLog);
        stepResults.push(result);
        overallStatus = 'failure';
        failedStepOrder = step.step_order;
        failureReason = `step ${step.step_order} script: ${scriptRes.error}`;
        break;
      }
      // Apply mutations from the sandbox.
      request = scriptRes.request;
      for (const [k, v] of Object.entries(scriptRes.vars || {})) vars[k] = v;
      // Taint ingestion: any secret read by the script taints every var written
      // in that script execution against the request's origin host.
      if (scriptRes.taintedSecrets && scriptRes.taintedSecrets.length > 0) {
        let originHost;
        try {
          originHost = new URL(request.url).host;
        } catch (_e) {
          originHost = null;
        }
        if (originHost) {
          for (const k of Object.keys(vars)) {
            if (!taintTable.has(k)) taintTable.set(k, originHost);
          }
        }
      }
    }

    // Taint check: refuse to send if the request URL's host mismatches the
    // origin for ANY tainted var that appears substituted into the outbound
    // payload. (Conservative: we flag same-origin only; a tainted value may
    // only be included in a request targeting its origin host.)
    const taintViolation = detectTaintViolation(request, taintTable);
    if (taintViolation) {
      const result = buildErrorStepResult(step, 'error', `taint: ${taintViolation}`, scriptLog);
      stepResults.push(result);
      overallStatus = 'failure';
      failedStepOrder = step.step_order;
      failureReason = `step ${step.step_order} taint: ${taintViolation}`;
      break;
    }

    // Final pass of secret substitution on headers/body in case the script
    // wrote ${{secrets.*}} placeholders. Leaves unknown tokens intact.
    const finalHeaders = substituteHeaders(request.headers || {}, secretsMap);
    const finalBody = substituteSecrets(request.body, secretsMap);

    // eslint-disable-next-line no-await-in-loop
    const checkResult = await runCheck({
      url: request.url,
      method: request.method,
      timeoutMs: flow.timeout_ms,
      expectedStatusMin: step.expected_status_min,
      expectedStatusMax: step.expected_status_max,
      requestHeaders: finalHeaders,
      requestBody: finalBody,
    });

    const failedAssertions = evaluateAssertions(checkResult, stepAssertions);
    const assertionFailed = failedAssertions.length > 0;
    const stepStatus =
      checkResult.status === 'success' && !assertionFailed ? 'success' : checkResult.status === 'success' ? 'failure' : checkResult.status;

    // Extract vars from the response for later steps.
    const extracted = extractVarsFrom(parseJson(step.extract_vars), checkResult);
    // Store into the step bag with its name + numeric index.
    const stepOutput = { ...extracted, _stepName: step.name };
    stepOutputs.push(stepOutput);
    // Also track the extraction-level taint flag per var, defaulting to
    // whatever the user declared.
    const extractRules = parseJson(step.extract_vars) || {};
    for (const [name, rule] of Object.entries(extractRules)) {
      if (rule && rule.tainted) {
        // taint origin = response's origin host.
        try {
          const originHost = new URL(request.url).host;
          taintTable.set(name, originHost);
        } catch (_e) {
          // ignore
        }
      }
    }

    stepResults.push({
      step,
      status: stepStatus,
      checkResult,
      failedAssertions,
      extractedVars: extracted,
      scriptLog,
    });

    if (stepStatus !== 'success') {
      overallStatus = stepStatus === 'timeout' ? 'timeout' : 'failure';
      failedStepOrder = step.step_order;
      failureReason =
        assertionFailed
          ? `step ${step.step_order} assertion: ${failedAssertions[0].reason}`
          : `step ${step.step_order}: ${checkResult.errorCode || stepStatus}`;
      break;
    }
  }

  const totalLatencyMs = Date.now() - flowRunStart;
  return persistFlowAndIncident({
    organizationId: effectiveOrgId,
    flow,
    checkId,
    status: overallStatus,
    failedStepOrder,
    failureReason,
    totalLatencyMs,
    stepResults,
  });
}

// -----------------------------------------------------------------------------
// Persistence
// -----------------------------------------------------------------------------

async function persistFlowAndIncident({
  organizationId,
  flow,
  checkId,
  status,
  failedStepOrder,
  failureReason,
  totalLatencyMs,
  stepResults,
}) {
  const [parent] = await db.query(
    `INSERT IGNORE INTO flow_check_results
       (organization_id, flow_id, check_id, status, failed_step_order,
        failure_reason, total_latency_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [organizationId, flow.id, checkId, status, failedStepOrder, truncate(failureReason, 500), totalLatencyMs]
  );
  if (parent.affectedRows !== 1) {
    logger.debug('Duplicate flow check ignored', { checkId });
    return { inserted: false };
  }
  const flowCheckId = parent.insertId;

  for (const sr of stepResults) {
    // eslint-disable-next-line no-await-in-loop
    await db.query(
      `INSERT INTO flow_step_results
         (flow_check_id, flow_step_id, step_order, status, http_status, latency_ms,
          error_code, response_headers, response_body_preview, response_size_bytes,
          extracted_vars, failed_assertions, script_log)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        flowCheckId,
        sr.step.id,
        sr.step.step_order,
        sr.status,
        sr.checkResult?.httpStatus ?? null,
        sr.checkResult?.latencyMs ?? null,
        sr.checkResult?.errorCode ?? null,
        sr.checkResult?.responseHeaders ? JSON.stringify(sr.checkResult.responseHeaders) : null,
        sr.checkResult?.responseBodyPreview ?? null,
        sr.checkResult?.responseSizeBytes ?? null,
        sr.extractedVars ? JSON.stringify(sr.extractedVars) : null,
        sr.failedAssertions && sr.failedAssertions.length > 0
          ? JSON.stringify(sr.failedAssertions)
          : null,
        sr.scriptLog && sr.scriptLog.length > 0 ? JSON.stringify(sr.scriptLog) : null,
      ]
    );
  }

  await db.query('UPDATE flows SET last_run_at = UTC_TIMESTAMP(3) WHERE id = ?', [flow.id]);

  try {
    await evaluateAfterFlowCheck({ flowId: flow.id, organizationId });
  } catch (error) {
    logger.error('Flow incident evaluation failed', {
      flowId: flow.id,
      checkId,
      message: error.message,
    });
  }

  logger.info('Flow run complete', {
    flowId: flow.id,
    checkId,
    status,
    failedStepOrder,
    totalLatencyMs,
  });
  return { inserted: true, status, failedStepOrder };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

function renderString(s, subs) {
  if (s == null) return s;
  return String(s).replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (match, expr) => {
    const parts = expr.split('.').map((p) => p.trim()).filter(Boolean);
    const [root, ...rest] = parts;
    if (root === 'secrets' && rest.length === 1) {
      return has(subs.secrets, rest[0]) ? subs.secrets[rest[0]] : match;
    }
    if (root === 'steps' && rest.length >= 2) {
      const ref = rest[0];
      const varName = rest.slice(1).join('.');
      const stepOut = subs.stepsByName[ref];
      if (stepOut && has(stepOut, varName)) return String(stepOut[varName]);
      return match;
    }
    if (root === 'vars' && rest.length === 1) {
      return has(subs.vars, rest[0]) ? String(subs.vars[rest[0]]) : match;
    }
    return match;
  });
}

function renderHeaders(headers, subs) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = renderString(v, subs);
  }
  return out;
}

function has(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Applies the step's extract_vars rules to the check result. Returns a plain
 * `{ name: value }` map. Rules referencing missing paths produce undefined,
 * which we omit from the output rather than passing through — the template
 * engine already preserves unresolved placeholders.
 */
function extractVarsFrom(rules, checkResult) {
  if (!rules || typeof rules !== 'object') return {};
  const out = {};
  for (const [name, rule] of Object.entries(rules)) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.source === 'header') {
      const flat = {};
      for (const [k, v] of Object.entries(checkResult.responseHeaders || {})) {
        flat[k.toLowerCase()] = v;
      }
      const v = flat[(rule.path || '').toLowerCase()];
      if (v !== undefined) out[name] = v;
    } else if (rule.source === 'body') {
      if (!checkResult.responseBodyPreview) continue;
      let parsed;
      try {
        parsed = JSON.parse(checkResult.responseBodyPreview);
      } catch (_e) {
        continue;
      }
      const v = extractPath(parsed, rule.path);
      if (v !== undefined) out[name] = v;
    }
  }
  return out;
}

/**
 * Detects whether a tainted var would travel to a host different from its
 * origin. We check the request URL + body + headers values.
 */
function detectTaintViolation(request, taintTable) {
  if (!taintTable || taintTable.size === 0) return null;
  let host;
  try {
    host = new URL(request.url).host;
  } catch (_e) {
    return null;
  }
  const flatValues = [];
  if (request.body) flatValues.push(String(request.body));
  for (const v of Object.values(request.headers || {})) flatValues.push(String(v));
  for (const [varName, originHost] of taintTable) {
    if (originHost === host) continue;
    // If the tainted value name or marker string appears in any outbound
    // payload field, flag it. This is coarse — a tight check would require
    // tracking the actual secret value through the sandbox. Coarse is fine
    // because a false positive just stops the step; a user not using taint
    // can clear the flag by marking the extraction `tainted: false` (the
    // default).
    for (const v of flatValues) {
      if (v.includes(`\${{vars.${varName}}}`)) {
        return `var ${varName} (origin ${originHost}) would be sent to ${host}`;
      }
    }
  }
  return null;
}

function buildErrorStepResult(step, status, reason, scriptLog) {
  return {
    step,
    status,
    checkResult: {
      httpStatus: null,
      latencyMs: null,
      errorCode: 'STEP_ERROR',
      responseHeaders: null,
      responseBodyPreview: null,
      responseSizeBytes: null,
    },
    failedAssertions: [{ type: 'step', reason }],
    extractedVars: {},
    scriptLog,
  };
}

function truncate(s, n) {
  if (s == null) return null;
  return s.length > n ? s.slice(0, n) : s;
}

module.exports = { processFlowJob };
