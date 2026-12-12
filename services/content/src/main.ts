import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createContent } from './app.ts';

const rt = boot('content', { port: 4142, poolMax: 6 });
const svc = createContent(rt);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
onShutdown(async () => { await svc.app.close(); await rt.stop(); });
