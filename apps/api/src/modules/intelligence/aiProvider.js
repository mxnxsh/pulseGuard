'use strict';

const { env } = require('../../config/env');
const logger = require('../../utils/logger');

/**
 * AI provider abstraction for root-cause suggestions.
 *
 * Contract:
 *   analyze({ incident, checks, assertions }) → Promise<Analysis>
 *     where Analysis = {
 *       provider: string,
 *       model: string,
 *       promptVersion: string,
 *       summary: string,
 *       hypotheses: [{ label, likelihood, reasoning }],
 *       evidenceRefs: string[],
 *       confidence: number,  // 0..1
 *     }
 *
 * The default `stub` provider is a deterministic heuristic analyzer — no
 * external API, no key. It inspects the structured signals we already have
 * (error codes, assertion failures, latency timing, cert expiry warnings)
 * and produces a reasonable explanation. This has two benefits:
 *
 *   1. The feature works offline and in tests.
 *   2. The actual LLM call, when added, becomes a drop-in replacement with
 *      the same output shape — downstream code doesn't change.
 *
 * To plug in a real LLM later, implement a provider that matches this shape
 * and register it under its name; the dispatch in `getProvider()` already
 * routes by env.AI_PROVIDER.
 */

let overrideProvider = null;

const STUB_PROMPT_VERSION = 'heuristic-v1';

/**
 * Heuristic / stub provider. Given the incident's recent check results and
 * failed assertions, pattern-matches against a curated set of common failure
 * modes:
 *
 *   - ENOTFOUND / EAI_AGAIN         → DNS resolution issue
 *   - ECONNREFUSED / ECONNRESET     → upstream down or dropping connections
 *   - TIMEOUT                       → slow upstream or network latency
 *   - CERT_* / cert_expires_at < now → TLS certificate problem
 *   - UNEXPECTED_STATUS             → status code regression
 *   - ASSERTION_FAILED              → semantic regression (body/header check)
 *   - SSRF_BLOCKED / BAD_URL        → configuration error on our side
 *   - mixed signals                 → fall through to a generic summary
 */
