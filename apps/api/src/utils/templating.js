'use strict';

/**
 * Resolves `${{secrets.NAME}}` placeholders in a string using a provided
 * name→value map. Unknown names remain untouched — the request fires with
 * the literal placeholder, which the target server will reject as an auth
 * failure. That's deliberate: silently dropping the header would hide the
 * misconfiguration, while leaving it in produces a loud, diagnosable error.
 *
 * Secret NAMEs are limited to A-Z0-9_ by the secrets validator, so the regex
 * doesn't need to handle anything fancier.
 *
 * @param {string|null|undefined} input
 * @param {Record<string, string>} secrets
 * @returns {string|null|undefined} same shape as input (null stays null)
 */
function substituteSecrets(input, secrets) {
  if (input == null) return input;
  if (typeof input !== 'string') return input;
  return input.replace(/\$\{\{\s*secrets\.([A-Z][A-Z0-9_]{0,63})\s*\}\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(secrets, name) ? secrets[name] : match
  );
}

/**
 * Applies substituteSecrets across every value of a headers object.
 * Header names themselves are never substituted.
 * @param {Record<string, string>|null|undefined} headers
 * @param {Record<string, string>} secrets
 */
function substituteHeaders(headers, secrets) {
  if (!headers || typeof headers !== 'object') return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = typeof v === 'string' ? substituteSecrets(v, secrets) : v;
  }
  return out;
}

module.exports = { substituteSecrets, substituteHeaders };
