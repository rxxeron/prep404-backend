import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createAi, ollamaLlm } from './app.ts';

const rt = boot('ai', { port: 4146, poolMax: 4 });
const svc = createAi({ ...(rt as any), llm: ollamaLlm(process.env.AI_MODEL ?? 'qwen2.5:7b-instruct') });
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
onShutdown(async () => { await svc.app.close(); await rt.stop(); });
