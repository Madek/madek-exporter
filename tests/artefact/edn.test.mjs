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

test('patch removal follows patchin: nil add keeps remove, vectors drop the key, {} removes nothing', async () => {
  const { applyPatch } = await import('./patch.mjs');
  const base = readEdn('{:a 1 :b [1 2] :c {:d 1} :tags #{"a" "b"}}');
  assert.deepEqual(
    [...applyPatch(base, readEdn('[{:tags #{"a"}} nil]')).tags],
    ['a']
  );
  const dropped = applyPatch(base, readEdn('[{:b [0]} {:z 1}]'));
  assert.equal('b' in dropped, false);
  assert.equal(dropped.z, 1);
  const kept = applyPatch(base, readEdn('[{:c {}} {:z 1}]'));
  assert.deepEqual(kept.c, { d: 1 });
});

test('set patches compare members structurally (maps, vectors, nested sets)', async () => {
  const { applyPatch, ednEqual } = await import('./patch.mjs');
  const base = readEdn('{:tags #{{:id 1} [1 2] #{1 2} "a"}}');
  const removed = applyPatch(base, readEdn('[{:tags #{{:id 1} [1 2] #{2 1}}} {:z 1}]'));
  assert.deepEqual([...removed.tags], ['a']);
  const merged = applyPatch(base, readEdn('{:tags #{{:id 1} [1 2] #{2 1} {:id 2}}}'));
  assert.equal(merged.tags.length, 5);
  assert.equal(ednEqual(readEdn('{:a [1 #{1 2}]}'), readEdn('{:a [1 #{2 1}]}')), true);
  assert.equal(ednEqual(readEdn('[1 2]'), readEdn('[2 1]')), false);
});
