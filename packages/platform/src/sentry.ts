import * as Sentry from '@sentry/node';

let initialized = false;

export function initSentry(service: string): void {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn || initialized) return;
  initialized = true;
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || 'production',
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.2),
    initialScope: {
      tags: { service },
    },
  });
}

export function captureUnhandled(
  err: unknown,
  ctx: { service: string; requestId?: string; path?: string; userId?: string },
): void {
  if (!initialized) return;
  Sentry.withScope((scope) => {
    scope.setTag('service', ctx.service);
    if (ctx.requestId) scope.setTag('request_id', ctx.requestId);
    if (ctx.path) scope.setExtra('path', ctx.path);
    if (ctx.userId) scope.setUser({ id: ctx.userId });
    Sentry.captureException(err);
  });
}
