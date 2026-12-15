import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { createBilling } from './app.ts';
import { loadSslcommerzConfig } from './gateways.ts';
import { seedBillingIfEmpty } from './seed.ts';

const rt = boot('billing', { port: 4147, poolMax: 4 });
const svc = createBilling({ ...(rt as any), sslcommerz: loadSslcommerzConfig(), publicApiBase: process.env.PUBLIC_API_BASE,
  payResultUrl: process.env.PAY_RESULT_URL, webhookSecrets: {
  bkash: process.env.BILLING_WEBHOOK_SECRET_BKASH, nagad: process.env.BILLING_WEBHOOK_SECRET_NAGAD,
  sslcommerz: process.env.BILLING_WEBHOOK_SECRET_SSLCOMMERZ } });
await seedBillingIfEmpty(rt.db, svc.app.log);
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
onShutdown(async () => { await svc.app.close(); await rt.stop(); });
