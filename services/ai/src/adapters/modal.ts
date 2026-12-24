import { ModelError } from '../harness.ts';
import type { Llm } from '../ports.ts';
import type { HandoverDecision } from '../telemetry.ts';

/** Modal.com OpenAI-compatible Multi-LoRA client (rxxeron/prep404-ai). */
export const modalLlm = (opts: { baseUrl: string; token?: string; model?: string }): Llm => async (_node, turns, signal, ctx) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const r = await fetch(new URL('/v1/chat/completions', opts.baseUrl), {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      model: ctx?.model ?? opts.model ?? 'prep404-auto',
      messages: turns,
      temperature: ctx?.temperature ?? 0.3,
      ...(ctx?.maxTokens ? { max_tokens: ctx.maxTokens } : {}),
      persona: ctx?.persona ?? 'tutor',
      subject: ctx?.subject ?? '',
      socratic_hint_only: ctx?.socraticHintOnly ?? (ctx?.persona === 'tutor'),
      turn_count: ctx?.turnCount ?? 1,
    }),
  });
  if (!r.ok) throw new ModelError(`http_${r.status}`, `modal returned ${r.status}`);
  const j: any = await r.json();
  const text = String(j.choices?.[0]?.message?.content ?? '');
  const meta = j.prep404_meta ?? {};
  // these come with status 200 and an apology as the text; it is no answer, so the learner is not charged for it
  if (['timeout', 'runtime_error', 'empty_output'].includes(meta.error_kind)) throw new ModelError(`model_${meta.error_kind}`, `modal failed: ${meta.error_kind}`);
  const rawHandover = meta.handover;
  const handover: Partial<HandoverDecision> | undefined = rawHandover
    ? {
        recommended: Boolean(rawHandover.recommended),
        reason: rawHandover.reason,
        priority: rawHandover.priority,
        targetRoute: rawHandover.target_route === '/support' ? '/support' : '/mentors',
        prefillSummary: rawHandover.prefill_summary,
      }
    : undefined;
  return {
    text,
    model: String(j.model ?? opts.model ?? 'prep404-auto'),
    inputTokens: j.usage?.prompt_tokens,
    outputTokens: j.usage?.completion_tokens,
    adapter: typeof meta.adapter === 'string' ? meta.adapter : undefined,
    verificationPassed: 'error_kind' in meta ? meta.error_kind !== 'verification_failed' : undefined,
    leakDetected: typeof meta.leaked_answer === 'boolean' ? meta.leaked_answer : undefined,
    handover,
  };
};
