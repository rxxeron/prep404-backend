import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createAssessment } from './app.ts';

const rt = boot('assessment', { port: 4143, poolMax: 8 });
const svc = createAssessment(rt as any);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
// after a deploy the exams' topic maps may be new or different; unchanged ones are not sent
void svc.sendMaps().then((sent) => svc.app.log.info({ sent }, 'exam maps checked')).catch((err) => svc.app.log.error({ err }, 'exam maps could not be sent'));

// The deadline sweep and shutdown don't depend on Redis; only the queue workers wait for its recovery.
let running = true;

// Redis may not be connected yet (offline queue is off so requests fail fast): retry until the queue is recovered.
while (running) { try { svc.app.log.info({ requeued: await svc.recover() }, 'grade queue recovered'); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
for (let w = 0; w < rt.env.DATABASE_POOL_MAX; w++) void (async () => {
  while (running) {
    try { if (!(await svc.workOnce())) await new Promise((r) => setTimeout(r, 50)); }
    catch (err) { svc.app.log.error({ err }, 'grader failed'); await new Promise((r) => setTimeout(r, 500)); }
  }
})();
// near-copies and held-back questions follow the bank: soon after a deploy, then once a day
const refreshPools = () => svc.refreshPools().then((pools) => svc.app.log.info({ pools }, 'question pools refreshed')).catch((err) => svc.app.log.error({ err }, 'question pools could not be refreshed'));
const firstPools = setTimeout(refreshPools, 60_000); const dailyPools = setInterval(refreshPools, 24 * 3_600_000);
const sweep = setInterval(() => svc.sweepOnce().catch((err) => svc.app.log.error({ err }, 'sweep failed')), 15_000);
onShutdown(async () => { running = false; clearInterval(sweep); clearTimeout(firstPools); clearInterval(dailyPools); await svc.app.close(); await rt.stop(); });
