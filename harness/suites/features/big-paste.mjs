// A paste too big for the editor opens in large-file mode, as a file that size does (the editor would hold it whole:
// several GB for a few hundred MB, and the tab ran out of memory). The editor's limit is lowered here with
// localStorage['tk:hugeMin'] so a small paste stands in for a big one. Also: text the browser can't hand over as a
// string (Chromium's getData gives '' past ~512M characters, and its own paste then crashed the tab) is read from the
// clipboard as a file; Open in editor takes a large-file-mode document of up to 300 MB back to the editor; closing
// large-file mode leaves the editor's document as it was.
import { defaults, test } from '../../lib/api.mjs';
import { command } from '../../lib/app.mjs';
import { MOD, until, watchToasts, waitToast } from './_helpers.mjs';

defaults({ engines: 'all', width: 1280, height: 860, tags: ['huge'] });

const DOC = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `user ${i}`, tags: ['a', 'b'], ok: i % 2 === 0 })), null, 2);
const KEPT = '{"kept": true}';

/** The editor holding KEPT, everything selected, the editor's limit at 100 KB. */
async function ready(t) {
  const { page } = t;
  await t.open('/');
  await page.evaluate(() => localStorage.setItem('tk:hugeMin', '100000'));
  await t.app.setText(page, KEPT);
  await t.app.waitValid(page);
  await page.locator('.app:visible .pane-ed .ed').first().click();
  await page.keyboard.press(`${MOD}+a`);
  await watchToasts(page);
}

/** Pastes `text` where the focus is, as Ctrl+V does (a paste event carrying it). */
const paste = (page, text) =>
  page.evaluate((text) => {
    // (Defined on the event: Firefox gives a synthetic paste no clipboardData of its own. An empty text stands for
    // one the browser couldn't hand over: its type is there, its text isn't.)
    const d = { types: ['text/plain'], getData: (type) => (type === 'text/plain' ? text : ''), files: [], items: [] };
    const e = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: d });
    (document.activeElement ?? document.body).dispatchEvent(e);
    return e.defaultPrevented;
  }, text);

const opened = (page) => until(page, () => !!window.__vis('.hg-sb .stats') && document.documentElement.hasAttribute('data-huge'), null, { timeout: 20_000 });
/** The input editor's whole document (Copy input to clipboard: the big-document editor's textarea holds only part). */
async function editorText(page) {
  await page.evaluate(() => (window.__clip = null));
  await command(page, 'Copy input to clipboard');
  return until(page, () => window.__clip, null, { timeout: 10_000 });
}
const CLOSE = '.hg-file button[aria-label="Close file"]';

test('a paste bigger than the editor takes opens in large-file mode; Open in editor takes it to the editor', async (t) => {
  const { page } = t;
  await ready(t);
  t.check(await paste(page, DOC), 'the browser doesn\'t paste it itself');
  t.assert(await opened(page), 'large-file mode opens, indexed');
  t.check(/Valid JSON/.test(await page.evaluate(() => window.__vis('.hg-sb').textContent)), 'valid');
  t.check((await page.evaluate(() => document.querySelector('.hg-file .fname')?.textContent ?? '')).includes('pasted.json'), 'named pasted.json');
  t.check(await page.evaluate(() => !window.__vis('.starts')), 'the empty editor\'s start buttons aren\'t drawn over it');
  // Open in editor: the whole document, in the editor, with every tool.
  await page.locator('.hg-file [aria-label="Input options"]').click();
  await page.locator('.hg-file [role=menuitem]', { hasText: 'Open in editor' }).click();
  t.assert(await until(page, () => !window.__vis('.hg') && /^Valid JSON(?!.*…)/.test(window.__vis('.sb-l')?.textContent ?? ''), null, { timeout: 30_000 }), 'the editor has it, valid');
  const got = await editorText(page);
  t.check(got === DOC, 'all of it', { got: got?.length, want: DOC.length });
  t.check(!t.errors.length, 'no page errors', t.errors);
});

test('closing large-file mode after a big paste leaves the editor\'s document as it was', async (t) => {
  const { page } = t;
  await ready(t);
  await paste(page, DOC);
  t.assert(await opened(page), 'large-file mode opens');
  await page.locator(CLOSE).click();
  t.assert(await until(page, () => !window.__vis('.hg'), null, { timeout: 10_000 }), 'closed');
  t.check((await editorText(page)) === KEPT, 'the document before the paste', await editorText(page));
});

test('a paste the browser can\'t hand over as text is read from the clipboard as a file', async (t) => {
  const { page } = t;
  await ready(t);
  // (As Chromium does past ~512M characters: the paste carries text, but getData gives ''. The Clipboard API reads it.)
  await page.evaluate((text) => {
    navigator.clipboard.read = async () => [{ types: ['text/plain'], getType: async () => new Blob([text], { type: 'text/plain' }) }];
  }, DOC);
  t.check(await paste(page, ''), 'the browser doesn\'t paste it itself');
  t.check((await waitToast(page, /Reading a big paste/)).length > 0, 'it says it is reading it');
  t.assert(await opened(page), 'large-file mode opens, indexed');
  t.check(/Valid JSON/.test(await page.evaluate(() => window.__vis('.hg-sb').textContent)), 'valid');
  // When the browser won't read it either: said so, and the editor keeps its document.
  await page.locator(CLOSE).click();
  await until(page, () => !window.__vis('.hg'), null, { timeout: 10_000 });
  await page.evaluate(() => { navigator.clipboard.read = async () => { throw new DOMException('denied', 'NotAllowedError'); }; });
  await page.locator('.app:visible .pane-ed .ed').first().click();
  await page.keyboard.press(`${MOD}+a`);
  await paste(page, '');
  t.check((await waitToast(page, /too big for this browser to read/)).length > 0, 'it says to open it as a file');
  t.check((await editorText(page)) === KEPT, 'the editor keeps its document', await editorText(page));
  t.check(!t.errors.length, 'no page errors', t.errors);
});
