import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createAi, modalLlm, ollamaLlm } from './app.ts';

const rt = boot('ai', { port: 4146, poolMax: 4 });
const modalUrl = process.env.MODAL_API_URL?.trim();
const modal = modalUrl
  ? { baseUrl: modalUrl, warm: () => fetch(new URL('/health', modalUrl), { signal: AbortSignal.timeout(120_000) }).then((r) => { if (!r.ok) throw new Error(`health returned ${r.status}`); }), llm: modalLlm({ baseUrl: modalUrl, token: process.env.MODAL_API_TOKEN?.trim(), model: process.env.AI_MODEL ?? 'prep404-auto' }) }
  : undefined;
const thinkerUrl = process.env.MODAL_THINKER_URL?.trim();
const thinker = thinkerUrl ? { baseUrl: thinkerUrl, name: process.env.MODAL_THINKER_NAME?.trim() || 'Gemma 4 26B', llm: modalLlm({ baseUrl: thinkerUrl, token: process.env.MODAL_API_TOKEN?.trim() }) } : undefined;
const svc = createAi({ ...(rt as any), llm: ollamaLlm(process.env.AI_MODEL ?? 'qwen2.5:7b-instruct'), modal, thinker });
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
const stop = svc.mistakes.start();
onShutdown(async () => { stop(); await svc.app.close(); await rt.stop(); });
