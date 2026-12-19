// Structured AI telemetry (logging, rolling error/failure rates) and human mentor handover evaluation.

export type HandoverReason =
  | 'none'
  | 'explicit_human_request'
  | 'safety_or_billing'
  | 'ai_runtime_error'
  | 'verification_failed'
  | 'repeated_confusion';

export interface HandoverDecision {
  recommended: boolean;
  reason: HandoverReason;
  priority: 'normal' | 'high' | 'urgent';
  targetRoute: '/mentors' | '/support';
  prefillSummary: string;
}

const HUMAN_REQUEST_PATTERNS: RegExp[] = [
  /\b(human|real\s+teacher|real\s+mentor|live\s+mentor|talk\s+to\s+(a\s+)?(person|human|mentor|teacher|support))\b/i,
  /(মানুষ|রিয়েল\s*মেন্টর|লাইভ\s*মেন্টর|স্যার|টিচারের\s*সাথে|ভাইয়ার\s*সাথে\s*সরাসরি|কথা\s*বলতে\s*চাই)/i,
];

const SAFETY_OR_BILLING_PATTERNS: RegExp[] = [
  /\b(suicide|self[\s-]?harm|kill\s+myself|depressed|panic\s+attack)\b/i,
  /\b(refund|bkash|nagad|payment\s+failed|charged\s+twice|trxid|transaction\s+id|account\s+blocked)\b/i,
  /(আত্মহত্যা|রিফান্ড|বিকাশ|নগদ|পেমেন্ট\s*সমস্যা|টাকা\s*কেটে\s*নিয়েছে)/i,
];

