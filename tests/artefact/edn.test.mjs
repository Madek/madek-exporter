import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readEdn } from './edn.mjs';

test('namespace maps expand only unqualified keyword and symbol keys', () => {
  assert.deepEqual(
    readEdn('#:madek{:db 1 "string" 2 :other/key 3 :_/plain 4 symbol 5 other/sym 6 _/bare 7 42 8}'),
    { 'madek/db': 1, string: 2, 'other/key': 3, plain: 4, 'madek/symbol': 5,
      'other/sym': 6, bare: 7, 42: 8 }
  );
  assert.deepEqual(readEdn('#:madek{:db 1}'), readEdn('{:madek/db 1}'));
});

test('patches keep set semantics', async () => {
  const { applyPatch } = await import('./patch.mjs');
  const base = readEdn('{:tags #{"a" "b"}}');
  const patch = readEdn('[{:tags #{"a"}} {:tags #{"c"}}]');
  assert.deepEqual([...applyPatch(base, patch).tags].sort(), ['b', 'c']);
  assert.deepEqual(
    [...applyPatch(base, readEdn('{:tags #{"c"}}')).tags].sort(),
    ['a', 'b', 'c']
  );
});
