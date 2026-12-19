/**
 * Minimal .env loader (KEY=VALUE). Does not override already-set process.env.
 * Never logs values.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
export function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Load repo-root `.env` into process.env without clobbering existing keys.
 * @param {string} repoRoot
 */
export function loadRepoEnv(repoRoot) {
  const parsed = parseEnvFile(path.join(repoRoot, '.env'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] == null) {
      process.env[key] = value;
    }
  }
}

const SECRET_KEY_RE =
  /^(api[-_]?token|token|password|passwd|authorization|auth|secret|madek[-_]?token)$/i;

/**
 * Deep-clone JSON-like data and redact secret fields / token substrings.
 * @param {unknown} value
 * @param {string[]} [secrets]
 * @returns {unknown}
 */
export function redactSecrets(value, secrets = []) {
  const secretList = secrets.filter((s) => typeof s === 'string' && s.length > 0);
  const walk = (node) => {
    if (node == null) return node;
    if (typeof node === 'string') {
      let s = node;
      for (const secret of secretList) {
        if (secret && s.includes(secret)) s = s.split(secret).join('***redacted***');
      }
      if (/^(token|basic)\s+\S+/i.test(s)) return '***redacted***';
      return s;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (SECRET_KEY_RE.test(k)) {
          out[k] = v == null || v === '' ? v : '***redacted***';
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return node;
  };
  return walk(value);
}

/**
 * Replace every secret (and its `e2e:<secret>` Basic-auth base64) in plain text.
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactText(text, secrets = []) {
  const needles = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    needles.add(secret);
    // `e2e:` is the test client; the Electron main process uses an empty username.
    for (const user of ['e2e', '']) {
      needles.add(Buffer.from(`${user}:${secret}`).toString('base64'));
    }
  }
  let out = String(text);
  for (const needle of needles) out = out.split(needle).join('***redacted***');
  return out;
}

/**
 * Chunk-safe redactor for a text stream: holds back a tail as long as the
 * longest needle so a secret split across two `data` events is still replaced.
 * `push(chunk)` returns text safe to persist; `flush()` returns the remainder.
 * @param {() => string[]} getSecrets
 */
export function createStreamRedactor(getSecrets = currentSecrets) {
  let pending = '';
  const longestNeedle = () => {
    let max = 0;
    for (const secret of getSecrets()) {
      if (typeof secret !== 'string' || !secret) continue;
      max = Math.max(
        max,
        secret.length,
        Buffer.from(`e2e:${secret}`).toString('base64').length
      );
    }
    return max;
  };
  return {
    push(chunk) {
      const secrets = getSecrets();
      const text = redactText(pending + String(chunk), secrets);
      const keep = Math.max(0, longestNeedle() - 1);
      pending = keep ? text.slice(-keep) : '';
      return text.slice(0, text.length - pending.length);
    },
    flush() {
      const secrets = getSecrets();
      const out = redactText(pending, secrets);
      pending = '';
      return out;
    },
  };
}

export function currentSecrets() {
  return [
    process.env.MADEK_TOKEN,
    process.env.MADEK_JVM_PASSWORD,
  ].filter(Boolean);
}

/** `app.log`, rotated `app.log.1`, `*.txt`. */
export function isTextLogName(name) {
  return /\.(log|txt)(\.\d+)?$/.test(name);
}

/** Redact every text log directly inside `dir`, rewriting only changed files. */
export function scrubTextLogs(dir, secrets = currentSecrets()) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isTextLogName(name)) continue;
    const p = path.join(dir, name);
    try {
      const before = fs.readFileSync(p, 'utf8');
      const after = redactText(before, secrets);
      if (after !== before) fs.writeFileSync(p, after, 'utf8');
    } catch {
      /* file rotated or vanished */
    }
  }
}
