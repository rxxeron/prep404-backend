import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createCommunity } from './app.ts';

const rt = boot('community', { port: 4148, poolMax: 4 });
const svc = createCommunity(rt as any);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
onShutdown(async () => { await svc.app.close(); await rt.stop(); });
