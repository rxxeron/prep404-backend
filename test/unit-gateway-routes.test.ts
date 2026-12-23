// The learner blocking and notification switch addresses worked in every service test and answered 404 in production:
// the tests call the services directly, and nobody had told the gateway where the new addresses live.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

type Rule = { kind: '=' | '~' | 'prefix'; match: string; service: string | null };
const rules: Rule[] = [...read('deploy/gateway.nginx.conf').matchAll(/^ *location (?:(=|~) )?(\S+)\s*\{(.*)$/gm)].map(([, kind, match, body]) =>
  ({ kind: (kind ?? 'prefix') as Rule['kind'], match: match!, service: /http:\/\/(\w+):/.exec(body!)?.[1] ?? null }));

/** nginx's order: an exact match, then the first pattern that fits, then the longest prefix. */
function serviceFor(path: string) {
  const rule = rules.find((r) => r.kind === '=' && r.match === path)
    ?? rules.find((r) => r.kind === '~' && new RegExp(r.match).test(path))
    ?? rules.filter((r) => r.kind === 'prefix' && path.startsWith(r.match)).sort((a, b) => b.match.length - a.match.length)[0];
  return rule?.service ?? null;
}

test('the gateway sends every public address to the service that answers it', () => {
  const wrong: string[] = []; let seen = 0;
  for (const service of readdirSync(new URL('services/', root))) {
    for (const file of readdirSync(new URL(`services/${service}/src/`, root), { recursive: true }) as string[]) {
      if (!file.endsWith('.ts')) continue;
      for (const [, method, path] of read(`services/${service}/src/${file.replaceAll('\\', '/')}`).matchAll(/\.(get|post|put|patch|delete)(?:<[^(]*>)?\(\s*['"`](\/api\/v2\/[^'"`]*)['"`]/g)) {
        seen++;
        const example = path!.replace(/:\w+(\([^)]*\))?/g, 'x1');
        const got = serviceFor(example);
        if (got !== service) wrong.push(`${method!.toUpperCase()} ${path}: answered by ${service}, sent to ${got ?? 'nobody'}`);
      }
    }
  }
  assert.ok(seen > 200, `only ${seen} addresses found; the search no longer matches the code`);
  assert.deepEqual(wrong, []);
});
