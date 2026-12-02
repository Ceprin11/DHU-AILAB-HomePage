import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSubmissionStore } from '../server/recruit-submissions.js';

const applicant = { id: 'acc', name: '张三', student_id: 'A1001', grade: '大一', major: '计算机' };
const pdf = () => ({ originalname: 'report.pdf', buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(16)]) });

test('an administrator can record a forgotten paper choice, once, and it locks the student', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ailab-choice-'));
  try {
    const store = createSubmissionStore(root);
    const record = await store.registerChoice({ cohort: 'c', applicant, direction: 'ViT' });
    assert.equal(record.has_report, false);
    assert.equal(record.registered_by_admin, true);
    assert.equal(await store.lockedDirection('c', 'a1001'), 'ViT');
    const [own] = await store.listOwn('c', 'acc');
    assert.equal(own.registered_by_admin, true, 'the student sees it in their own history');

    await assert.rejects(store.registerChoice({ cohort: 'c', applicant, direction: 'CLIP' }), { status: 409 });
    const fields = { name: '张三', student_id: 'A1001', grade: '大一', major: '计算机', direction: 'CLIP', qq: '11111', wechat: '', email: '' };
    await assert.rejects(store.add({ cohort: 'c', fields, file: pdf(), applicantId: 'acc', lockDirection: true }), { status: 409 });
    const report = await store.add({ cohort: 'c', fields: { ...fields, direction: 'ViT' }, file: pdf(), applicantId: 'acc', lockDirection: true });
    assert.equal(report.version, 1);
    assert.equal(report.registered_by_admin, undefined);

    // a choice in another cohort is independent
    assert.equal((await store.registerChoice({ cohort: 'd', applicant, direction: 'CLIP' })).direction, 'CLIP');
    assert.equal(await store.remove(record.id), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('two administrators registering at the same time leave one record', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ailab-choice-'));
  try {
    const store = createSubmissionStore(root);
    const results = await Promise.allSettled(['ViT', 'CLIP'].map((direction) => store.registerChoice({ cohort: 'c', applicant, direction })));
    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
    assert.equal((await store.list('c')).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
