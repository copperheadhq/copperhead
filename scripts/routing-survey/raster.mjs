// raster.mjs <work dir> [width]: each <id>/out/<variant>.svg render as a PNG on white.
//
// Uses Playwright with the system Chrome. copperhead does not depend on
// Playwright: run this from a directory where it is installed
// (`npm i --no-save playwright`), or set PLAYWRIGHT_FROM to one.
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [work, w = '1400'] = process.argv.slice(2);
if (!work) throw new Error('usage: node raster.mjs <work dir> [width]');
const require = createRequire(path.join(process.env.PLAYWRIGHT_FROM ?? process.cwd(), 'package.json'));
const { chromium } = require('playwright');
const width = Number(w);
const browser = await chromium.launch({ channel: 'chrome' });
for (const id of readdirSync(work)) {
  for (const v of ['start', 'golden', 'routed']) {
    const svgPath = path.join(work, id, 'out', `${v}.svg`);
    if (!existsSync(svgPath)) continue;
    const svg = readFileSync(svgPath, 'utf8');
    const vb = /viewBox="([\d.\s-]+)"/.exec(svg)?.[1].trim().split(/\s+/).map(Number);
    const height = vb ? Math.round((width * vb[3]) / vb[2]) : width;
    const page = await browser.newPage({ viewport: { width, height } });
    await page.setContent(
      `<html><body style="margin:0;background:#fff"><img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" style="width:${width}px;height:${height}px;display:block"></body></html>`,
    );
    await page.waitForLoadState('load');
    await page.screenshot({ path: svgPath.replace(/\.svg$/, '.png'), fullPage: true });
    await page.close();
  }
}
await browser.close();
