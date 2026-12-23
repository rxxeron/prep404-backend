import { ModelError } from '../harness.ts';
import type { Llm } from '../ports.ts';

/** Ollama-compatible /api/chat client (the lab-PC fleet). */
export const ollamaLlm = (model: string): Llm => async (node, turns, signal, ctx) => {
  const r = await fetch(new URL('/api/chat', node.baseUrl), { method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: turns, stream: false, options: { temperature: ctx?.temperature ?? 0.3, ...(ctx?.maxTokens ? { num_predict: ctx.maxTokens } : {}) } }) });
  if (!r.ok) throw new ModelError(`http_${r.status}`, `node ${node.id} returned ${r.status}`);
  const j: any = await r.json();
  return { text: String(j.message?.content ?? ''), model, inputTokens: j.prompt_eval_count, outputTokens: j.eval_count };
};
