import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const ABSTRACT_COHORT = '2026-fall';
export const ABSTRACT_DEADLINE = '2026-12-08T23:59:00+08:00';
export const abstractOpen = (cohort, now = Date.now()) => cohort?.id === ABSTRACT_COHORT && cohort.status === 'current' && now < Date.parse(ABSTRACT_DEADLINE);
export function validateAbstract(value) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 500) {
    throw Object.assign(new Error('请输入1至500字符的摘要'), { status: 400 });
  }
  return value.trim();
}
export function createAbstractStore(dataDirectory) {
  const directory = path.join(dataDirectory, 'recruit-abstracts');
  const index = path.join(directory, 'index.json');
  let queue = Promise.resolve();
  async function read() {
    try { return JSON.parse(await readFile(index, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  return {
    async list(cohort, applicantId = null) {
      return (await read()).filter(r => r.cohort === cohort && (applicantId === null || r.applicant_id === applicantId)).reverse();
    },
    add(cohort, applicant, value) {
      const task = queue.then(async () => {
        if (!abstractOpen(cohort)) throw Object.assign(new Error('摘要提交已关闭'), { status: 403 });
        const abstract = validateAbstract(value);
        const records = await read();
        const version = records.filter(r => r.cohort === cohort.id && r.applicant_id === applicant.id).length + 1;
        const record = { id: randomUUID(), cohort: cohort.id, applicant_id: applicant.id, name: applicant.name, student_id: applicant.student_id, grade: applicant.grade, major: applicant.major, abstract, version, created_at: new Date().toISOString() };
        await mkdir(directory, { recursive: true });
        const temporary = `${index}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify([...records, record], null, 2));
        await rename(temporary, index);
        return record;
      });
      queue = task.catch(() => {});
      return task;
    },
  };
}
