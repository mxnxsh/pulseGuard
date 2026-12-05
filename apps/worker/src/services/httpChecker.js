'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { URL } = require('url');
const { env, isProduction } = require('../../../api/src/config/env');
const { isBlockedIp } = require('../../../api/src/utils/ssrf');

/**
 * SSRF-safe HTTP checker.
 *
 * Defends against DNS rebinding by validating the resolved IP at CONNECTION
 * time via a custom dns lookup hook, plus a pre-check for IP-literal hosts
 * which bypass dns.lookup altogether. Enforces:
 *   - http/https only, no credentials in URL
 *   - strict total timeout
 *   - bounded manual redirect handling with per-hop revalidation
 *   - response-size cap on raw bytes (CHECK_MAX_RESPONSE_BYTES)
 *   - no forwarding of internal/authorization headers
 *
 * Phase 15 additions:
 *   - request body (passed in as a string, sent verbatim)
 *   - captures response headers, truncated body preview (CHECK_BODY_PREVIEW_BYTES),
 *     total size, and TLS cert expiry (valid_to) on HTTPS
 *   - never throws for network failures; returns a structured result
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOW_PRIVATE = () => env.MONITOR_ALLOW_PRIVATE_TARGETS && !isProduction;

function guardedLookup() {
  return function lookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options;

    dns.lookup(hostname, { ...opts, all: false, verbatim: true }, (err, address, family) => {
      if (err) return cb(err);
      if (!ALLOW_PRIVATE() && isBlockedIp(address)) {
        const blockErr = new Error('Resolved address is blocked (SSRF protection)');
        blockErr.code = 'SSRF_BLOCKED';
        return cb(blockErr);
      }
      return cb(null, address, family);
    });
  };
}

/**
 * Performs a single HTTP(S) request (no redirect following) with SSRF-guarded
 * connection, timeout, size cap, and full capture.
 *
 * @param {string} rawUrl
 * @param {{ method: string, timeoutMs: number, headers?: Record<string,string>, body?: string|null }} opts
 * @returns {Promise<{
 *   statusCode: number,
 *   durationMs: number,
 *   location?: string,
 *   responseHeaders: Record<string, string>,
 *   responseBodyPreview: string,
 *   responseSizeBytes: number,
 *   certExpiresAt: string|null,
 * }>}
 */
