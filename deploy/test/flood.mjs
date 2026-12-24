// 400 questions at once from one person: some are refused with a reason, and another person at the same address still gets answers.
const url = 'http://127.0.0.1:4140/api/v2/billing/plans'; const ask = (who) => fetch(url, { headers: { authorization: `Bearer ${who}` } });
await new Promise((r) => setTimeout(r, 4000));                       // the address has just been very busy
const flood = await Promise.all(Array.from({ length: 400 }, () => ask('one'))); const other = await ask('two');
const refused = flood.filter((r) => r.status === 429); const body = refused[0] && await refused[0].json();
console.log(`${refused.length} of 400 refused, the other person got ${other.status}`);
process.exit(refused.length > 100 && refused.length < 400 && body?.error === 'too_many_requests' && other.status !== 429 ? 0 : 1);
