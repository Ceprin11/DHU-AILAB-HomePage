import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAbstractStore, validateAbstract, abstractOpen } from '../server/recruit-abstracts.js';
const cohort = { id: '2026-fall', status: 'current' };
test('abstract validation and Beijing deadline', () => {
  assert.equal(validateAbstract('中'.repeat(500)).length, 500);
  assert.throws(() => validateAbstract('中'.repeat(501)));
  assert.throws(() => validateAbstract('   '));
  assert.equal(abstractOpen(cohort, Date.parse('2026-12-08T23:58:59+08:00')), true);
  assert.equal(abstractOpen(cohort, Date.parse('2026-12-08T23:59:00+08:00')), false);
  assert.equal(abstractOpen({...cohort, status:'draft'}, 0), false);
});
test('concurrent versions, ownership and persistence', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-03T00:00:00Z'));
  const dir = await mkdtemp(path.join(tmpdir(), 'abstract-test-'));
  try {
    const store = createAbstractStore(dir);
    const a = { id: 'a', name: 'Test A' }, b = { id: 'b', name: 'Test B' };
    await Promise.all([store.add(cohort,a,'first'),store.add(cohort,a,'second'),store.add(cohort,b,'other')]);
    const own = await createAbstractStore(dir).list(cohort.id,'a');
    assert.deepEqual(own.map(r => [r.version,r.abstract]), [[2,'second'],[1,'first']]);
    assert.equal((await store.list(cohort.id)).length,3);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
