import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createBattle } from './app.ts';

// Live matches are held in this process: run one instance per match shard behind sticky routing (see README).
const rt = boot('battle', { port: 4144, poolMax: 4 });
const svc = createBattle(rt as any);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
// planned shutdown: refuse new matches, let running ones finish (a match is at most ~3 minutes), then stop
onShutdown(async () => {
  svc.engine.draining = true;
  const until = Date.now() + Number(process.env.BATTLE_DRAIN_MS ?? 200_000);
  while (svc.engine.activeMatches > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  await svc.app.close(); await rt.stop();
});
