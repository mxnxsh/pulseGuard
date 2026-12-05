'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');
const logger = require('../../utils/logger');

/**
 * Generic HTTP webhook provider.
 *
 * Posts the incident payload as JSON. When `hmacSecret` is supplied, the
 * body is signed with HMAC-SHA256 and the hex digest is sent in the header
 * named by `hmacHeader` (default `X-PulseGuard-Signature`). The format is
 * `sha256=<hex>` so the receiver can forward-compat with future algorithms.
 *
 * Any non-2xx response is treated as transport failure and raised so the
 * dispatcher applies its normal retry backoff.
 */

let overrideProvider = null;

function postJsonSigned(targetUrl, body, { hmacSecret, hmacHeader, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_error) {
      reject(new Error('Invalid webhook URL'));
      return;
    }
    const client = parsed.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'content-type': 'application/json',
      'content-length': payload.length,
      'user-agent': 'PulseGuard-Notifier/1.0',
      'x-pulseguard-event': body?.event || 'notification',
    };
    if (hmacSecret) {
      const digest = crypto
        .createHmac('sha256', hmacSecret)
        .update(payload)
        .digest('hex');
      headers[(hmacHeader || 'X-PulseGuard-Signature').toLowerCase()] = `sha256=${digest}`;
    }

    const req = client.request(
      {
        method: 'POST',
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search || ''}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          if (chunks.length < 2048) chunks += c;
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300) {
            resolve({ status, body: chunks.slice(0, 256) });
          } else {
            reject(new Error(`HTTP ${status}: ${chunks.slice(0, 256)}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const webhookProvider = {
  name: 'webhook',
  async send(payload) {
    const { url, body, hmacSecret, hmacHeader } = payload;
    if (!url) throw new Error('url missing');
    const res = await postJsonSigned(url, body, { hmacSecret, hmacHeader });
    logger.info('Webhook notification posted', { status: res.status, signed: !!hmacSecret });
    return { ok: true, providerResponse: `webhook:${res.status}` };
  },
};

function getProvider() {
  return overrideProvider || webhookProvider;
}

function setProvider(p) {
  overrideProvider = p;
}

/** Computes the signature string for a given secret + payload. Exposed for tests + receivers. */
function sign(secret, payload) {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8'))
    .digest('hex');
  return `sha256=${digest}`;
}

module.exports = { getProvider, setProvider, sign, postJsonSigned };