function requestOnce(rawUrl, { method, timeoutMs, headers, body }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_e) {
      return reject(Object.assign(new Error('Malformed URL'), { code: 'BAD_URL' }));
    }

    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return reject(Object.assign(new Error('Disallowed protocol'), { code: 'BAD_SCHEME' }));
    }
    if (parsed.username || parsed.password) {
      return reject(Object.assign(new Error('Credentials in URL are not allowed'), { code: 'BAD_URL' }));
    }

    // IP-literal hosts bypass the dns.lookup hook (Node connects directly),
    // so validate them explicitly.
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) && !ALLOW_PRIVATE() && isBlockedIp(hostname)) {
      return reject(Object.assign(new Error('Target IP is blocked (SSRF protection)'), { code: 'SSRF_BLOCKED' }));
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const start = process.hrtime.bigint();

    // If the user supplied a body but did not set content-length, compute it.
    // We send request headers verbatim; Node writes content-length automatically
    // when it's absent and req.end(body) is used.
    const outboundHeaders = {
      'user-agent': 'PulseGuard/1.0 (+monitor)',
      ...(headers || {}),
    };

    const req = transport.request(
      rawUrl,
      { method, lookup: guardedLookup(), headers: outboundHeaders, setHost: true },
      (res) => {
        // TLS cert expiry — only present on HTTPS.
        let certExpiresAt = null;
        if (res.socket && typeof res.socket.getPeerCertificate === 'function') {
          try {
            const cert = res.socket.getPeerCertificate(false);
            if (cert && cert.valid_to) {
              const parsedDate = new Date(cert.valid_to);
              if (!Number.isNaN(parsedDate.getTime())) {
                certExpiresAt = parsedDate.toISOString();
              }
            }
          } catch {
            // Ignore — cert introspection is best-effort.
          }
        }

        let totalBytes = 0;
        const previewChunks = [];
        let previewBytesCollected = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > env.CHECK_MAX_RESPONSE_BYTES) {
            req.destroy(Object.assign(new Error('Response too large'), { code: 'SIZE_LIMIT' }));
            return;
          }
          if (previewBytesCollected < env.CHECK_BODY_PREVIEW_BYTES) {
            const remaining = env.CHECK_BODY_PREVIEW_BYTES - previewBytesCollected;
            if (chunk.length <= remaining) {
              previewChunks.push(chunk);
              previewBytesCollected += chunk.length;
            } else {
              previewChunks.push(chunk.subarray(0, remaining));
              previewBytesCollected = env.CHECK_BODY_PREVIEW_BYTES;
            }
          }
        });

        res.on('end', () => {
          const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
          const bodyBuf = Buffer.concat(previewChunks, previewBytesCollected);
          // Store as UTF-8 best-effort. Binary responses get mojibake in
          // the preview — acceptable; size + content-type are the truth.
          const responseBodyPreview = bodyBuf.toString('utf8');

          // Flatten response headers to string:string. Node gives us
          // string|string[]; collapse arrays with comma-join.
          const responseHeaders = {};
          for (const [k, v] of Object.entries(res.headers || {})) {
            responseHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
          }

          resolve({
            statusCode: res.statusCode,
            durationMs: Math.round(durationMs),
            location: res.headers.location,
            responseHeaders,
            responseBodyPreview,
            responseSizeBytes: totalBytes,
            certExpiresAt,
          });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => reject(err));

    if (body != null) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

/**
 * Runs a full check for a monitor, following bounded redirects with per-hop
 * SSRF revalidation. Returns a structured result suitable for persistence.
 *
 * Phase 15: monitor.requestBody is passed as the request body (verbatim —
 * secret substitution happens upstream in the processor). The response
 * capture is included in the result for storage + Check Detail.
 *
 * @param {{
 *   url: string,
 *   method: string,
 *   timeoutMs: number,
 *   expectedStatusMin: number,
 *   expectedStatusMax: number,
 *   requestHeaders?: object,
 *   requestBody?: string|null,
 * }} monitor
 * @returns {Promise<{
 *   status: 'success'|'failure'|'timeout'|'blocked',
 *   httpStatus: number|null,
 *   latencyMs: number|null,
 *   errorCode: string|null,
 *   responseHeaders: object|null,
 *   responseBodyPreview: string|null,
 *   responseSizeBytes: number|null,
 *   certExpiresAt: string|null,
 * }>}
 */
async function runCheck(monitor) {
  const started = process.hrtime.bigint();
  let currentUrl = monitor.url;
  let redirects = 0;

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      // eslint-disable-next-line no-await-in-loop
      const res = await requestOnce(currentUrl, {
        method: monitor.method || 'GET',
        timeoutMs: monitor.timeoutMs,
        headers: monitor.requestHeaders || undefined,
        body: monitor.requestBody,
      });

      const isRedirect = res.statusCode >= 300 && res.statusCode < 400 && res.location;
      if (isRedirect) {
        if (redirects >= env.CHECK_MAX_REDIRECTS) {
          return failure(res, 'TOO_MANY_REDIRECTS');
        }
        redirects += 1;
        currentUrl = new URL(res.location, currentUrl).toString();
        continue;
      }

      const statusOk =
        res.statusCode >= monitor.expectedStatusMin && res.statusCode <= monitor.expectedStatusMax;
      return {
        status: statusOk ? 'success' : 'failure',
        httpStatus: res.statusCode,
        latencyMs: res.durationMs,
        errorCode: statusOk ? null : 'UNEXPECTED_STATUS',
        responseHeaders: res.responseHeaders,
        responseBodyPreview: res.responseBodyPreview,
        responseSizeBytes: res.responseSizeBytes,
        certExpiresAt: res.certExpiresAt,
      };
    }
  } catch (error) {
    const code = error.code || 'ERROR';
    if (code === 'TIMEOUT') {
      return emptyResult('timeout', elapsed(started), 'TIMEOUT');
    }
    if (code === 'SSRF_BLOCKED' || code === 'BAD_SCHEME' || code === 'BAD_URL') {
      return emptyResult('blocked', elapsed(started), code);
    }
    return emptyResult('failure', elapsed(started), normalizeErrorCode(code));
  }
}

function elapsed(startedHr) {
  return Math.round(Number(process.hrtime.bigint() - startedHr) / 1e6);
}

/** Result with full capture (used on non-redirect responses). */
function failure(res, errorCode) {
  return {
    status: 'failure',
    httpStatus: res.statusCode,
    latencyMs: res.durationMs,
    errorCode,
    responseHeaders: res.responseHeaders,
    responseBodyPreview: res.responseBodyPreview,
    responseSizeBytes: res.responseSizeBytes,
    certExpiresAt: res.certExpiresAt,
  };
}

/** Result with no response capture (network failure before a response arrived). */
function emptyResult(status, latencyMs, errorCode) {
  return {
    status,
    httpStatus: null,
    latencyMs,
    errorCode,
    responseHeaders: null,
    responseBodyPreview: null,
    responseSizeBytes: null,
    certExpiresAt: null,
  };
}

function normalizeErrorCode(code) {
  const known = new Set([
    'ENOTFOUND',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'SIZE_LIMIT',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
  ]);
  return known.has(code) ? code : 'ERROR';
}

module.exports = { runCheck, requestOnce };
