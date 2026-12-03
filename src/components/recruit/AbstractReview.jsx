import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Download, Inbox, MousePointerClick, Search } from 'lucide-react';
import { api } from '@/api/client';
import { ContentLoading, EmptyState } from '@/components/ContentState';
import { SidebarLayout, SidebarLink } from '@/components/recruit/SidebarLayout';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { fieldOfDirection, formatBeijingTime, groupSubmissions, sectionSubmissionGroups } from '@/lib/recruit';
import { useAuth } from '@/lib/AuthContext';
import { cn } from '@/lib/utils';

const abstractsPath = (cohortId, id) => `/recruit/${encodeURIComponent(cohortId)}/abstracts${id ? `?version=${encodeURIComponent(id)}` : ''}`;
const groupLabel = direction => direction || '未选方向';
const versionLabel = record => record.pending ? '未提交' : `v${record.version}`;
const studentKey = row => String(row.student_id).toLowerCase();
// Use the existing paper roster, adding a display-only placeholder for students without abstracts.
const mergeRoster = (abstracts, submissions, directions) => {
  const roster = groupSubmissions(submissions, directions).people;
  const byStudent = new Map(roster.map(person => [person.key, person]));
  const submitted = new Set(abstracts.map(studentKey));
  return [
    ...abstracts.map(row => ({ ...row, direction: byStudent.get(studentKey(row))?.direction || row.direction || '' })),
    ...roster.filter(person => !submitted.has(person.key)).map(person => ({
      id: `pending-${person.key}`, student_id: person.student_id, name: person.name,
      grade: person.grade, major: person.major, direction: person.direction || '',
      pending: true, version: 0, created_at: person.latest.created_at,
    })),
  ];
};
const escapeCsv = value => `"${String(value ?? '').replace(/"/g, '""').replace(/^([=+\-@\t\r\n])/, "'$1")}"`;
const exportCsv = (cohortId, people) => {
  const header = ['方向', '姓名', '学号', '年级', '专业', '摘要状态', '版本数', '最近提交时间'];
  const lines = people.map(person => [person.direction, person.name, person.student_id, person.grade, person.major, person.latest.pending ? '未提交' : '已提交', person.latest.pending ? 0 : person.versions.length, person.latest.pending ? '' : formatBeijingTime(person.latest.created_at)]);
  const csv = '\uFEFF' + [header, ...lines].map(line => line.map(escapeCsv).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = `${cohortId}-摘要名单.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
};

export default function AbstractReview({ cohort }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [params] = useSearchParams();
  const abstractId = params.get('version');
  const [rows, setRows] = useState(null);
  const [roster, setRoster] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([api.abstracts.list(cohort.id), api.recruit.submissions(cohort.id)]).then(([value, submissions]) => { if (active) { setRows(value); setRoster(submissions); setError(''); } }).catch(err => { if (active) setError(err.message || '加载失败'); });
    return () => { active = false; };
  }, [cohort.id]);
  const grouped = useMemo(() => groupSubmissions(mergeRoster(rows || [], roster || [], cohort.submission.directions), cohort.submission.directions), [rows, roster, cohort.submission.directions]);
  const visibleGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return grouped.groups.map(group => ({ ...group, people: group.people.filter(person => [person.name, person.student_id, person.major, groupLabel(group.direction), fieldOfDirection(cohort.submission.groups, group.direction)].some(value => String(value ?? '').toLowerCase().includes(needle))) })).filter(group => group.people.length);
  }, [grouped, query, cohort.submission.groups]);
  const sections = useMemo(() => sectionSubmissionGroups(visibleGroups, cohort.submission.groups), [visibleGroups, cohort.submission.groups]);
  const person = grouped.people.find(item => item.versions.some(version => version.id === abstractId));
  const selected = person?.versions.find(version => version.id === abstractId);
  if (error) return <EmptyState title="摘要列表暂时无法加载" description={error} icon={Inbox} />;
  if (!rows || !roster) return <ContentLoading className="mt-8" />;
  const sidebar = (
    <div>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索姓名、学号、论文" aria-label="搜索同学" className="h-9 bg-card pl-9 text-sm" />
      </div>
      <p className="mb-4 mt-3 flex items-center justify-between text-xs text-muted-foreground">
        <span>共 {grouped.people.length} 人 · {rows.length} 份</span>
        {user?.role === 'admin' && <button type="button" onClick={() => exportCsv(cohort.id, grouped.people)} className="inline-flex items-center gap-1 font-medium text-primary hover:text-foreground"><Download size={12} aria-hidden="true" /> 导出名单</button>}
      </p>
      {visibleGroups.length === 0 && <p className="px-1 text-sm text-muted-foreground">没有符合条件的同学</p>}
      <nav aria-label="同学列表" className="space-y-6">
        {sections.map((section) => (
          <div key={section.name || 'rest'} className="space-y-4">
            {section.name && <h2 className="border-b border-border/75 pb-1 font-display text-sm font-bold tracking-[-0.01em] text-foreground">{section.name}</h2>}
            {section.groups.map((group) => (
              <section key={group.direction || 'none'} aria-label={groupLabel(group.direction)}>
                <h3 className="mb-1 flex items-center justify-between pr-2 font-mono-date text-[11px] font-medium tracking-[0.08em] text-muted-foreground">
                  <span>{groupLabel(group.direction)}</span><span>{group.people.length}</span>
                </h3>
                <ul className="space-y-0.5 border-l border-border/75">
                  {group.people.map((item) => (
                    <li key={item.key}>
                      <SidebarLink to={abstractsPath(cohort.id, item.latest.id)} active={item.key === person?.key}>
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="truncate">{item.name}<span className="ml-1.5 text-xs font-normal text-muted-foreground">{item.student_id}</span></span>
                          <span className="shrink-0 rounded bg-amber/25 px-1.5 text-[11px] font-semibold text-amber-foreground">{item.latest.pending ? '未提交' : item.versions.length > 1 ? versionLabel(item.latest) : '已提交'}</span>
                        </span>
                      </SidebarLink>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ))}
      </nav>
    </div>
  );

  const mobile = (
    <Select value={person?.key} onValueChange={(key) => navigate(abstractsPath(cohort.id, grouped.people.find((item) => item.key === key).latest.id))}>
      <SelectTrigger className="h-10 w-full bg-card" aria-label="选择同学"><SelectValue placeholder={`选择同学（共 ${grouped.people.length} 人）`} /></SelectTrigger>
      <SelectContent>
        {grouped.groups.map((group) => (
          <SelectGroup key={group.direction || 'none'}>
            <SelectLabel>{[fieldOfDirection(cohort.submission.groups, group.direction), groupLabel(group.direction)].filter(Boolean).join(' · ')}</SelectLabel>
            {group.people.map((item) => <SelectItem key={item.key} value={item.key}>{item.name} {item.student_id}</SelectItem>)}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );

  return <SidebarLayout sidebar={sidebar} mobile={mobile}>
    {!selected ? <div className="flex min-h-[18rem] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-secondary/20 px-6 text-center">
      <MousePointerClick size={22} strokeWidth={1.6} className="text-primary" aria-hidden="true" />
      <p className="text-sm text-muted-foreground">{abstractId ? '没有找到这份摘要。' : '从左侧选择一位同学，查看 TA 提交的摘要。'}</p>
    </div> : <article>
      <h1 className="font-display text-2xl font-bold tracking-[-0.02em] text-foreground sm:text-3xl">{person.name}<span className="ml-2 text-base font-normal text-muted-foreground">{person.student_id}</span></h1>
      <p className="mt-1.5 text-sm text-muted-foreground">{[groupLabel(person.direction), person.grade, person.major].filter(Boolean).join(' · ')}</p>
      {selected.pending ? <div className="mt-5 rounded-lg bg-secondary/40 px-4 py-2.5 text-sm text-muted-foreground">该同学尚未提交摘要。</div> : <>
      {person.versions.length > 1 && <nav aria-label="版本" className="mt-5 flex flex-wrap gap-2">
        {person.versions.map(version => <Link key={version.id} to={abstractsPath(cohort.id, version.id)} aria-current={version.id === selected.id ? 'page' : undefined} className={cn('rounded-lg border px-3 py-1.5 text-xs transition-colors', version.id === selected.id ? 'border-primary bg-accent/50 font-semibold text-primary' : 'border-border/75 bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground')}>{versionLabel(version)}{version.id === person.latest.id && '（最新）'} · {formatBeijingTime(version.created_at)}</Link>)}
      </nav>}
      <div className="mt-5 rounded-lg bg-secondary/40 px-4 py-2.5 text-xs text-muted-foreground">{formatBeijingTime(selected.created_at)} · {Array.from(selected.abstract).length} 字符</div>
      <p className="mt-5 whitespace-pre-wrap break-words rounded-xl border border-border/75 bg-card p-5 text-sm leading-relaxed">{selected.abstract}</p>
      </>}
    </article>}
  </SidebarLayout>;
}
