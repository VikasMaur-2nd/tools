// The big-document editor's selection is one shape: Select All over wrapped lines (ASCII drawn row by row, emoji and
// Devanagari laid out as one block) draws one
// band per visual row, and neighbouring bands meet exactly (bands placed by each token's own box left half-pixel
// gaps and overlaps, seen as dark and light lines across the selection on high-density screens).
import { defaults, test } from '../../lib/api.mjs';
import * as app from '../../lib/app.mjs';
import { installHelpers } from './_helpers.mjs';
import { EDITOR_MAX } from '../../lib/env.mjs';

defaults({ editorMax: EDITOR_MAX, engines: 'all' });

const ROW = '{ "id": 1, "name": "Ada Lovelace", "email": "ada@example.com", "active": true, "role": "admin", "tags": ["math", "poetry"] }';
const DOC =
  '[\n' +
  Array.from({ length: 40 }, (_, k) => `  { "unicode": "${'नमस्ते 👋 '.repeat(8)}", "k": ${k},\n    "row": ${ROW},\n    "short": [1, 2] }`).join(',\n') +
  '\n]';

for (const dpr of [2, 1.25]) {
  test(`Select All draws seamless rows at ${dpr}x`, { engines: dpr === 2 ? 'all' : ['chromium'], context: { deviceScaleFactor: dpr }, width: 900 }, async (t) => {
    const { page } = t;
    await installHelpers(page);
    await t.open('/');
    await app.setText(page, DOC);
    await app.waitValid(page);
    await page.locator('.ed:visible').first().click({ position: { x: 200, y: 60 } });
    t.check(await page.evaluate(() => window.__ed.mode().surface), 'the big-document editor shows the document');
    await page.keyboard.press('Control+a');
    await page.waitForFunction(() => document.querySelectorAll('.app:not([hidden]) .ed-ink .s').length > 5, null, { timeout: 5000 });
    const got = await page.evaluate(() => {
      const ed = document.querySelector('.app:not([hidden]) .ed');
      const body = ed.querySelector('.ed-body')?.getBoundingClientRect() ?? ed.getBoundingClientRect();
      const bands = [...ed.querySelectorAll('.ed-ink .s')]
        .map((i) => i.getBoundingClientRect())
        .filter((r) => r.bottom > body.top && r.top < body.bottom)
        .map((r) => [r.top, r.bottom])
        .sort((a, b) => a[0] - b[0]);
      // (A line of other scripts is laid out by the browser, a block of rows; an ASCII one is drawn row by row.)
      const block = [...ed.querySelectorAll('[data-o]')].some((r) => r.getBoundingClientRect().height > parseFloat(getComputedStyle(ed).lineHeight) * 1.5);
      const rowByRow = ed.querySelectorAll('.ed-row').length > 0;
      return { bands, wrapped: block && rowByRow };
    });
    t.check(got.wrapped, 'lines wrap onto more rows: one laid out as a block, one drawn row by row');
    const seams = [];
    for (let i = 1; i < got.bands.length; i++) {
      const d = got.bands[i][0] - got.bands[i - 1][1];
      if (Math.abs(d) > 0.01) seams.push(`${d > 0 ? 'gap' : 'overlap'} of ${Math.abs(d).toFixed(2)} px at y ${got.bands[i][0].toFixed(2)}`);
    }
    t.check(got.bands.length > 5 && !seams.length, 'the rows meet exactly (no gaps or overlaps)', { bands: got.bands.length, seams: seams.slice(0, 5) });
  });
}
