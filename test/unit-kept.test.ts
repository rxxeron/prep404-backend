import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kept } from '../packages/platform/src/kept.ts';
const tick = () => new Promise((r) => setTimeout(r, 5));
test('one hundred visitors at once cost one question to the database, and later ones never wait', async () => {
  let made = 0, clock = 0, fail = false; const get = kept(async () => { made++; await tick(); if (fail) throw new Error('no'); return made; }, 1000, () => clock);
  assert.deepEqual(new Set(await Promise.all(Array.from({ length: 100 }, get))), new Set([1])); assert.equal(made, 1);
  clock = 2000; assert.equal(await get(), 1, 'the old answer at once'); await tick(); await tick(); assert.equal(await get(), 2, 'the new one next time');
  clock = 4000; fail = true; assert.equal(await get(), 2); await tick(); await tick(); assert.equal(await get(), 2, 'a failure keeps the old answer');
});
test('a first try that fails is told and tried again', async () => {
  let n = 0; const get = kept(async () => { if (!n++) throw new Error('down'); return 'ok'; }, 1000); await assert.rejects(get(), /down/); assert.equal(await get(), 'ok');
});
