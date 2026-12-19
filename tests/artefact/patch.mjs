/**
 * Apply timothypratley/patchin 0.3.5 patches.
 * A patch is [discards additions] or [replacement] for a full swap.
 */

import { isSet, markSet } from './edn.mjs';

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(a, b) {
  if (isSet(a) && isSet(b)) {
    return markSet([...new Set([...a, ...b])]);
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
    return markSet(m.filter((member) => member !== k));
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

function removePaths(remove, prefix = []) {
  if (remove == null) return [];
  if (isPlainObject(remove)) {
    const paths = [];
    for (const [k, v] of Object.entries(remove)) {
      if (isPlainObject(v) || Array.isArray(v)) {
        const nested = removePaths(v, prefix.concat(k));
        if (nested.length) paths.push(...nested);
        else paths.push(prefix.concat(k));
      } else {
        paths.push(prefix.concat(k));
      }
    }
    return paths;
  }
  if (Array.isArray(remove)) {
    return remove.map((k) => prefix.concat(k));
  }
  return [];
}

export function strip(m, remove) {
  return removePaths(remove).reduce((acc, path) => dissocIn(acc, path), m);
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
  if (add === undefined) return remove;
  return deepMerge(strip(m, remove), add);
}
