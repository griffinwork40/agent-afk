#!/usr/bin/env node
// Accessibility checks that need a real browser: painted contrast, focus rings,
// keyboard paths, zoom, reduced motion and system contrast, on a real `afk web`
// server with a stub model. Exits 1 when any check fails.
//
//   pnpm build && pnpm -C dashboard test:a11y
//     --engine chromium,webkit,firefox   default chromium
//     --only scenes,tabStops,keyboardChat,modals,display
//     --out <dir>                        screenshots and results.json
//
// Browsers: pnpm exec playwright install chromium webkit firefox
//
// This is what a browser exposes and paints. It is not a screen reader: what
// VoiceOver, NVDA or TalkBack actually say has to be heard.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startApp } from './a11y/server.mjs';
import * as checks from './a11y/checks.mjs';

const require = createRequire(import.meta.url);
const playwright = require('playwright'); // from the repository root
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const { values: args } = parseArgs({ options: {
  engine: { type: 'string', default: 'chromium' }, only: { type: 'string' }, out: { type: 'string' },
} });
const ALL = ['scenes', 'tabStops', 'keyboardChat', 'modals', 'display'];
const wanted = args.only?.split(',') ?? ALL;
const results = [];

for (const engine of args.engine.split(',')) {
  const app = await startApp();
  const browser = await playwright[engine].launch();
  let pageErrors = [];
  const ctx = {
    engine,
    check(name, passed, evidence) {
      results.push({ engine, name, passed: Boolean(passed), evidence });
      console.log(`${passed ? 'ok  ' : 'FAIL'} ${engine} ${name}${passed ? '' : ` ${JSON.stringify(evidence ?? '').slice(0, 900)}`}`);
    },
    async open(options = {}) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', bypassCSP: true, ...options });
      const page = await context.newPage();
      // Firefox waits up to 15 s for the first stream byte, so allow more.
      page.setDefaultTimeout(40_000);
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.goto(app.url());
      await page.getByRole('main').waitFor();
      await page.waitForTimeout(600);
      return page;
    },
    async axe(page) {
      await page.evaluate(axeSource);
      return page.evaluate(async () => (await window.axe.run(document))
        .violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target.join(' ')).slice(0, 4) })));
    },
    async shot(page, name) {
      if (!args.out) return;
      mkdirSync(resolve(args.out), { recursive: true });
      await page.screenshot({ path: join(resolve(args.out), `${engine}-${name.replace(/[^\w]+/g, '-')}.png`) });
    },
  };
  const run = async (name, fn) => {
    try { await fn(); } catch (err) { ctx.check(`${name}: ran to the end`, false, String(err.message).split('\n').slice(0, 4).join(' ')); }
  };
  for (const name of ALL.filter((n) => wanted.includes(n))) {
    if (name === 'scenes') for (const scheme of ['dark', 'light']) await run(`scenes ${scheme}`, () => checks.scenes(ctx, scheme));
    else await run(name, () => checks[name](ctx));
  }
  ctx.check('no uncaught page errors', pageErrors.length === 0, [...new Set(pageErrors)]);
  pageErrors = [];
  await browser.close();
  await app.close();
}

if (args.out) writeFileSync(join(resolve(args.out), 'results.json'), JSON.stringify(results, null, 1));
const failed = results.filter((r) => !r.passed).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
