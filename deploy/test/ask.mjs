// Keeps asking every service through the gateway until it is told to stop, and counts the questions nobody answered. A refusal (401,
// 404) is an answer; a dropped connection or a 5xx is not. One thing is asked again once, as a browser and Caddy do it: a GET whose kept
// connection the gateway closed in the same moment, because it was reading its settings again.
const base = process.argv[2] ?? 'http://127.0.0.1:4140';
const questions = [
  ['GET', '/api/v2/app/bootstrap'], ['GET', '/api/v2/catalog/locations'], ['GET', '/api/v2/exams/feed'], ['POST', '/api/v2/practice/sessions'],
  ['GET', '/api/v2/me/progress'], ['GET', '/api/v2/ai/fleet/status'], ['GET', '/api/v2/billing/plans'], ['GET', '/api/v2/community/circles'],
];
let stop = false; let asked = 0; let again = 0; const failed = [];
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stop = true; });
await Promise.all(questions.map(async ([method, path]) => {
  while (!stop) {
    asked++;
    const ask = () => fetch(base + path, { method, ...(method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {}), signal: AbortSignal.timeout(10_000) });
    try {
      const r = await ask().catch((e) => { if (method !== 'GET' || e.cause?.code !== 'UND_ERR_SOCKET') throw e; again++; return ask(); });
      const text = await r.text();
      if (r.status >= 500) failed.push(`${new Date().toISOString().slice(11, 23)} ${method} ${path} ${r.status} ${text.slice(0, 80)}`);
    } catch (e) { failed.push(`${new Date().toISOString().slice(11, 23)} ${method} ${path} ${e.cause?.code ?? e.name}`); }
    await new Promise((r) => setTimeout(r, 40));
  }
}));
console.log(`${asked} questions, ${failed.length} without an answer, ${again} asked again`);
failed.slice(0, 20).forEach((f) => console.log(`  ${f}`));
process.exit(failed.length || again > 20 || asked < 500 ? 1 : 0);
