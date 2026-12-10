import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { LabPanelFileSchema } from '../dashboard/dto/lab.dto.js';

import { LAB_PANEL_SHA256, isPanelFile, panelAsset, panelPage } from './lab-panel.js';
import { LAB_DIR, LAB_PANEL_FILES } from './lab.constants.js';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const raw = () => readFileSync(join(LAB_DIR, 'panel', 'Backtest_Lab.html'), 'utf8');

describe('Backtest Lab panel page (README § 2.1)', () => {
  it('pins every served file, and serves nothing else of the folder', () => {
    expect(Object.keys(LAB_PANEL_SHA256).sort()).toEqual([...LAB_PANEL_FILES].sort());
    for (const f of LAB_PANEL_FILES) {
      const got = createHash('sha256')
        .update(readFileSync(join(LAB_DIR, 'panel', f)))
        .digest('hex');
      expect(got, f).toBe(LAB_PANEL_SHA256[f]);
    }
    for (const bad of [
      '../engine/sim.js',
      'README_FOR_DEVELOPER_EN.txt',
      'opt_v7.json',
      'Backtest_Lab.HTML',
      '',
    ])
      expect(isPanelFile(bad) || LabPanelFileSchema.safeParse(bad).success, bad).toBe(false);
    expect(LabPanelFileSchema.parse('Backtest_Lab.html')).toBe('Backtest_Lab.html');
    // The E add-on: its saved report, which the page fetches as `opt_v6e.json` next to itself.
    expect(LabPanelFileSchema.parse('opt_v6e.json')).toBe('opt_v6e.json');
    expect(raw()).toContain("fetch('opt_v6e.json', { cache: 'no-store' })");
  });

  it('allows exactly the page’s six inline scripts by hash and contacts no other origin', () => {
    const page = panelPage(raw());
    expect(page.scripts).toBe(6);
    expect(page.html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(page.html).not.toMatch(/<(link|script|img|iframe)\b[^>]*\b(href|src)="https?:/i);
    const scripts = [...page.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (m) => `'sha256-${createHash('sha256').update(m[1]!, 'utf8').digest('base64')}'`,
    );
    const csp = Object.fromEntries(
      page.csp.split('; ').map((d) => {
        const [name, ...values] = d.split(' ');
        return [name!, values];
      }),
    );
    expect(csp['script-src']).toEqual(scripts);
    expect(csp['default-src']).toEqual(["'none'"]);
    expect(csp['connect-src']).toEqual(["'self'"]);
    expect(csp['frame-ancestors']).toEqual(["'self'"]);
    expect(csp['form-action']).toEqual(["'none'"]);
    expect(page.csp).not.toMatch(/unsafe-eval|\*/);
    // Only the font tags were taken out: the rest of the page is as delivered.
    expect(raw().replace(/<link\b[^>]*fonts\.(googleapis|gstatic)\.com[^>]*>\s*\n/g, '')).toBe(
      page.html,
    );
  });

  it('refuses a page that loads a script file', () => {
    expect(() => panelPage('<html><script src="x.js"></script></html>')).toThrow(
      /loads a script file/,
    );
  });

  it('serves the page framed by this origin only, and the saved results as data only', () => {
    const html = panelAsset('Backtest_Lab.html');
    expect(html.contentType).toBe('text/html; charset=utf-8');
    expect(html.headers).toMatchObject({
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
    });
    expect(html.headers['Content-Security-Policy']).toContain("frame-ancestors 'self'");
    const json = panelAsset('opt_v6.json');
    expect(json.contentType).toBe('application/json; charset=utf-8');
    expect(json.headers).toMatchObject({
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    expect(json.body.equals(readFileSync(join(LAB_DIR, 'panel', 'opt_v6.json')))).toBe(true);
  });

  it('does not serve a changed file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backtest-lab-panel-'));
    temps.push(dir);
    cpSync(LAB_DIR, dir, { recursive: true });
    writeFileSync(join(dir, 'panel', 'opt_v6.json'), '{}');
    expect(() => panelAsset('opt_v6.json', dir)).toThrow(/opt_v6\.json changed/);
  });
});
