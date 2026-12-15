import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createContent } from './app.ts';
import { seedCatalogIfEmpty } from './seed.ts';

const rt = boot('content', { port: 4142, poolMax: 6 });
const svc = createContent(rt);
await seedCatalogIfEmpty(rt.db, svc.app.log);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
// repeating exam schedules: make the coming days' exams every 30 minutes (off with EXAM_SCHEDULER_ENABLED=false)
const runSchedules = () => svc.generateSchedules().then((n) => { if (n) svc.app.log.info({ made: n }, 'scheduled exams made'); })
  .catch((err) => svc.app.log.error({ err }, 'exam scheduler pass failed'));
const schedTimer = process.env.EXAM_SCHEDULER_ENABLED === 'false' ? null : setInterval(runSchedules, 30 * 60_000);
if (schedTimer) void runSchedules();
onShutdown(async () => { if (schedTimer) clearInterval(schedTimer); await svc.app.close(); await rt.stop(); });
