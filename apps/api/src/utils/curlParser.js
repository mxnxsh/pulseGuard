'use strict';

/**
 * cURL command parser.
 *
 * Accepts any shell-ish cURL snippet (bash, zsh, cmd, PowerShell copy-paste)
 * and returns a normalized monitor input: method, url, headers, body. The
 * tokenizer handles:
 *   - single and double quotes (POSIX style)
 *   - line continuations: backslash + newline, caret + newline (cmd),
 *     backtick + newline (PowerShell)
 *   - inline comments after '#' are NOT stripped — curl commands rarely
 *     contain them and stripping risks eating URL fragments
 *   - --option=value and --option value forms
 *   - -X / --request, -H / --header, -d / --data / --data-raw / --data-binary
 *     / --data-urlencode, --url, --json, -u / --user, --compressed
 *
 * It intentionally does NOT:
 *   - execute the command
 *   - follow -@ file references (that would be a filesystem escape)
 *   - support -F multipart form data (Phase 17 flows cover complex requests)
 *
 * Returns { method, url, headers, body } with headers lowercased by name.
 * Throws a plain Error with a short reason on malformed input.
 */

function parseCurl(raw) {
  if (typeof raw !== 'string') {
    throw new Error('curl command must be a string');
  }
  const cleaned = stripLineContinuations(raw).trim();
  if (!cleaned) throw new Error('curl command is empty');

  const tokens = tokenize(cleaned);
  if (tokens.length === 0) throw new Error('curl command is empty');

  // Allow the leading 'curl' token to be absent (some users paste just the args).
  let i = 0;
  if (tokens[0].toLowerCase() === 'curl') i = 1;

  const headers = {};
  const dataParts = [];
  let method = null;
  let url = null;
  let dataUrlencode = false;
  let jsonShortcut = false;
  let basicAuth = null;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.startsWith('-')) {
      // Bare positional: treat as URL if we don't have one yet.
      if (!url) url = tok;
      i += 1;
      continue;
    }

    const [flag, inlineValue] = splitFlag(tok);
    const consume = () => {
      if (inlineValue !== undefined) return inlineValue;
      i += 1;
      if (i >= tokens.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      return tokens[i];
    };

    switch (flag) {
      case 'X':
      case 'request':
        method = consume().toUpperCase();
        break;
      case 'H':
      case 'header': {
        const h = consume();
        const idx = h.indexOf(':');
        if (idx <= 0) throw new Error(`Malformed header: ${h}`);
        const name = h.slice(0, idx).trim();
        const value = h.slice(idx + 1).trim();
        if (name) headers[name.toLowerCase()] = value;
        break;
      }
      case 'url':
        url = consume();
        break;
      case 'u':
      case 'user':
        basicAuth = consume();
        break;
      case 'json': {
        const body = consume();
        dataParts.push(body);
        jsonShortcut = true;
        break;
      }
      case 'A':
      case 'user-agent':
        headers['user-agent'] = consume();
        break;
      case 'e':
      case 'referer':
        headers['referer'] = consume();
        break;
      case 'b':
      case 'cookie':
        headers['cookie'] = consume();
        break;
      case 'data-urlencode':
        dataParts.push(consume());
        dataUrlencode = true;
        break;
      // Short-opt forms + long data flags all collapse to appending to dataParts.
      case 'd':
      case 'data':
      case 'data-raw':
      case 'data-binary':
      case 'data-ascii':
        dataParts.push(consume());
        break;
      case 'compressed':
      case 'k':
      case 'insecure':
      case 'L':
      case 'location':
      case 'i':
      case 'include':
      case 's':
      case 'silent':
      case 'S':
      case 'show-error':
      case 'v':
      case 'verbose':
      case 'f':
      case 'fail':
      case 'g':
      case 'globoff':
      case 'o':
      case 'output':
      case 'O':
      case 'remote-name':
      case 'remote-header-name':
      case 'no-progress-meter':
        // Known switches we silently ignore. -o/-O/-A etc. with values are
        // handled above; the ones here are pure switches or accept an arg
        // we don't use, in which case the next token is swallowed harmlessly.
        if (flag === 'o' || flag === 'output') consume();
        break;
      default:
        // Unknown flag: if it's a long option without inline value, assume it
        // takes a value and swallow the next token so we don't misinterpret it
        // as a URL. If it's short-form combined (e.g. -sS), swallow nothing.
        if (flag.length > 1 && inlineValue === undefined) {
          i += 1; // best-effort swallow; may still mis-parse exotic flags
        }
    }
    i += 1;
  }

  if (!url) throw new Error('No URL found in curl command');

  // Body assembly. --data-urlencode encodes each piece as application/x-www-
  // form-urlencoded with name=value or just value handling.
  let body = null;
  if (dataParts.length > 0) {
    if (dataUrlencode && !jsonShortcut) {
      body = dataParts.map(encodeDataUrlencode).join('&');
      if (!headers['content-type']) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
    } else {
      body = dataParts.join('&');
      if (jsonShortcut && !headers['content-type']) {
        headers['content-type'] = 'application/json';
        headers['accept'] = headers['accept'] || 'application/json';
      }
    }
  }

  if (basicAuth && !headers['authorization']) {
    headers['authorization'] = `Basic ${Buffer.from(basicAuth).toString('base64')}`;
  }

  // Method inference: if there's a body and no explicit -X, default to POST.
  if (!method) method = body ? 'POST' : 'GET';

  return { method, url, headers, body };
}

function splitFlag(tok) {
  // Strip leading dashes.
  const noDashes = tok.replace(/^-+/, '');
  const eqIdx = noDashes.indexOf('=');
  if (eqIdx === -1) return [noDashes, undefined];
  return [noDashes.slice(0, eqIdx), noDashes.slice(eqIdx + 1)];
}

function stripLineContinuations(s) {
  // Normalize line endings, then collapse the three common continuation forms.
  return s
    .replace(/\r\n/g, '\n')
    .replace(/\\\n/g, ' ')
    .replace(/\^\n/g, ' ')
    .replace(/`\n/g, ' ');
}

/**
 * POSIX-ish shell tokenizer: splits on whitespace honoring single/double
 * quotes. Does NOT perform variable expansion. $VAR appears verbatim in the
 * output which is the correct behavior for monitor templating — the user can
 * replace it with a secret placeholder later.
 */
function tokenize(s) {
  const out = [];
  let buf = '';
  let quote = null; // "'" | '"' | null
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"') {
        // Escape sequences only in double quotes. \" \\ \n \t \$ -> literal;
        // other escapes keep the backslash.
        const next = s[i + 1];
        if (next === '"' || next === '\\' || next === '$') {
          buf += next;
          i += 2;
          continue;
        }
        if (next === 'n') {
          buf += '\n';
          i += 2;
          continue;
        }
        if (next === 't') {
          buf += '\t';
          i += 2;
          continue;
        }
        buf += ch;
      } else {
        buf += ch;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      // Outside quotes: backslash escapes the next character.
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  if (quote) {
    throw new Error(`Unterminated ${quote === "'" ? 'single' : 'double'} quote`);
  }
  if (buf) out.push(buf);
  return out;
}

function encodeDataUrlencode(piece) {
  // --data-urlencode "name=value" encodes value only; "value" encodes whole.
  const idx = piece.indexOf('=');
  if (idx === -1) return encodeURIComponent(piece);
  const name = piece.slice(0, idx);
  const value = piece.slice(idx + 1);
  return `${name}=${encodeURIComponent(value)}`;
}

module.exports = { parseCurl, tokenize };
