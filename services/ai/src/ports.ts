// What the tutor needs from the outside. The rules (harness.ts) and the asking (ask.ts) know only these; Modal, Ollama and Postgres
// sit behind them in adapters/, so any of them can be swapped without touching how the tutor behaves.
import type { HandoverDecision } from './telemetry.ts';

export interface ChatTurn { role: 'system' | 'user' | 'assistant'; content: string }
export interface LlmContext {
  persona?: 'tutor' | 'bhaiya_mentor' | 'generate_variants' | 'translate';
  socraticHintOnly?: boolean;
  turnCount?: number;
  subject?: string;
  maxTokens?: number;
  temperature?: number;
  /** One of the versions of the model by name; without it the model server chooses. */
  model?: string;
}
export interface Completion {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  adapter?: string;
  verificationPassed?: boolean;
  leakDetected?: boolean;
  handover?: Partial<HandoverDecision>;
}
export type Llm = (node: { id: string; baseUrl: string }, turns: ChatTurn[], signal: AbortSignal, ctx?: LlmContext) => Promise<Completion>;

/** A server that runs the model. `wake` is there only for one that sleeps when idle. */
export interface ModelServer { id: string; provider: 'modal' | 'fleet'; ask: (turns: ChatTurn[], signal: AbortSignal, ctx?: LlmContext) => Promise<Completion>; wake?: () => Promise<unknown> }
/** The spare servers, best first. `answered` marks one as healthy. */
export interface SpareServers { list: () => Promise<ModelServer[]>; answered: (id: string) => Promise<unknown> }
/** Where every call to the model is written down. */
export interface Journal { info: (entry: Record<string, unknown>, text: string) => void; warn: (entry: Record<string, unknown>, text: string) => void }
