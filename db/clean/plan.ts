// Reads the exported questions (NDJSON on stdin, topics included) and writes the plan as NDJSON on stdout, counts on stderr.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { plan, type Row, type Topic } from './planner.ts';

const topics: Topic[] = [], rows: Row[] = [];
for await (const line of createInterface({ input: process.stdin })) {
  if (!line) continue;
  const r = JSON.parse(line); if (r.topic) topics.push(r.topic); else rows.push(r);
}
if (!topics.length || !rows.length) throw new Error('the export is empty');
topics.sort((a, b) => a.id - b.id);
const items = plan(rows, topics, (s) => createHash('sha256').update(s).digest('hex'));
const byId = new Map(rows.map((r) => [r.id, r])), counts: Record<string, [number, number, number]> = {};
const total = { clean: 0, review: 0, hide: 0 };
for (const p of items) {
  const r = byId.get(p.id)!, col = r.approvedVersion === null ? 2 : r.kind === 'mcq' || r.kind === 'cloze' ? 0 : 1;
  total[p.action]++;
  for (const k of [p.action.toUpperCase(), ...p.reasons.map((x) => `${p.action}: ${x}`)]) (counts[k] ??= [0, 0, 0])[col]++;
}
process.stdout.write(items.map((p) => JSON.stringify(p) + '\n').join(''));
const line = (k: string, v: (string | number)[]) => k.padEnd(28) + v.map((n) => String(n).padStart(12)).join('');
console.error([`questions read: ${rows.length} (a question can have several reasons)`, line('', ['served', 'other live', 'in review']),
  ...Object.entries(counts).sort().map(([k, v]) => line(k, v)), `plan total: ${total.clean}/${total.review}/${total.hide}`].join('\n'));
