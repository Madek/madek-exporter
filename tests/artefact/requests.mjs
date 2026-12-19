/**
 * Madek request-log helpers shared by the live artefact capture and analyzer.
 */

export const KEY_ALIASES = {
  status: ['status', ':status', 'statusCode', 'status_code'],
  body: ['body', ':body'],
  availability: ['availability', ':availability'],
  apiStatus: ['api-status', ':api-status', 'apiStatus', 'api_status'],
  entries: ['entries', ':entries'],
  download: ['download', ':download'],
  ok: ['ok', ':ok'],
  equal: ['equal?', ':equal?', 'equal', 'equal_'],
  errors: ['errors', ':errors'],
  kind: ['kind', ':kind'],
  url: ['url', ':url', 'uri', ':uri'],
  method: ['method', ':method'],
  ms: ['ms', ':ms'],
  at: ['at', ':at'],
  headers: ['headers', ':headers'],
  title: ['title', ':title'],
  entity: ['entity', ':entity'],
  items: ['items', ':items'],
  counts: ['counts', ':counts'],
  speakingUrl: ['speaking-url', ':speaking-url', 'speakingUrl', 'speaking_url'],
  finished: [
    'download-finished',
    ':download-finished',
    'download_finished',
    'downloadFinished',
  ],
  cancelled: [
    'download-cancelled',
    ':download-cancelled',
    'download_cancelled',
    'downloadCancelled',
  ],
  downloadError: ['download-error', ':download-error', 'download_error', 'downloadError'],
};

export function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

export function getField(obj, names) {
  if (obj == null || typeof obj !== 'object') return undefined;
  for (const name of names) {
    if (hasOwn(obj, name)) return obj[name];
  }
  return undefined;
}

export function normalizeToken(value) {
  if (value == null) return '';
  return String(value).trim().replace(/^:+/, '').toLowerCase();
}

export function parseHttpStatus(value) {
  if (value == null || value === '') return { kind: 'missing' };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { kind: 'code', code: value };
  }
  const raw = String(value).trim();
  if (!raw) return { kind: 'missing' };
  if (normalizeToken(raw) === 'err') return { kind: 'err', raw };
  if (/^\d+$/.test(raw)) return { kind: 'code', code: Number(raw) };
  return { kind: 'other', raw };
}

export function madekStatusFailed(status) {
  const parsed = parseHttpStatus(status);
  if (parsed.kind === 'missing' || parsed.kind === 'err') return true;
  if (parsed.kind === 'code') return parsed.code >= 400;
  return true;
}

export function pathOfUrl(url) {
  const raw = String(url || '');
  try {
    return new URL(raw, 'http://local.invalid').pathname || raw.split('?')[0];
  } catch {
    return raw.split('?')[0];
  }
}

export function apiFamily(url) {
  const pathname = pathOfUrl(url);
  if (/(^|\/)api-v2(\/|$)/.test(pathname)) return 'v2';
  if (/(^|\/)api(\/|$)/.test(pathname)) return 'v1';
  return null;
}

export function looksLikeMadekUrl(url) {
  return apiFamily(url) != null;
}

export function isMadekEntry(entry) {
  if (entry == null || typeof entry !== 'object') return false;
  const kind = getField(entry, KEY_ALIASES.kind);
  if (kind != null && kind !== '') {
    return normalizeToken(kind) === 'madek';
  }
  return looksLikeMadekUrl(getField(entry, KEY_ALIASES.url));
}

/** True when any Madek (/api, /api-v2) entry failed (ERR, missing, or >= 400). */
export function hasFailedMadekRequest(entries) {
  return (
    Array.isArray(entries) &&
    entries.some(
      (entry) =>
        isMadekEntry(entry) && madekStatusFailed(getField(entry, KEY_ALIASES.status))
    )
  );
}
