import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LAB_DIR, LAB_PANEL_FILES } from './lab.constants.js';

/**
 * The Lab's own page (README § 2.1): panel/Backtest_Lab.html and the saved results it loads, served
 * as delivered inside the tab's sandboxed iframe. Pinned by SHA-256: a changed file is not served.
 * The page gets its own CSP: its six inline scripts by hash, nothing from another origin (its three
 * Google Fonts tags are left out, so no third party is contacted), requests to this origin only.
 */
export const LAB_PANEL_SHA256: Readonly<Record<(typeof LAB_PANEL_FILES)[number], string>> = {
  // The E add-on's page (2026-12-10): the main handoff's page with strategy E added.
  'Backtest_Lab.html': 'cc33275e5f5031a0682064234c89540db8b69bc97a5ff91dfc947cf09034ae05',
  'opt_v6.json': 'b0c19f9cb3110c5dfaed563ff4d84f4ff6101646e93a2f989951c7b5266d1240',
  'opt_v6b.json': '2c30648e79e30dc9bd3dd10d302843a9fc7276f059a1b099e65dd7ee629add31',
  'opt_v6c.json': '604b2e6a861537cd7ff7dac78edaa16b40184dd8768260e32e9b8e92f4bbf25c',
  'opt_v6s.json': '58462eedb15b8c114e1b524b5885a79e5d8bf2b54d4673b8496f7339825389df',
  'opt_v6e.json': '421055c1aef08b1b20e880831c2873c7551aedc3f82bb6d583d763f997cc98b6',
  'buy_step1.json': '3cd3bcaf547a9cb4ab0d2e6fb2e6688fcca86181c1a6ece0d4be3d2db7a95982',
  'buy_step2.json': 'b0fc2bd6c078d96ad15a0be2ae4dd7ef741eec1cbb3972a65a48031481f9ba64',
  'buy_step3.json': '80d1adba7eecb17a7e57ba3eb69e0b02aba1f671ae8ea94a974338415fa7ba18',
  'buy_sell_check.json': 'f93eb8302d8231ee8f1c0cf307039a82109c59cf4f792d5d4998d52a01097723',
  'hist_h2.json': '30b7637a791509d2c1694ea97ac62b1e18648eada5af0cd0121c3b1a51c7b2ab',
  'hist_h2b.json': '4ade79db7b69d1e584d53ca00db8d82e41e0de94c2ea9264584bb3b9a2fa0c35',
};

export type LabPanelFile = (typeof LAB_PANEL_FILES)[number];

export const isPanelFile = (name: string): name is LabPanelFile =>
  (LAB_PANEL_FILES as readonly string[]).includes(name);

export interface PanelAsset {
  body: Buffer;
  contentType: string;
  headers: Record<string, string>;
}

/** The page's three Google Fonts tags (preconnect ×2, stylesheet); the page falls back to system fonts. */
const FONT_TAG =
  /<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>[ \t]*\r?\n?/g;
const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

/** The page without third-party tags, and the CSP that allows exactly its inline scripts. */
export function panelPage(raw: string): { html: string; csp: string; scripts: number } {
  const html = raw.replace(FONT_TAG, '');
  const hashes: string[] = [];
  for (const m of html.matchAll(INLINE_SCRIPT))
    hashes.push(`'sha256-${createHash('sha256').update(m[1]!, 'utf8').digest('base64')}'`);
  if (/<script\b[^>]*\bsrc=/i.test(html)) throw new Error('Backtest Lab page loads a script file');
  const csp = [
    "default-src 'none'",
    `script-src ${hashes.join(' ')}`,
    // The page styles itself with inline style attributes; styles only, inside its own frame.
    "style-src 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return { html, csp, scripts: hashes.length };
}

const cache = new Map<string, PanelAsset>();

/** One panel file, verified against its pin, with the headers it is served with. */
export function panelAsset(name: LabPanelFile, dir: string = LAB_DIR): PanelAsset {
  const hit = dir === LAB_DIR ? cache.get(name) : undefined;
  if (hit) return hit;
  const raw = readFileSync(join(dir, 'panel', name));
  const got = createHash('sha256').update(raw).digest('hex');
  if (got !== LAB_PANEL_SHA256[name])
    throw new Error(`Backtest Lab panel file ${name} changed (SHA-256 ${got}); not served`);
  const common = {
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  let asset: PanelAsset;
  if (name.endsWith('.html')) {
    const page = panelPage(raw.toString('utf8'));
    asset = {
      body: Buffer.from(page.html, 'utf8'),
      contentType: 'text/html; charset=utf-8',
      headers: { ...common, 'Content-Security-Policy': page.csp, 'X-Frame-Options': 'SAMEORIGIN' },
    };
  } else {
    asset = {
      body: raw,
      contentType: 'application/json; charset=utf-8',
      headers: {
        ...common,
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
      },
    };
  }
  if (dir === LAB_DIR) cache.set(name, asset);
  return asset;
}
