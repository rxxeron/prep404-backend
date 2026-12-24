// Loki behind the LogStore port. A search is one LogQL query; everything a person typed goes into it as a quoted string, never as syntax.
import type { LogEntry, LogLevel, LogSearch, LogStore } from '../../../../packages/platform/src/logs.ts';

const quoted = (v: string) => JSON.stringify(v);                               // Go and JSON agree on escapes
const literal = (v: string) => v.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

export function logQl(q: LogSearch): string {
  const any = (label: string, values: readonly string[]) => (values.length ? `, ${label}=~${quoted(values.map(literal).join('|'))}` : '');
  const fields = [...(q.events.length ? [`event=~${quoted(q.events.map(literal).join('|'))}`] : []), ...(q.userId ? [`userId=${quoted(q.userId)}`] : []), ...(q.requestId ? [`reqId=${quoted(q.requestId)}`] : [])];
  return `{job="prep404"${any('service', q.sources)}${any('level', q.levels)}}`
    + (q.text?.trim() ? ` |~ ${quoted(`(?i)${literal(q.text.trim())}`)}` : '')
    + (fields.length ? ` | json event="event", userId="userId", reqId="reqId" | ${fields.join(' | ')}` : '');
}

export function lokiStore(url: string, fetchImpl: typeof fetch = fetch): LogStore {
  return {
    async search(q) {
      const at = new URL('/loki/api/v1/query_range', url);
      const nanos = (d: Date) => `${d.getTime()}000000`;
      for (const [k, v] of Object.entries({ query: logQl(q), start: nanos(q.from), end: nanos(q.to), limit: String(q.limit), direction: 'backward' })) at.searchParams.set(k, v);
      const r = await fetchImpl(at, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`the log store answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
      const body: any = await r.json();
      const lines = (body.data?.result ?? []).flatMap((s: any) => s.values.map(([ns, line]: [string, string]) => ({ ns: BigInt(ns), line, labels: s.stream })));
      lines.sort((a: any, b: any) => (a.ns < b.ns ? 1 : a.ns > b.ns ? -1 : 0));
      return lines.slice(0, q.limit).map(toEntry);
    },
  };
}
function toEntry({ ns, line, labels }: { ns: bigint; line: string; labels: Record<string, string> }): LogEntry {
  let data: Record<string, unknown> = {};
  try { const v = JSON.parse(line); if (v && typeof v === 'object') data = v; } catch { data = { msg: line }; }
  const { msg, level, service, event, ...rest } = data as any;
  return { at: new Date(Number(ns / 1_000_000n)).toISOString(), source: labels.service ?? String(service ?? 'unknown'), level: (labels.level ?? level ?? 'info') as LogLevel,
    event: event ? String(event) : null, message: String(msg ?? ''), data: rest };
}
