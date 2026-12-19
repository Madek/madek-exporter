/**
 * Apply timothypratley/patchin 0.3.5 patches.
 * A patch is [discards additions] or [replacement] for a full swap.
 */

import { isSet, markSet } from './edn.mjs';

/** EDN value equality: unordered sets, ordered vectors, key-wise maps. */
export function ednEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (isSet(a) || isSet(b)) {
    return (
      isSet(a) &&
      isSet(b) &&
      a.length === b.length &&
      a.every((x) => b.some((y) => ednEqual(x, y)))
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => ednEqual(x, b[i]))
    );
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && ednEqual(a[k], b[k]))
  );
}

function unionMembers(a, b) {
  const out = [];
  for (const member of [...a, ...b]) {
    if (!out.some((x) => ednEqual(x, member))) out.push(member);
  }
  return markSet(out);
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(a, b) {
  if (isSet(a) && isSet(b)) {
    return unionMembers(a, b);
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) {
      out[k] = k in out ? deepMerge(out[k], v) : v;
    }
    return out;
  }
  return b;
}

function discardKey(m, k) {
  if (isSet(m)) {
    return markSet(m.filter((member) => !ednEqual(member, k)));
  }
  if (Array.isArray(m)) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) return m;
    return m.filter((_, i) => i !== idx);
  }
  if (isPlainObject(m)) {
    const out = { ...m };
    delete out[k];
    return out;
  }
  return m;
}

export function dissocIn(m, keys) {
  if (!keys.length) return m;
  const [k, ...rest] = keys;
  if (!rest.length) return discardKey(m, k);
  if (!isPlainObject(m) && !Array.isArray(m)) return m;
  const next = isPlainObject(m) ? m[k] : m[Number(k)];
  if (next == null) return m;
  const updated = dissocIn(next, rest);
  if (isPlainObject(m)) return { ...m, [k]: updated };
  const copy = m.slice();
  copy[Number(k)] = updated;
  return copy;
}

/** Mirrors patchin `paths`: sets list members, maps list key paths, else nil. */
function removePaths(remove) {
  if (isSet(remove)) return remove.map((k) => [k]);
  if (!isPlainObject(remove)) return null;
  const paths = [];
  for (const [k, v] of Object.entries(remove)) {
    for (const tail of removePaths(v) ?? [[]]) paths.push([k, ...tail]);
  }
  return paths;
}

export function strip(m, remove) {
  return (removePaths(remove) ?? []).reduce((acc, path) => dissocIn(acc, path), m);
}

/**
 * @param {unknown} m
 * @param {unknown} patchData
 */
export function applyPatch(m, patchData) {
  if (!Array.isArray(patchData)) {
    return deepMerge(m, patchData);
  }
  if (patchData.length === 1) {
    return patchData[0];
  }
  const [remove, add] = patchData;
  if (add == null || add === false) return remove;
  return deepMerge(strip(m, remove), add);
}
