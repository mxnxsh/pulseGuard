'use strict';

const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');
const logger = require('../../utils/logger');

/**
 * Slack provider for notification deliveries.
 *
 * Posts an incoming-webhook payload to the configured URL. Slack's
 * incoming-webhook API returns 200 with body "ok" on success; anything else
 * is a transport-level failure and raised so the dispatcher retries.
 *
 * Contract matches emailProvider:
 *   send(payload) -> Promise<{ ok: true, providerResponse?: string }>
 *
 * Payload shape (built by the dispatcher):
 *   { webhookUrl, text, blocks?, incident: {...} }
 */

let overrideProvider = null;

function postJson(targetUrl, body, timeoutMs = 10_000) {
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

    const req = client.request(
      {
        method: 'POST',
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: `${parsed.pathname}${parsed.search || ''}`,
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'user-agent': 'PulseGuard-Notifier/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          // Cap read body at 2KB so a bad endpoint can't balloon memory.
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

const slackProvider = {
  name: 'slack',
  async send(payload) {
    const { webhookUrl, text, blocks } = payload;
    if (!webhookUrl) throw new Error('webhookUrl missing');
    const body = blocks ? { text, blocks } : { text };
    const res = await postJson(webhookUrl, body);
    logger.info('Slack notification posted', { status: res.status });
    return { ok: true, providerResponse: `slack:${res.status}` };
  },
};

function getProvider() {
  return overrideProvider || slackProvider;
}

function setProvider(p) {
  overrideProvider = p;
}

module.exports = { getProvider, setProvider, postJson };
