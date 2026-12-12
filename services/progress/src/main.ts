import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createProgress } from './app.ts';

const rt = boot('progress', { port: 4145, poolMax: 8 });
const svc = createProgress(rt as any);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });

// weekly league close: Sunday 00:00 Asia/Dhaka (advisory lock makes concurrent instances safe)
// every tick (and at start) closes every ended week still open, so a week missed during downtime is still closed
const closeDue = () => svc.closeOverdue().catch((err) => svc.app.log.error({ err }, 'league close failed'));
void closeDue();
const tick = setInterval(closeDue, 10 * 60_000);
// goal reminders: checked every minute (the dedupe key makes overlapping instances and ticks send one per day)
const remind = setInterval(() => { svc.sendReminders().catch((err) => svc.app.log.error({ err }, 'reminders failed')); }, 60_000);
onShutdown(async () => { clearInterval(tick); clearInterval(remind); await svc.app.close(); await rt.stop(); });
