import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The API itself does not compress: both nginx configs in front of it gzip the JSON of `/api/` and
 * `/api/research/` (docs/adr/0019-research-api-delta.md; a full price path is ~685 KB raw, ~116 KB
 * at level 5). This keeps those blocks from losing it in a later edit.
 */
const CONFIGS = ['deploy/nginx/predict.jahantalab.com.conf', 'front/nginx/default.conf.template'];

function location(conf: string, path: string): string {
  const start = conf.indexOf(`location ${path} {`);
  expect(start, `location ${path}`).toBeGreaterThanOrEqual(0);
  return conf.slice(start, conf.indexOf('\n    }', start));
}

describe('nginx compression of the JSON API', () => {
  for (const file of CONFIGS)
    it(`${file}: /api/ and /api/research/ gzip JSON and NDJSON at level 5, with Vary`, () => {
      const conf = readFileSync(resolve(process.cwd(), file), 'utf8');
      for (const path of ['/api/', '/api/research/']) {
        const block = location(conf, path);
        expect(block).toMatch(/\n\s+gzip on;/);
        expect(block).toMatch(/gzip_proxied any;/);
        expect(block).toMatch(/gzip_types [^;]*application\/json[^;]*application\/x-ndjson;/);
        expect(block).toMatch(/gzip_comp_level 5;/);
        expect(block).toMatch(/gzip_vary on;/);
        // Nothing under /api is cached by the proxy (the conditional-GET middleware relies on it).
        expect(block).toMatch(/proxy_no_cache 1;/);
      }
    });
});
