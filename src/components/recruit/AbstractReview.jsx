import React, { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { formatBeijingTime } from '@/lib/recruit';

export default function AbstractReview({ cohort }) {
  const [records, setRecords] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.abstracts.list(cohort.id).then(value => { if (active) setRecords(value); }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [cohort.id]);
  const groups = new Map();
  for (const record of records || []) {
    if (!groups.has(record.applicant_id)) groups.set(record.applicant_id, []);
    groups.get(record.applicant_id).push(record);
  }
  return <section className="mt-8 space-y-4">
    <h1 className="font-display text-3xl font-bold">收到的摘要</h1>
    {error && <p role="alert">{error}</p>}
    {!records && !error && <p>加载中…</p>}
    {records && <p className="text-sm text-muted-foreground">{groups.size} 人 · {records.length} 个版本</p>}
    {[...groups.values()].map(versions => <article key={versions[0].applicant_id} className="rounded-xl border border-border/75 bg-card/60 p-5 space-y-3">
      <h2 className="font-semibold">{versions[0].name} · {versions[0].student_id} · {versions[0].direction || '未登记方向'}</h2>
      {versions.map((record, index) => <details key={record.id} open={index === 0} className="rounded-lg border border-border/75 p-3">
        <summary className="cursor-pointer text-sm">版本 {record.version} {index === 0 ? '（最新）' : ''} · {formatBeijingTime(record.created_at)}</summary>
        <p className="mt-3 whitespace-pre-wrap break-words text-sm">{record.abstract}</p>
      </details>)}
    </article>)}
  </section>;
}