const stubProvider = {
  name: 'stub',
  model: 'heuristic',
  promptVersion: STUB_PROMPT_VERSION,
  async analyze({ incident, checks, assertions }) {
    const errorCounts = countBy(checks, (c) => c.error_code).filter((e) => e.key);
    const topError = errorCounts[0];
    const statuses = countBy(checks, (c) => c.status).map((e) => e.key);
    const anyCert = checks.find((c) => c.cert_expires_at && new Date(c.cert_expires_at).getTime() < Date.now());
    const assertionFailures = assertions.filter((a) => a.failed_assertions);

    const hypotheses = [];
    const evidenceRefs = [];

    if (topError?.key === 'ENOTFOUND' || topError?.key === 'EAI_AGAIN') {
      hypotheses.push({
        label: 'DNS resolution failure',
        likelihood: 'high',
        reasoning: `The checker could not resolve the target hostname (${topError.key} appeared in ${topError.count} of the last ${checks.length} checks). Verify the DNS record still exists and your DNS provider is healthy.`,
      });
      evidenceRefs.push(`error:${topError.key}`);
    }

    if (topError?.key === 'ECONNREFUSED') {
      hypotheses.push({
        label: 'Upstream process is down',
        likelihood: 'high',
        reasoning: `Connection refused on ${topError.count} of ${checks.length} recent checks. Check that the service is running and listening on the expected port.`,
      });
      evidenceRefs.push('error:ECONNREFUSED');
    }

    if (topError?.key === 'ECONNRESET') {
      hypotheses.push({
        label: 'Upstream dropping connections mid-flight',
        likelihood: 'medium',
        reasoning: `Connection reset on ${topError.count} of ${checks.length} checks. Could be a load balancer health-check flap, an overloaded backend, or a WAF rule rejecting the request.`,
      });
      evidenceRefs.push('error:ECONNRESET');
    }

    if (topError?.key === 'TIMEOUT' || statuses.includes('timeout')) {
      const timeoutCount = checks.filter((c) => c.status === 'timeout').length;
      hypotheses.push({
        label: 'Upstream latency exceeds the configured timeout',
        likelihood: 'medium',
        reasoning: `${timeoutCount} of ${checks.length} recent checks timed out. Either the upstream slowed down or the configured timeout is too tight for normal load.`,
      });
      evidenceRefs.push('status:timeout');
    }

    if (anyCert) {
      hypotheses.push({
        label: 'TLS certificate expired or expiring',
        likelihood: 'high',
        reasoning: `At least one recent check saw a certificate with valid_to ${anyCert.cert_expires_at}. If renewal is automated, confirm it's running; otherwise rotate manually.`,
      });
      evidenceRefs.push('cert:expired_or_near');
    }

    if (topError?.key === 'UNEXPECTED_STATUS') {
      const statusCodes = countBy(checks, (c) => c.http_status).filter((e) => e.key);
      const topStatus = statusCodes[0];
      hypotheses.push({
        label: 'HTTP status regression',
        likelihood: 'high',
        reasoning: `The server is responding (no network errors) but returning HTTP ${topStatus?.key || '?'} on ${topStatus?.count || checks.length} of the last ${checks.length} checks instead of the expected ${incident?.expected_status || '2xx'}. Likely a recent deploy regression, auth/licensing issue, or upstream dependency failure.`,
      });
      evidenceRefs.push(`http_status:${topStatus?.key}`);
    }

    if (assertionFailures.length > 0) {
      const flattened = flattenAssertionFailures(assertionFailures);
      hypotheses.push({
        label: 'Response assertion failing',
        likelihood: 'high',
        reasoning: `${flattened.length} assertion failure${flattened.length === 1 ? '' : 's'} on recent checks. Top failure: "${flattened[0]?.reason || 'unknown'}". The HTTP status may look healthy, but the response body or headers do not match expectations.`,
      });
      evidenceRefs.push('assertion:failed');
    }

    if (hypotheses.length === 0) {
      hypotheses.push({
        label: 'Insufficient signal to form a specific hypothesis',
        likelihood: 'low',
        reasoning: `The failing checks produced a mix of error codes (${errorCounts.map((e) => e.key).slice(0, 3).join(', ') || 'none specifically'}) without a dominant pattern. Inspect the Check Detail panel and server logs for the failing checks.`,
      });
      evidenceRefs.push('mixed_signals');
    }

    const summary = hypotheses.length === 1
      ? hypotheses[0].label
      : `Most likely: ${hypotheses[0].label}. (${hypotheses.length - 1} other hypothes${hypotheses.length - 1 === 1 ? 'is' : 'es'} below.)`;

    const confidence = hypotheses[0].likelihood === 'high'
      ? 0.8
      : hypotheses[0].likelihood === 'medium'
        ? 0.5
        : 0.2;

    return {
      provider: 'stub',
      model: 'heuristic',
      promptVersion: STUB_PROMPT_VERSION,
      summary,
      hypotheses,
      evidenceRefs,
      confidence,
    };
  },
};

function countBy(rows, keyFn) {
  const counts = new Map();
  for (const r of rows || []) {
    const k = keyFn(r);
    if (k == null || k === '') continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return Array.from(counts, ([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

function flattenAssertionFailures(rows) {
  const out = [];
  for (const r of rows) {
    const list = Array.isArray(r.failed_assertions) ? r.failed_assertions : safeJson(r.failed_assertions);
    if (Array.isArray(list)) out.push(...list);
  }
  return out;
}

function safeJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch (_e) {
    return null;
  }
}

/**
 * Returns the active provider. Order:
 *   1. Test override (setProvider).
 *   2. env.AI_PROVIDER (defaults to 'stub'; 'none' disables analysis).
 */
function getProvider() {
  if (overrideProvider) return overrideProvider;
  if (env.AI_PROVIDER === 'none') return null;
  // Only the stub provider is shipped in this release; future providers
  // (openai, anthropic, …) plug in here.
  return stubProvider;
}

/** Test hook. */
function setProvider(p) {
  overrideProvider = p;
  if (p) logger.debug('AI provider overridden for test', { name: p.name });
}

module.exports = { getProvider, setProvider, stubProvider };
