import React, { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { formatBeijingTime } from '@/lib/recruit';

export default function AbstractForm({ cohort, preview }) {
  const [mine, setMine] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    if (!preview) api.abstracts.mine(cohort.id).then(result => {
      if (active) { setMine(result); setDraft(result.records[0]?.abstract || ''); }
    }).catch(error => { if (active) setMessage(error.message); });
    return () => { active = false; };
  }, [cohort.id, preview]);
  const count = Array.from(draft).length;
  const open = Boolean(mine?.open) && !preview;
  async function submit(event) {
    event.preventDefault();
    if (!open || busy || !draft.trim() || count > 500) return;
    setBusy(true); setMessage('');
    try {
      const record = await api.abstracts.submit(cohort.id, draft);
      setMine(old => ({ ...old, records: [record, ...old.records] }));
      setMessage('摘要提交成功');
    } catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  }
  return <div className="space-y-6">
    <p className="text-sm text-muted-foreground">论文方向：{mine?.direction || '尚未登记论文方向'}（沿用原论文选择）</p>
    <form onSubmit={submit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="abstract">论文摘要 <span className="text-destructive">*</span></Label>
        <Textarea id="abstract" rows={8} value={draft} onChange={event => setDraft(event.target.value)} disabled={!open || busy} placeholder="请输入或粘贴论文摘要，不超过500字符" />
        <p className={`text-right text-xs ${count > 500 ? 'text-destructive' : 'text-muted-foreground'}`}>{count}/500 字符</p>
      </div>
      <Button type="submit" disabled={!open || busy || !draft.trim() || count > 500}>{busy ? '提交中…' : mine?.records.length ? '提交新版本' : '提交摘要'}</Button>
      {message && <p role="status" className="text-sm">{message}</p>}
      {mine && !open && <p className="text-sm text-muted-foreground">摘要提交已关闭，仍可查看历史版本。</p>}
    </form>
    <section className="space-y-3">
      <h2 className="font-display text-xl font-bold">我的摘要提交记录</h2>
      {!mine?.records.length && <p className="text-sm text-muted-foreground">暂无提交记录</p>}
      {mine?.records.map((record, index) => <details key={record.id} className="rounded-xl border border-border/75 bg-card/60 p-4">
        <summary className="cursor-pointer text-sm font-medium">版本 {record.version} {index === 0 ? '（最新）' : ''} · {formatBeijingTime(record.created_at)}</summary>
        <p className="mt-3 whitespace-pre-wrap break-words text-sm">{record.abstract}</p>
        {open && <Button type="button" variant="outline" size="sm" className="mt-3" disabled={busy} onClick={() => setDraft(record.abstract)}>编辑此版本</Button>}
      </details>)}
    </section>
  </div>;
}