const CONFUSION_PATTERNS: RegExp[] = [
  /\b(still\s+(don'?t|do\s+not)\s+understand|confused|makes\s+no\s+sense|wrong\s+explanation|not\s+helping)\b/i,
  /(এখনো\s*বুঝিনি|বুঝতে\s*পারছি\s*না|ভুল\s*বলছ|হেল্প\s*হচ্ছে\s*না)/i,
];

export function evaluateHandover(opts: {
  userText: string;
  persona: string;
  turnCount?: number;
  runtimeError?: boolean;
  verificationPassed?: boolean;
  upstream?: Partial<HandoverDecision> | null;
}): HandoverDecision {
  if (opts.upstream && opts.upstream.recommended) {
    return {
      recommended: true,
      reason: (opts.upstream.reason as HandoverReason) ?? 'explicit_human_request',
      priority: opts.upstream.priority ?? 'normal',
      targetRoute: opts.upstream.targetRoute === '/support' ? '/support' : '/mentors',
      prefillSummary: String(opts.upstream.prefillSummary ?? '').slice(0, 240),
    };
  }

  const text = (opts.userText ?? '').trim();
  const snippet = text.slice(0, 140);

  if (SAFETY_OR_BILLING_PATTERNS.some((re) => re.test(text))) {
    return {
      recommended: true,
      reason: 'safety_or_billing',
      priority: 'urgent',
      targetRoute: '/support',
      prefillSummary: `Urgent learner escalation (${opts.persona}): ${snippet}`,
    };
  }

  if (HUMAN_REQUEST_PATTERNS.some((re) => re.test(text))) {
    return {
      recommended: true,
      reason: 'explicit_human_request',
      priority: 'high',
      targetRoute: '/mentors',
      prefillSummary: `Learner requested a human mentor (${opts.persona}): ${snippet}`,
    };
  }

  if (opts.runtimeError) {
    return {
      recommended: true,
      reason: 'ai_runtime_error',
      priority: 'high',
      targetRoute: '/mentors',
      prefillSummary: `AI tutor unavailable; handing over learner doubt (${opts.persona}): ${snippet}`,
    };
  }

  if (opts.verificationPassed === false) {
    return {
      recommended: true,
      reason: 'verification_failed',
      priority: 'normal',
      targetRoute: '/mentors',
      prefillSummary: `AI response flagged by verifier (${opts.persona}): ${snippet}`,
    };
  }

  if ((opts.turnCount ?? 1) >= 3 && CONFUSION_PATTERNS.some((re) => re.test(text))) {
    return {
      recommended: true,
      reason: 'repeated_confusion',
      priority: 'normal',
      targetRoute: '/mentors',
      prefillSummary: `Learner still stuck after ${opts.turnCount} turns (${opts.persona}): ${snippet}`,
    };
  }

  return {
    recommended: false,
    reason: 'none',
    priority: 'normal',
    targetRoute: '/mentors',
    prefillSummary: '',
  };
}

export interface AiRequestRecord {
  at: string;
  provider: 'modal' | 'fleet' | 'none';
  nodeId: string;
  persona: string;
  adapter: string;
  outcome: 'ok' | 'error' | 'verification_failed';
  errorCode: string;
  latencyMs: number;
  handoverRecommended: boolean;
  handoverReason: HandoverReason;
}

export interface AiMetricsSnapshot {
  windowSize: number;
  totalRequests: number;
  okCount: number;
  errorCount: number;
  failureCount: number;
  handoverCount: number;
  errorRate: number;
  failureRate: number;
  handoverRate: number;
  degraded: boolean;
  p50LatencyMs: number;
  p95LatencyMs: number;
  byProvider: Record<string, { requests: number; errorRate: number; failureRate: number }>;
  byPersona: Record<string, { requests: number; errorRate: number; failureRate: number }>;
  recentErrors: Array<{ at: string; provider: string; nodeId: string; errorCode: string; latencyMs: number }>;
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export class AiMetricsTracker {
  private readonly records: AiRequestRecord[] = [];
  private readonly maxWindow: number;

  constructor(maxWindow = 500) {
    this.maxWindow = maxWindow;
  }

  record(ev: AiRequestRecord) {
    this.records.push(ev);
    if (this.records.length > this.maxWindow) this.records.shift();
  }

  snapshot(): AiMetricsSnapshot {
    const total = this.records.length;
    if (!total) {
      return {
        windowSize: this.maxWindow,
        totalRequests: 0,
        okCount: 0,
        errorCount: 0,
        failureCount: 0,
        handoverCount: 0,
        errorRate: 0,
        failureRate: 0,
        handoverRate: 0,
        degraded: false,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        byProvider: {},
        byPersona: {},
        recentErrors: [],
      };
    }

    let okCount = 0;
    let errorCount = 0;
    let failureCount = 0;
    let handoverCount = 0;
    const latencies: number[] = [];
    const byProviderMap = new Map<string, { n: number; err: number; fail: number }>();
    const byPersonaMap = new Map<string, { n: number; err: number; fail: number }>();
    const recentErrors: Array<{ at: string; provider: string; nodeId: string; errorCode: string; latencyMs: number }> = [];

    for (const r of this.records) {
      const isErr = r.outcome === 'error';
      const isFail = r.outcome !== 'ok';
      if (!isFail) okCount++;
      if (isErr) errorCount++;
      if (isFail) failureCount++;
      if (r.handoverRecommended) handoverCount++;
      latencies.push(r.latencyMs);

      const p = byProviderMap.get(r.provider) ?? { n: 0, err: 0, fail: 0 };
      p.n++; if (isErr) p.err++; if (isFail) p.fail++;
      byProviderMap.set(r.provider, p);

      const per = byPersonaMap.get(r.persona) ?? { n: 0, err: 0, fail: 0 };
      per.n++; if (isErr) per.err++; if (isFail) per.fail++;
      byPersonaMap.set(r.persona, per);

      if (isErr) {
        recentErrors.push({ at: r.at, provider: r.provider, nodeId: r.nodeId, errorCode: r.errorCode, latencyMs: r.latencyMs });
      }
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor((latencies.length - 1) * 0.5)] ?? 0;
    const p95 = latencies[Math.floor((latencies.length - 1) * 0.95)] ?? 0;
    const errorRate = round4(errorCount / total);
    const failureRate = round4(failureCount / total);
    const handoverRate = round4(handoverCount / total);
    const degraded = total >= 5 && (errorRate >= 0.15 || failureRate >= 0.2);

    const byProvider: AiMetricsSnapshot['byProvider'] = {};
    for (const [k, v] of byProviderMap) {
      byProvider[k] = { requests: v.n, errorRate: round4(v.err / v.n), failureRate: round4(v.fail / v.n) };
    }
    const byPersona: AiMetricsSnapshot['byPersona'] = {};
    for (const [k, v] of byPersonaMap) {
      byPersona[k] = { requests: v.n, errorRate: round4(v.err / v.n), failureRate: round4(v.fail / v.n) };
    }

    return {
      windowSize: this.maxWindow,
      totalRequests: total,
      okCount,
      errorCount,
      failureCount,
      handoverCount,
      errorRate,
      failureRate,
      handoverRate,
      degraded,
      p50LatencyMs: Math.round(p50),
      p95LatencyMs: Math.round(p95),
      byProvider,
      byPersona,
      recentErrors: recentErrors.slice(-10),
    };
  }
}

export function toPrometheusText(snap: AiMetricsSnapshot): string {
  const lines = [
    '# HELP prep404_ai_requests_total Rolling window AI requests observed.',
    '# TYPE prep404_ai_requests_total gauge',
    `prep404_ai_requests_total ${snap.totalRequests}`,
    '# HELP prep404_ai_errors_total Rolling window AI runtime/provider errors.',
    '# TYPE prep404_ai_errors_total gauge',
    `prep404_ai_errors_total ${snap.errorCount}`,
    '# HELP prep404_ai_failures_total Rolling window AI failures (runtime errors + verifier failures).',
    '# TYPE prep404_ai_failures_total gauge',
    `prep404_ai_failures_total ${snap.failureCount}`,
    '# HELP prep404_ai_handovers_total Rolling window human mentor/support handovers.',
    '# TYPE prep404_ai_handovers_total gauge',
    `prep404_ai_handovers_total ${snap.handoverCount}`,
    '# HELP prep404_ai_error_rate Rolling AI runtime error rate (0..1).',
    '# TYPE prep404_ai_error_rate gauge',
    `prep404_ai_error_rate ${snap.errorRate}`,
    '# HELP prep404_ai_failure_rate Rolling AI total failure rate (0..1).',
    '# TYPE prep404_ai_failure_rate gauge',
    `prep404_ai_failure_rate ${snap.failureRate}`,
    '# HELP prep404_ai_handover_rate Rolling AI human handover rate (0..1).',
    '# TYPE prep404_ai_handover_rate gauge',
    `prep404_ai_handover_rate ${snap.handoverRate}`,
    '# HELP prep404_ai_latency_p50_ms Rolling AI p50 latency in milliseconds.',
    '# TYPE prep404_ai_latency_p50_ms gauge',
    `prep404_ai_latency_p50_ms ${snap.p50LatencyMs}`,
    '# HELP prep404_ai_latency_p95_ms Rolling AI p95 latency in milliseconds.',
    '# TYPE prep404_ai_latency_p95_ms gauge',
    `prep404_ai_latency_p95_ms ${snap.p95LatencyMs}`,
    '# HELP prep404_ai_degraded Whether AI error/failure rate crossed degraded threshold (1=yes, 0=no).',
    '# TYPE prep404_ai_degraded gauge',
    `prep404_ai_degraded ${snap.degraded ? 1 : 0}`,
  ];
  return `${lines.join('\n')}\n`;
}
