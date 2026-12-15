// Huge mode's editing (lib/huge/edits.ts, components/huge/HugeEdit.tsx): edits from the tree with the edit box
// and the keys, what's typed checked first, undo and redo, edit as text in the normal editor, a document made
// invalid and fixed, saving in place (a file handle from huge mode's Open file: OPFS standing in for the picker's)
// with the saved file's SHA-256 checked, and a kept session restored after a reload.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { defaults, test } from '../../lib/api.mjs';
import { DIRS } from '../../lib/env.mjs';
import { MOD, storagePage, until } from './_helpers.mjs';

defaults({ engines: 'all', width: 1280, height: 860, tags: ['huge', 'huge-edit'], editorMax: 0 });

const dir = join(DIRS.tmp, 'huge-edit');
mkdirSync(dir, { recursive: true });
const records = (n) => Array.from({ length: n }, (_, i) => ({ id: i, name: `user ${i}`, tags: ['a', 'b'] }));
const doc = { meta: { version: 1 }, users: records(300) };
const text = JSON.stringify(doc, null, 2);
const path = join(dir, 'users.json');
writeFileSync(path, text);

async function openHuge(t, p) {
  const { page } = t;
  await page.evaluate(() => {
    localStorage.setItem('tk:hugeMin', '0');
    localStorage.removeItem('tk:hugeSim');
    const input = window.__vis('.app')?.querySelector('input[type=file]');
    if (input) input.value = '';
  });
  await page.locator('.app:visible input[type=file]').setInputFiles(p);
  t.assert(await until(page, () => !!window.__vis('.hg') && document.documentElement.hasAttribute('data-huge'), null, { timeout: 15_000 }), 'huge mode opens');
  t.assert(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'read');
}

/** Selects the value at `p` ($.path) in the tree (Find's $.path), then gives the tree the keys. */
async function selectPath(page, p) {
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-tree]')?.click());
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+f`);
  await page.locator('.hg .findbar input').fill(p);
  // (The tree's path button shows the selection's path.)
  await until(page, (p) => window.__vis('.hg .vmain .path')?.textContent === p, p, { timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.locator('#hg-tree').focus();
}

const selRow = (page) => page.evaluate(() => document.querySelector('#hg-tree #htv-sel')?.textContent ?? '');
const edited = (page) => page.evaluate(() => window.__vis('.hg-edited')?.textContent ?? '');

test('huge edit: set a value from the tree, what is typed checked first, undo and redo, delete, insert', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  // F2 on a string: the box opens on its text.
  await selectPath(page, '$.users[1].name');
  t.assert(/^name:/.test(await selRow(page)), 'selected', await selRow(page));
  await page.keyboard.press('F2');
  t.assert(await until(page, () => !!document.querySelector('.hg-box textarea, .hg-box input.hg-box-in'), null), 'F2 opens the edit box');
  const start = await page.evaluate(() => document.querySelector('.hg-box .hg-box-in.mono')?.value);
  t.check(start === 'user 1', 'with the value', start);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('Ada');
  await page.keyboard.press('Enter');
  t.check(await until(page, () => /^name:\s*"Ada"/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'Enter saves: the tree shows it, still selected', await selRow(page));
  t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), 'the file bar says edited', await edited(page));
  // A number typed wrong: why, and nothing sent.
  await selectPath(page, '$.users[1].id');
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box input.hg-box-in'), null);
  t.check((await page.evaluate(() => document.querySelector('.hg-box select.hg-box-kind')?.value)) === 'number', 'typed as a number');
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('12a');
  await page.keyboard.press('Enter');
  t.check(await until(page, () => /Not a number/.test(document.querySelector('.hg-box-err')?.textContent ?? ''), null), 'says why, the box stays', await page.evaluate(() => document.querySelector('.hg-box-err')?.textContent));
  await page.keyboard.press('Escape');
  t.check(await until(page, () => !document.querySelector('.hg-box'), null), 'Esc closes it');
  t.check(/Edited · 1 change/.test(await edited(page)), 'nothing more edited', await edited(page));
  // Undo, redo (from the tree).
  await page.locator('#hg-tree').focus();
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => !window.__vis('.hg-edited'), null), 'Ctrl+Z: not edited any more', await edited(page));
  await selectPath(page, '$.users[1].name');
  t.check(/"user 1"/.test(await selRow(page)), 'the old value is back', await selRow(page));
  await page.keyboard.press(`${MOD}+Shift+z`);
  t.check(await until(page, () => /"Ada"/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'Ctrl+Shift+Z: again', await selRow(page));
  // Delete a record: the next one is selected; the count goes down.
  await selectPath(page, '$.users[0]');
  await page.keyboard.press('Delete');
  t.check(await until(page, () => /\[299\]/.test(document.querySelector('#hg-tree')?.textContent ?? ''), null), 'Delete: 299 users', await page.evaluate(() => document.querySelector('#hg-tree .tv-b')?.textContent));
  t.check(await until(page, () => /^0:/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'the next one selected (now the first)', await selRow(page));
  // Insert after it: a number.
  await page.keyboard.press(`${MOD}+Enter`);
  t.assert(await until(page, () => !!document.querySelector('.hg-box'), null), 'Ctrl+Enter: insert');
  await page.locator('.hg-box select.hg-box-kind').selectOption('number');
  await page.locator('.hg-box .hg-box-in.mono').fill('42');
  await page.keyboard.press('Enter');
  t.check(await until(page, () => /^1:\s*42/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'inserted and selected', await selRow(page));
  t.check(await until(page, () => /Edited · 3 changes/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), '3 changes', await edited(page));
  // Closing with unsaved edits asks: Cancel stays; Close without saving goes back to the editor.
  await page.locator('.hg-file .btn.icon[aria-label="Close file"]').click();
  t.check(await until(page, () => /3 unsaved changes/.test(document.querySelector('.hg-confirm')?.textContent ?? ''), null), 'closing asks first', await page.evaluate(() => document.querySelector('.hg-confirm')?.textContent));
  await page.locator('.hg-confirm .btn', { hasText: 'Cancel' }).click();
  t.check(await until(page, () => !document.querySelector('.hg-confirm') && !!window.__vis('.hg'), null), 'Cancel: still open');
  await page.locator('.hg-file .btn.icon[aria-label="Close file"]').click();
  await page.locator('.hg-confirm .btn', { hasText: 'Close without saving' }).click();
  // (tk:hugeMin 0 is one engine: an empty document there then.)
  t.check(await until(page, () => !document.documentElement.hasAttribute('data-huge') || document.documentElement.hasAttribute('data-huge-blank'), null), 'Close without saving: the file goes, an empty document instead');
});

test('huge edit: a value as text in the normal editor; the document made invalid says where, fixed again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.meta');
  await page.keyboard.press(`${MOD}+e`);
  t.assert(await until(page, () => !!document.querySelector('.hg-te .ed textarea') && /Valid JSON/.test(document.querySelector('.hg-te-check')?.textContent ?? ''), null, { timeout: 10_000 }), 'Ctrl+E: the editor with the value');
  const shown = await page.evaluate(() => document.querySelector('.hg-te .ed-hl, .hg-te .ed')?.textContent ?? '');
  t.check(/"version"/.test(shown), 'its text', shown.slice(0, 80));
  // Broken: says where; Apply asks first.
  await page.locator('.hg-te .ed textarea').focus();
  await page.keyboard.press(`${MOD}+a`);
  // (Not JSON at all: the core puts it in as it is. A text it can read leniently, `{"a": 1,}`, it writes as JSON.)
  await page.keyboard.type('nul');
  t.check(await until(page, () => /Ln 1, Col/.test(document.querySelector('.hg-te-check')?.textContent ?? ''), null), 'the error, where', await page.evaluate(() => document.querySelector('.hg-te-check')?.textContent));
  await page.locator('.hg-te-f .btn.primary').click();
  t.check(await until(page, () => /Apply anyway/.test(document.querySelector('.hg-te-f .btn.primary')?.textContent ?? ''), null), 'Apply asks first');
  await page.locator('.hg-te-f .btn.primary').click();
  t.check(await until(page, () => !document.querySelector('.hg-te'), null), 'applied');
  t.check(await until(page, () => /(Invalid JSON|Not strict JSON)Ln \d+, Col \d+/.test(window.__vis('.hg .banner')?.textContent ?? ''), null, { timeout: 10_000 }), 'the file says it is wrong, and where', await page.evaluate(() => [window.__vis('.hg .banner')?.textContent, window.__vis('.hg-sb')?.textContent]));
  // Fixed (undo): valid again.
  await page.locator('#hg-tree').focus();
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => !window.__vis('.hg .banner') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 10_000 }), 'undone: valid again', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
  // A valid text: applied as one step, formatted where it goes.
  await selectPath(page, '$.meta');
  await page.keyboard.press(`${MOD}+e`);
  await until(page, () => /Valid JSON/.test(document.querySelector('.hg-te-check')?.textContent ?? ''), null, { timeout: 10_000 });
  await page.locator('.hg-te .ed textarea').focus();
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('{"version": 2, "notes": "hi"}');
  await until(page, () => /Valid JSON/.test(document.querySelector('.hg-te-check')?.textContent ?? ''), null);
  await page.keyboard.press(`${MOD}+Enter`);
  t.check(await until(page, () => !document.querySelector('.hg-te'), null), 'Ctrl+Enter applies');
  t.check(await until(page, () => /\{2\}/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'the tree shows it', await selRow(page));
  t.check(/Edited · 1 change/.test(await edited(page)), 'one change', await edited(page));
});

const sha = (s) => createHash('sha256').update(s).digest('hex');

// (Saving into the opened file needs its handle, which only Chromium's pickers give: Firefox and Safari download the
// edited document instead, checked below.)
test('huge edit: saved in place through the opened file\'s handle, the file\'s SHA-256 the edited document\'s', { engines: ['chromium'] }, async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    // The file in the origin's storage, and huge mode's Open file given its handle (as showOpenFilePicker gives one).
    await page.evaluate(async (text) => {
      localStorage.setItem('tk:hugeMin', '0');
      const root = await navigator.storage.getDirectory();
      const h = await root.getFileHandle('picked.json', { create: true });
      const w = await h.createWritable();
      await w.write(text);
      await w.close();
      window.showOpenFilePicker = async () => [h];
    }, text);
    await openHuge(t, path);
    await page.locator('.hg-file [aria-label="Input options"]').click();
    await page.locator('.hg-file [role=menuitem]', { hasText: 'Open file' }).click();
    t.assert(await until(page, () => /picked\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? '') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'opened through its handle');
    await selectPath(page, '$.users[2].name');
    await page.keyboard.press('F2');
    await until(page, () => !!document.querySelector('.hg-box .hg-box-in.mono'), null);
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.type('Grace');
    await page.keyboard.press('Enter');
    await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
    t.check(/Save to the file/.test(await page.evaluate(() => window.__vis('.hg-editbar .btn.primary')?.dataset.tip ?? '')), 'Save says it writes into the file');
    await page.keyboard.press(`${MOD}+s`);
    t.check(await until(page, () => !window.__vis('.hg-edited') && !window.__vis('.hg-saving'), null, { timeout: 20_000 }), 'saved: nothing unsaved');
    const got = await page.evaluate(async () => {
      const f = await (await (await navigator.storage.getDirectory()).getFileHandle('picked.json')).getFile();
      const d = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
      return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
    });
    const want = structuredClone(doc);
    want.users[2].name = 'Grace';
    t.check(got === sha(JSON.stringify(want, null, 2)), 'the file holds the edited document (SHA-256)', got);
    // Still browsable and editable on the saved file.
    await selectPath(page, '$.users[2].name');
    t.check(/"Grace"/.test(await selRow(page)), 'reads the saved file', await selRow(page));
  } finally {
    await t.cleanup?.();
  }
});

// Saving without the opened file's handle (opened through the file input). Chromium's save picker may empty a file
// the moment it is picked, so Save asks: "Overwrite" picks the file again with the open picker (stubbed with OPFS
// handles here) and writes only if it is the opened file as opened; "Save as a new file" suggests another name; after
// a save-picker pick, the opened file must still read as it was. (The pickers are Chromium's.)

/** Files in the origin's storage; `window.__h[name]` their handles; the first opened through the file input. */
async function openStored(t, files) {
  const { page } = t;
  await page.evaluate(async (files) => {
    localStorage.setItem('tk:hugeMin', '0');
    localStorage.removeItem('tk:hugeSim');
    const root = await navigator.storage.getDirectory();
    window.__h = {};
    for (const [name, s] of Object.entries(files)) {
      const h = await root.getFileHandle(name, { create: true });
      const w = await h.createWritable();
      await w.write(s);
      await w.close();
      window.__h[name] = h;
    }
    window.__sha = async (name) => {
      const f = await (await root.getFileHandle(name)).getFile();
      const d = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
      return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const input = window.__vis('.app')?.querySelector('input[type=file]');
    const dt = new DataTransfer();
    dt.items.add(await window.__h[Object.keys(files)[0]].getFile());
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, files);
  t.assert(await until(page, () => !!window.__vis('.hg') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'huge mode opens the stored file');
}

const toasts = (page) => page.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent ?? ''));
const toasted = (page, re) => until(page, (s) => [...document.querySelectorAll('.toast')].some((e) => new RegExp(s).test(e.textContent ?? '')), re.source, { timeout: 10_000 });
const shaOf = (page, name) => page.evaluate((n) => window.__sha(n), name);

async function editName(page, i, name) {
  await selectPath(page, `$.users[${i}].name`);
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box .hg-box-in.mono'), null);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  await until(page, () => /Edited · \d+ change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
}

test('huge edit: without the file\'s handle Save asks; Overwrite writes only into the opened file, picked again and checked', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openStored(t, { 'mine.json': text, 'other.json': text });
  await editName(page, 2, 'Grace');
  const want = structuredClone(doc);
  want.users[2].name = 'Grace';
  t.check(!/Save to the file/.test(await page.evaluate(() => window.__vis('.hg-editbar .btn.primary')?.dataset.tip ?? '')), 'Save doesn\'t say it writes into the file');
  // Asked; Esc: nothing.
  await page.keyboard.press(`${MOD}+s`);
  t.assert(await until(page, () => /Save changes to mine\.json/.test(window.__vis('.hg-modal [role=dialog]')?.textContent ?? ''), null), 'Ctrl+S asks', await page.evaluate(() => window.__vis('.hg-modal')?.textContent));
  t.check(await page.evaluate(() => document.activeElement?.textContent === 'Overwrite mine.json…'), 'Overwrite focused', await page.evaluate(() => document.activeElement?.textContent));
  t.check(/Save as a new file…/.test(await page.evaluate(() => window.__vis('.hg-modal')?.textContent ?? '')), 'and Save as a new file');
  await page.keyboard.press('Escape');
  t.check(await until(page, () => !window.__vis('.hg-modal'), null), 'Esc: closed');
  // Another file picked to overwrite: said so, nothing written anywhere.
  await page.evaluate(() => {
    window.__picks = [];
    window.showOpenFilePicker = async () => (window.__picks.push('open'), [window.__h['other.json']]);
    window.showSaveFilePicker = async () => (window.__picks.push('save'), window.__h['other.json']);
  });
  await page.keyboard.press(`${MOD}+s`);
  await until(page, () => !!window.__vis('.hg-modal'), null);
  await page.locator('.hg-modal .btn', { hasText: 'Overwrite' }).click();
  t.check(await toasted(page, /That isn't mine\.json as it was opened: nothing was written/), 'another file: said so', await toasts(page));
  t.check((await shaOf(page, 'mine.json')) === sha(text) && (await shaOf(page, 'other.json')) === sha(text), 'nothing written to either file');
  t.check(/Edited · 1 change/.test(await edited(page)), 'still edited', await edited(page));
  t.check((await page.evaluate(() => window.__picks.join())) === 'open', 'only the open picker', await page.evaluate(() => window.__picks.join()));
  // The opened file picked: written in place (SHA-256), the document then reads it.
  await page.evaluate(() => (window.showOpenFilePicker = async () => (window.__picks.push('open'), [window.__h['mine.json']])));
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+s`);
  await until(page, () => !!window.__vis('.hg-modal'), null);
  await page.locator('.hg-modal .btn', { hasText: 'Overwrite' }).click();
  t.check(await toasted(page, /Saved mine\.json/), 'saved, said so', await toasts(page));
  t.check(await until(page, () => !window.__vis('.hg-edited') && !window.__vis('.hg-saving'), null, { timeout: 20_000 }), 'nothing unsaved');
  t.check((await shaOf(page, 'mine.json')) === sha(JSON.stringify(want, null, 2)), 'the file holds the edited document (SHA-256)');
  t.check((await shaOf(page, 'other.json')) === sha(text), 'the other file untouched');
  t.check(!(await page.evaluate(() => window.__picks.includes('save'))), 'the save picker never used');
  // Its handle known now: the next Save writes in place without asking.
  await editName(page, 3, 'Linus');
  want.users[3].name = 'Linus';
  t.check(/Save to the file/.test(await page.evaluate(() => window.__vis('.hg-editbar .btn.primary')?.dataset.tip ?? '')), 'Save now says it writes into the file');
  await page.keyboard.press(`${MOD}+s`);
  t.check(await until(page, () => !window.__vis('.hg-edited') && !window.__vis('.hg-saving') && !window.__vis('.hg-modal'), null, { timeout: 20_000 }), 'saved without asking');
  t.check((await shaOf(page, 'mine.json')) === sha(JSON.stringify(want, null, 2)), 'in place again (SHA-256)');
});

test('huge edit: Save as a new file suggests another name; the opened file emptied by the save picker stops the save', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openStored(t, { 'mine.json': text });
  await editName(page, 2, 'Grace');
  const want = structuredClone(doc);
  want.users[2].name = 'Grace';
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    window.showSaveFilePicker = async (o) => ((window.__suggested = o.suggestedName), root.getFileHandle('new.json', { create: true }));
  });
  await page.keyboard.press(`${MOD}+s`);
  await until(page, () => !!window.__vis('.hg-modal'), null);
  await page.locator('.hg-modal .btn', { hasText: 'Save as a new file' }).click();
  t.check(await toasted(page, /Saved as new\.json/), 'saved as, said so', await toasts(page));
  t.check((await page.evaluate(() => window.__suggested)) === 'mine (edited).json', 'another name suggested', await page.evaluate(() => window.__suggested));
  t.check((await shaOf(page, 'new.json')) === sha(JSON.stringify(want, null, 2)), 'the new file holds the edited document (SHA-256)');
  t.check((await shaOf(page, 'mine.json')) === sha(text), 'the opened file untouched');
  t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), 'still edited (a new file keeps the edits)', await edited(page));
  // The opened file picked in the save picker anyway, not emptied: nothing written, Overwrite is the way to it.
  await page.evaluate(() => (window.showSaveFilePicker = async () => window.__h['mine.json']));
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+s`);
  await until(page, () => !!window.__vis('.hg-modal'), null);
  await page.locator('.hg-modal .btn', { hasText: 'Save as a new file' }).click();
  t.check(await toasted(page, /This is the file you opened: choose Overwrite mine\.json… instead/), 'the opened file picked: said to use Overwrite', await toasts(page));
  t.check((await shaOf(page, 'mine.json')) === sha(text), 'nothing written to it');
  t.check(/Edited · 1 change/.test(await edited(page)), 'still edited', await edited(page));
  // The opened file picked in the save picker anyway, and emptied by it (as Chromium may): nothing written, said why.
  await page.evaluate(() => {
    window.showSaveFilePicker = async () => {
      const h = window.__h['mine.json'];
      const w = await h.createWritable();
      await w.close();
      return h;
    };
  });
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+Shift+s`);
  t.check(await toasted(page, /Nothing was written: mine\.json has changed since it was opened/), 'stopped, said why', await toasts(page));
  t.check(!(await page.evaluate(() => !!window.__vis('.hg-saving'))), 'no save ran');
  t.check((await page.evaluate(async () => (await window.__h['mine.json'].getFile()).size)) === 0, '(the stub emptied it)');
});

test('huge edit: unsaved edits kept, offered again when the file is opened again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  // (Kept a second after the last edit.)
  await page.waitForTimeout(1500);
  page.on('dialog', (d) => void d.accept());
  await page.reload();
  await openHuge(t, path);
  t.assert(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered', await page.evaluate(() => window.__vis('.hg')?.textContent?.slice(0, 200)));
  await page.locator('.hg-restore .btn.primary').click();
  t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'restored: edited, one change', await edited(page));
  await selectPath(page, '$.users[5]');
  t.check(await until(page, () => /\{2\}/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'the edit is there ($.users[5] has no name)', await selRow(page));
  await page.locator('#hg-tree').focus();
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => !window.__vis('.hg-edited'), null), 'and undo goes on from it');
});

test('huge edit: another file opened right after an edit: the edit is kept (said once it is), offered again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  // At once (not a second later, when the core keeps a session anyway): closing keeps it first.
  const other = join(dir, 'other.json');
  writeFileSync(other, JSON.stringify({ other: true }));
  await openHuge(t, other);
  t.check(await toasted(page, /Your 1 unsaved change to users\.json is kept: reopen it to restore it/), 'said kept', await toasts(page));
  await openHuge(t, path);
  t.check(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered again');
});

// REVIEW-2 (suspicion): the newest key typed in the Format view, then another file opened at once: it is taken in
// before the document closes, and kept with the rest.
test('huge edit: a key typed in the Format view right before another file is opened is kept with the rest', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await editFormatAt(page, '"user 7"');
  const want = text.split('\n').findIndex((l) => l.includes('"user 7"')) + 1;
  await until(page, (n) => new RegExp(`Ln ${n},`).test(window.__vis('.statusbar .cursor')?.textContent ?? ''), want);
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  // The key, and in the same task the next file: no frame between them.
  await page.evaluate(() => {
    document.execCommand('insertText', false, 'Q');
    const input = window.__vis('.app')?.querySelector('input[type=file]');
    const dt = new DataTransfer();
    dt.items.add(new File(['[2]'], 'other-key.json', { type: 'application/json' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  t.check(await toasted(page, /Your 1 unsaved change to users\.json is kept/), 'said kept', await toasts(page));
  await openHuge(t, path);
  t.assert(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered');
  await page.locator('.hg-restore .btn.primary').click();
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 });
  await selectPath(page, '$.users[7].name');
  t.check(/"user 7Q"/.test(await selRow(page)), 'the key is in the kept edits', await selRow(page));
});

// REVIEW-2 #1: a kept session is offered before anything is edited, and never after: Restore would splice its edits
// (made on the file as opened) into the new ones. The file's text open in the editor isn't an edit.
test('huge edit: the Restore banner goes on the first edit, not when the text editor has the keys', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.waitForTimeout(1500);
  page.on('dialog', (d) => void d.accept());
  await page.reload();
  await openHuge(t, path);
  t.assert(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered');
  t.check(/Editing first discards them/.test(await page.evaluate(() => window.__vis('.hg-restore')?.textContent ?? '')), 'and says what editing first does');
  if (process.env.HUGE_SHOTS) await page.screenshot({ path: join(process.env.HUGE_SHOTS, `r9-restore-${t.engine}.png`) });
  // The text editor with the keys, nothing typed: the banner stays.
  await editFormatAt(page, '"user 9"');
  await page.waitForTimeout(800);
  t.check(!!(await page.evaluate(() => window.__vis('.hg-restore'))), 'the banner stays');
  t.check(!(await edited(page)), 'nothing edited');
  // An edit of the user's own: the banner goes, the kept edit isn't spliced in.
  await selectPath(page, '$.users[7].name');
  await page.keyboard.press('Delete');
  t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), 'edited', await edited(page));
  t.check(await until(page, () => !window.__vis('.hg-restore'), null), 'the banner goes on the first edit');
  t.check(await toasted(page, /Discarded the 1 kept change/), 'and says the kept change was discarded', await toasts(page));
  await selectPath(page, '$.users[5]');
  t.check(/\{3\}/.test(await selRow(page)), '$.users[5] as the file has it (the kept edit not put in)', await selRow(page));
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => !window.__vis('.hg-edited'), null), 'undone');
  t.check(!(await page.evaluate(() => window.__vis('.hg-restore'))), 'and not offered again');
  // Editing on was the answer: these edits are kept now, not the earlier ones.
  await page.keyboard.press(`${MOD}+Shift+z`);
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  const other = join(dir, 'other-restore.json');
  writeFileSync(other, '[3]');
  await openHuge(t, other);
  t.check(await toasted(page, /Your 1 unsaved change to users\.json is kept/), 'the new edit said kept', await toasts(page));
  await openHuge(t, path);
  t.assert(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered on reopening');
  await page.locator('.hg-restore .btn.primary').click();
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 });
  await selectPath(page, '$.users[7]');
  t.check(/\{2\}/.test(await selRow(page)), 'the new edit put back ($.users[7] has no name)', await selRow(page));
  await selectPath(page, '$.users[5]');
  t.check(/\{3\}/.test(await selRow(page)), 'not the earlier one', await selRow(page));
});

test('huge edit: with the file\'s text in the editor, the palette\'s Delete removes the value at the caret; typing goes on', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await editFormatAt(page, '"user 7"');
  // (The caret on the match's line before the keys.)
  const want = text.split('\n').findIndex((l) => l.includes('"user 7"')) + 1;
  t.assert(await until(page, (n) => new RegExp(`Ln ${n},`).test(window.__vis('.statusbar .cursor')?.textContent ?? ''), want), 'the caret at the match', await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent));
  // (The value at the caret is selected once it rests.)
  await page.waitForTimeout(600);
  await page.keyboard.press(`${MOD}+k`);
  await until(page, () => !!document.querySelector('dialog.palette')?.open, null);
  await page.keyboard.type('Delete');
  await until(page, () => /Delete/.test(document.querySelector('dialog.palette [role=option][aria-selected=true]')?.textContent ?? ''), null);
  await page.keyboard.press('Enter');
  t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), 'the palette\'s Delete is made', await edited(page));
  t.check(await until(page, () => { const v = document.querySelector('.hg-fe .ed textarea')?.value ?? ''; return v.includes('"id": 7,') && !v.includes('"user 7"'); }, null), 'the editor shows the value gone', (await feText(page)).match(/"id": 7,[^}]*/)?.[0]);
  t.check(await until(page, () => !!document.activeElement?.closest('.hg-fe'), null), 'the editor has the keys again');
  // Typing goes on, at the right bytes.
  await editFormatAt(page, '"user 8"');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type(' X');
  await selectPath(page, '$.users[8].name');
  t.check(await until(page, () => /"user 8 X"/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'typed where it was', await selRow(page));
  await selectPath(page, '$.users[7]');
  t.check(/\{2\}/.test(await selRow(page)), '$.users[7] without its name', await selRow(page));
  await selectPath(page, '$.users[2]');
  t.check(/\{3\}/.test(await selRow(page)), '$.users[2] still there', await selRow(page));
});

// REVIEW-2 (suspicion): the Shape panel's go-to buttons hold byte offsets of the version it read; after an edit they
// would land on another value. They wait for the shape to be read again.
test('huge edit: after an edit, the Shape panel\'s go-to buttons wait for it to be read again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  const tab = (id) => page.evaluate((id) => window.__vis(`.hg [role=tab][aria-controls=${id}]`)?.click(), id);
  await tab('hg-shape');
  t.assert(await until(page, () => /read in/.test(document.querySelector('#hg-shape .hs-status')?.textContent ?? ''), null, { timeout: 30_000 }), 'the shape is read');
  await page.locator('#hg-shape .hs-row', { has: page.locator('.hs-path', { hasText: /^name$/ }) }).click();
  const first = page.locator('#hg-shape .hs-detail .hs-link', { hasText: 'First' }).first();
  t.check(await first.isEnabled(), 'First, before an edit');
  await first.click();
  t.check(await until(page, () => window.__vis('.hg .vmain .path')?.textContent === '$.users[0].name', null), 'goes to $.users[0].name', await page.evaluate(() => window.__vis('.hg .vmain .path')?.textContent));
  // An edit that moves every byte after it.
  await selectPath(page, '$.meta');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await tab('hg-shape');
  t.check(await until(page, () => /edited since/.test(document.querySelector('#hg-shape .hs-status')?.textContent ?? ''), null), 'the panel says it was edited since');
  t.check(await first.isDisabled(), 'First waits for the shape to be read again');
  const vals = await page.evaluate(() => [...document.querySelectorAll('#hg-shape .hs-detail .hs-val')].map((b) => b.disabled));
  t.check(vals.length > 0 && vals.every(Boolean), 'and so do the values', vals);
});

// REVIEW-2 #2: a byte that isn't UTF-8 (Latin-1 é) shifted every position after it; typing in the Format view after
// it wrote at the wrong bytes ("PaXris"). Positions are the bytes' now.
test('huge edit: typed in the Format view after a byte that isn\'t UTF-8: written where it was typed', async (t) => {
  const { page } = t;
  const latin = join(dir, 'latin1.json');
  writeFileSync(latin, Buffer.concat([Buffer.from('{\n  "name": "caf', 'latin1'), Buffer.from([0xe9]), Buffer.from('",\n  "city": "Paris"\n}\n', 'latin1')]));
  await t.open('/');
  await openHuge(t, latin);
  await editFormatAt(page, 'Paris');
  await until(page, () => /Ln 3,/.test(window.__vis('.statusbar .cursor')?.textContent ?? ''), null);
  // (The caret at the match: before "Paris".)
  await page.keyboard.press('Home');
  await page.keyboard.press('End');
  for (let k = 0; k < 6; k++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  await until(page, () => !document.querySelector('.hg-fe'), null);
  await selectPath(page, '$.city');
  t.check(/"XParis"/.test(await selRow(page)), 'X before Paris', await selRow(page));
  t.check(/Valid JSON/.test(await page.evaluate(() => window.__vis('.hg-sb')?.textContent ?? '')), 'still valid');
});

// REVIEW-2 #6: a broken document all read: the Format view's editing window was cut before the error's line, so it
// couldn't be fixed by typing. It holds the error's line and the lines after it.
test('huge edit: a broken file: Go to error, F2, the error\'s line in the editor, fixed by typing', async (t) => {
  const { page } = t;
  const recs = Array.from({ length: 5000 }, (_, i) => `  {"id": ${i}, "name": "user ${i}"}`);
  recs[20] = '  {"id": 20 "name": "user 20"}';
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '[\n' + recs.join(',\n') + '\n]\n');
  await t.open('/');
  await page.evaluate(() => localStorage.setItem('tk:hugeMin', '0'));
  await page.locator('.app:visible input[type=file]').setInputFiles(broken);
  t.assert(await until(page, () => /(Invalid|Not strict) JSON/.test(window.__vis('.hg .banner')?.textContent ?? ''), null, { timeout: 15_000 }), 'the error said');
  await page.locator('.hg .banner .btn', { hasText: 'Go to error' }).click();
  // (Go to error moves the file's current line, on the left, once it has drawn; F2 edits there: under load, pressed
  // before that, it opened at line 1 (WebKit night run, load 7).)
  await until(page, () => (document.querySelector('#hg-raw .hg-cur')?.textContent ?? '').includes('"id": 20 "name"'), null, { timeout: 10_000 });
  await page.locator('#hg-raw').focus();
  await page.keyboard.press('F2');
  t.assert(await until(page, () => /Ln 22,/.test(window.__vis('.statusbar .cursor')?.textContent ?? ''), null, { timeout: 10_000 }), 'editing at the error\'s line', await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent));
  const shown = await page.evaluate(() => document.querySelector('.hg-fe textarea')?.value ?? '');
  t.check(/"id": 20 "name"/.test(await page.evaluate(() => [...document.querySelectorAll('.hg-fe .ed-body')].map((e) => e.textContent).join(''))) || shown.includes('"id": 20 "name"'), 'the error\'s line is in the editor');
  // The caret at the error: a comma before it fixes it.
  await page.keyboard.type(',');
  await page.keyboard.press('Escape');
  t.check(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? '') && !window.__vis('.hg .banner'), null, { timeout: 10_000 }), 'fixed: valid', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
});

// REVIEW-2 #7, the UI's part: where a container's name repeats ({"a": {…}, "a": {…}}), an edit in the second "a"
// changes the value selected in the tree, not the one under the first "a" (the tree's index path goes with it).
test('huge edit: duplicate names: an edit inside the second of two members named alike changes that one', async (t) => {
  const { page } = t;
  const dup = join(dir, 'dup.json');
  writeFileSync(dup, '{\n  "a": {"x": 1},\n  "a": {"x": 2}\n}\n');
  await t.open('/');
  await page.evaluate(() => localStorage.setItem('tk:hugeMin', '0'));
  await page.locator('.app:visible input[type=file]').setInputFiles(dup);
  t.assert(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'huge mode opens');
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-tree]')?.click());
  await until(page, () => !!document.querySelector('#hg-tree .tv-r, #hg-tree [role=treeitem]'), null);
  await page.locator('#hg-tree').focus();
  // root, a, a: the second a, opened, its x.
  await page.keyboard.press('Home');
  for (const k of ['ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowDown']) await page.keyboard.press(k);
  t.assert(await until(page, () => /^x:\s*2/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'the second a\'s x selected', await selRow(page));
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box .hg-box-in'), null);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  // (The file as written, on the left: its editor's text once read.)
  const doc = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 300));
    return document.querySelector('.hg-fe .ed textarea')?.value ?? document.querySelector('#hg-raw')?.textContent ?? '';
  });
  t.check(/"a": \{"x": 1\}.*"a": \{"x": 99\}/s.test(doc), 'the second a\'s x is 99, the first unchanged', doc.slice(0, 200));
});

// REVIEW-2 #9: a .gz file's decompressed copy is new at every open; its session is keyed on the .gz file's facts, so
// reopening the .gz offers it. Saving a copy never offers to overwrite "the opened file" (it isn't the user's).
const gzPath = join(dir, 'users.json.gz');
writeFileSync(gzPath, gzipSync(text));

test('huge edit: a .json.gz edited, another file opened: reopening the .gz offers the edits; Save makes a new file', async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    if (t.engine === 'chromium') {
      await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        window.__picks = [];
        window.showOpenFilePicker = async () => (window.__picks.push('open'), []);
        window.showSaveFilePicker = async (o) => (window.__picks.push(`save ${o.suggestedName}`), root.getFileHandle('gz-out.json', { create: true }));
      });
    }
    await openHuge(t, gzPath);
    t.check((await page.evaluate(() => window.__vis('.hg-file .fname')?.textContent ?? '')).startsWith('users.json'), 'named without .gz', await page.evaluate(() => window.__vis('.hg-file .fname')?.textContent));
    await selectPath(page, '$.users[5].name');
    await page.keyboard.press('Delete');
    await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
    const other = join(dir, 'other-gz.json');
    writeFileSync(other, '[1]');
    await openHuge(t, other);
    t.check(await toasted(page, /Your 1 unsaved change to users\.json is kept/), 'said kept', await toasts(page));
    await openHuge(t, gzPath);
    t.check(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'reopening the .gz offers them');
    await page.locator('.hg-restore .btn.primary').click();
    t.check(await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'restored', await edited(page));
    if (t.engine === 'chromium') {
      await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press(`${MOD}+s`);
      t.check(await toasted(page, /Saved as gz-out\.json/), 'Save: a new file, not asked to overwrite', await toasts(page));
      t.check((await page.evaluate(() => window.__picks.join())) === 'save users (edited).json', 'the save picker only, another name', await page.evaluate(() => window.__picks.join()));
    }
  } finally {
    await t.cleanup?.();
  }
});

// Screenshots for review (HUGE_SHOTS names a folder): the edit box, the edit menu, the text dialog, the file bar
// with edits, asking before closing; light and dark, desktop and phone.
for (const [name, opts] of [
  ['desktop-light', {}],
  ['desktop-dark', { dark: true }],
  ['mobile-light', { mobile: true, width: 390, height: 844 }],
  ['mobile-dark', { mobile: true, dark: true, width: 390, height: 844 }],
]) {
  test(`huge edit: screenshots ${name}`, { ...opts, engines: ['chromium'], tags: ['shots'] }, async (t) => {
    const out = process.env.HUGE_SHOTS;
    if (!out) return t.log('HUGE_SHOTS not set: no screenshots');
    mkdirSync(out, { recursive: true });
    const { page } = t;
    const shot = async (file) => {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 250))));
      await page.screenshot({ path: join(out, `r5-${name}-${file}.png`) });
    };
    await t.open('/');
    await openHuge(t, path);
    // (A phone has the views in a drop-down.)
    await page.evaluate(() => {
      const tab = window.__vis('.hg [role=tab][aria-controls=hg-tree]');
      if (tab) return tab.click();
      const pick = window.__vis('.hg .tabs-pick select');
      pick.value = 'tree';
      pick.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await selectPath(page, '$.users[1].name');
    await page.keyboard.press('F2');
    await until(page, () => !!document.querySelector('.hg-box'), null);
    await shot('box');
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.type('12a');
    await page.locator('.hg-box select.hg-box-kind').selectOption('number');
    await page.keyboard.press('Enter');
    await until(page, () => !!document.querySelector('.hg-box-err'), null);
    await shot('box-error');
    await page.keyboard.press('Escape');
    await until(page, () => !document.querySelector('.hg-box'), null);
    await page.locator('#hg-tree').focus();
    await page.keyboard.press('Delete');
    t.check(await until(page, () => !!window.__vis('.hg-editbar .btn.primary:not(:disabled)'), null), 'edited');
    await shot('edited');
    await page.locator('#hg-tree').focus();
    await page.keyboard.press('Shift+F10');
    await until(page, () => !!document.querySelector('.hg-menu'), null);
    await shot('menu');
    await page.keyboard.press('Escape');
    await selectPath(page, '$.users[3]');
    await page.keyboard.press(`${MOD}+e`);
    await until(page, () => /Valid JSON/.test(document.querySelector('.hg-te-check')?.textContent ?? ''), null, { timeout: 10_000 });
    await shot('text');
    await page.keyboard.press('Escape');
    await until(page, () => !document.querySelector('.hg-te'), null);
    // The Format view's text edited (round 6).
    await editFormatAt(page, '"user 4"');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(' edited');
    await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
    await shot('format-edit');
    await page.keyboard.press('Escape');
    await until(page, () => !document.querySelector('.hg-fe'), null);
    // Save without the file's handle asks where (round 8).
    await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press(`${MOD}+s`);
    t.check(await until(page, () => !!window.__vis('.hg-modal [role=dialog]'), null), 'Save asks');
    await shot('save-ask');
    await page.keyboard.press('Escape');
    await until(page, () => !window.__vis('.hg-modal'), null);
    await page.locator('.hg-file .btn.icon[aria-label="Close file"]').click();
    t.check(await until(page, () => !!document.querySelector('.hg-confirm'), null), 'closing asks first');
    await shot('confirm');
  });
}

/** The Format view's text being edited: its lines' numbers in the gutter, and the editor's text. */
const feGutter = (page) => page.evaluate(() => [...document.querySelectorAll('.hg-fe .ed-gl > div')].map((d) => Number(d.textContent)));
const feText = (page) => page.evaluate(() => document.querySelector('.hg-fe .ed textarea')?.value ?? '');

/** The Format view at the line of `needle` (Find), then editing the file's text there (F2): the caret at that line's value. */
async function editFormatAt(page, needle) {
  // (A phone has the views in a drop-down.)
  await page.evaluate(() => {
    const tab = window.__vis('.hg [role=tab][aria-controls=hg-format]');
    if (tab) return tab.click();
    const pick = window.__vis('.hg .tabs-pick select');
    pick.value = 'format';
    pick.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+f`);
  await page.locator('.hg .findbar input').fill(needle);
  // (The current line is the match's: a selection made elsewhere had put it on its own line first.)
  await until(page, (n) => (document.querySelector('#hg-format .hg-cur')?.textContent ?? '').includes(n), needle);
  await page.keyboard.press('Escape');
  await page.locator('#hg-format').focus();
  await page.keyboard.press('F2');
  // (Its keys once the editor has them.)
  await until(page, () => !!document.activeElement?.closest('.hg-fe') && /Ln [\d,]+, Col/.test(window.__vis('.statusbar .cursor')?.textContent ?? ''), null, { timeout: 10_000 });
}

test('huge edit: the Format view\'s text edited in place: numbered as the file, typing one change, undo, the error marked', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  const lineOf = (s) => text.split('\n').findIndex((l) => l.includes(s)) + 1;
  await editFormatAt(page, '"user 120"');
  const nums = await feGutter(page);
  const want = lineOf('"user 120"');
  t.check(nums.length > 0 && nums.includes(want) && Math.min(...nums) > 1, 'the gutter numbers the file\'s lines', `${want} in ${nums.slice(0, 3)}…`);
  t.check(new RegExp(`Ln ${want.toLocaleString('en-US')}, Col`).test(await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent ?? '')), 'the caret at that line', await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent));
  // Typing at the end of the name: one change (joined), the document has it.
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('XYZ');
  t.check(await until(page, () => /Edited · \d+ change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'edited', await edited(page));
  t.check(/"user 120XYZ",/.test(await feText(page)), 'the editor shows it');
  // Undo (Ctrl+Z in the editor: the document's undo), redo.
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => /"user 120",/.test(document.querySelector('.hg-fe .ed textarea')?.value ?? '') && !window.__vis('.hg-edited'), null, { timeout: 10_000 }), 'undone at once (the typing was one step)', (await feText(page)).match(/"user 120[^"]*"/)?.[0]);
  await page.keyboard.press(`${MOD}+Shift+z`);
  t.check(await until(page, () => /"user 120XYZ",/.test(document.querySelector('.hg-fe .ed textarea')?.value ?? ''), null, { timeout: 10_000 }), 'redone');
  // Broken: a comma removed at the line's end. The file says where; the editor marks it.
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  t.check(await until(page, () => /(Invalid JSON|Not strict JSON)Ln \d+, Col \d+/.test(window.__vis('.hg .banner')?.textContent ?? ''), null, { timeout: 10_000 }), 'the error, where', await page.evaluate(() => window.__vis('.hg .banner')?.textContent));
  t.check(await until(page, () => !!document.querySelector('.hg-fe .ed .me'), null), 'marked in the editor');
  await page.keyboard.type(',');
  t.check(await until(page, () => !window.__vis('.hg .banner') && !document.querySelector('.hg-fe .ed .me'), null, { timeout: 10_000 }), 'fixed: valid again');
  // A paste too big for the window: said why, nothing pasted.
  // (A paste event with its data, on what has the keys, as harness/lib/app.mjs `paste` does: headless browsers
  // don't hand a written clipboard to Ctrl+V.)
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'x'.repeat(9 << 20));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    // (Firefox gives a constructed paste event a clipboardData of its own, empty: the data set on the event itself.)
    Object.defineProperty(ev, 'clipboardData', { value: dt });
    (document.activeElement ?? document.querySelector('.hg-fe .ed textarea')).dispatchEvent(ev);
  });
  t.check(await until(page, () => [...document.querySelectorAll('.toast')].some((e) => /Paste up to 8\.0\sMB at a time here \(this is 9\.0\sMB\)/.test(e.textContent ?? '')), null), 'a paste over 8 MB: said why', await page.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent)));
  // Esc: the keys to the view, the editor still there; the views have read the edit in the pause.
  await page.keyboard.press('Escape');
  t.check(await until(page, () => !!document.querySelector('.hg-fe') && !document.activeElement?.closest('.hg-fe') && !!document.activeElement?.closest('.hg'), null), 'Esc: the keys to the view');
  await selectPath(page, '$.users[120].name');
  // (The tree is read again after the edit: its rows are placeholders until their pages come, ~10–200 ms here,
  // longer on a CI runner, where a read at once got "" (run 42047884451, WebKit).)
  const t0 = Date.now();
  const filled = await until(page, () => /"user 120XYZ"/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null, { timeout: 10_000 });
  t.check(filled, 'the tree reads the edit', `${await selRow(page)} (${Date.now() - t0} ms)`);
});

test('huge edit: typed in the Format view, saved in place: the file\'s SHA-256 is the edited text\'s', { engines: ['chromium'] }, async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    await page.evaluate(async (text) => {
      localStorage.setItem('tk:hugeMin', '0');
      const root = await navigator.storage.getDirectory();
      const h = await root.getFileHandle('typed.json', { create: true });
      const w = await h.createWritable();
      await w.write(text);
      await w.close();
      window.showOpenFilePicker = async () => [h];
    }, text);
    await openHuge(t, path);
    await page.locator('.hg-file [aria-label="Input options"]').click();
    await page.locator('.hg-file [role=menuitem]', { hasText: 'Open file' }).click();
    t.assert(await until(page, () => /typed\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? '') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'opened through its handle');
    await editFormatAt(page, '"user 7"');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(' é😀');
    // (Saved at once, as a user might: what was typed since the last paint goes first.)
    await page.keyboard.press(`${MOD}+s`);
    t.check(await until(page, () => [...document.querySelectorAll('.toast')].some((e) => /Saved typed\.json/.test(e.textContent ?? '')), null, { timeout: 10_000 }), 'saved, said so', await page.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent)));
    t.check(await until(page, () => !window.__vis('.hg-edited') && !window.__vis('.hg-saving'), null, { timeout: 20_000 }), 'saved');
    const [got, near] = await page.evaluate(async () => {
      const f = await (await (await navigator.storage.getDirectory()).getFileHandle('typed.json')).getFile();
      const d = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
      const s = await f.text();
      const i = s.indexOf('"user 7');
      return [[...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''), s.slice(i - 40, i + 40)];
    });
    t.check(got === sha(text.replace('"user 7"', '"user 7 é😀"')), 'the file holds the edited text (SHA-256)', near);
  } finally {
    await t.cleanup?.();
  }
});

// REVIEW-3 B2: two lines with Latin-1 bytes selected and indented (Tab) in the Format view, saved in place: only the
// spaces are written; the E9 and EF bytes stay as they were (they were written back as EF BF BD).
test('huge edit: lines with bytes that aren\'t UTF-8 indented in the Format view: only the spaces change', { engines: ['chromium'] }, async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    const bytes = [...Buffer.from('[\n  {"name": "caf'), 0xe9, ...Buffer.from('"},\n  {"name": "na'), 0xef, ...Buffer.from('ve"},\n  {"name": "x"}\n]\n')];
    await page.evaluate(async (bytes) => {
      localStorage.setItem('tk:hugeMin', '0');
      const root = await navigator.storage.getDirectory();
      const h = await root.getFileHandle('latin.json', { create: true });
      const w = await h.createWritable();
      await w.write(new Uint8Array(bytes));
      await w.close();
      window.showOpenFilePicker = async () => [h];
    }, bytes);
    await openHuge(t, path);
    await page.locator('.hg-file [aria-label="Input options"]').click();
    await page.locator('.hg-file [role=menuitem]', { hasText: 'Open file' }).click();
    t.assert(await until(page, () => /latin\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? '') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'opened through its handle');
    await editFormatAt(page, 'caf');
    await until(page, () => /Ln 2,/.test(window.__vis('.statusbar .cursor')?.textContent ?? ''), null);
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('Tab');
    await page.keyboard.press(`${MOD}+s`);
    t.check(await toasted(page, /Saved latin\.json/), 'saved', await toasts(page));
    const got = await page.evaluate(async () => [...new Uint8Array(await (await (await (await navigator.storage.getDirectory()).getFileHandle('latin.json')).getFile()).arrayBuffer())]);
    const want = [...Buffer.from('[\n    {"name": "caf'), 0xe9, ...Buffer.from('"},\n    {"name": "na'), 0xef, ...Buffer.from('ve"},\n  {"name": "x"}\n]\n')];
    t.check(Buffer.compare(Buffer.from(got), Buffer.from(want)) === 0, 'the two lines indented, E9 and EF as they were', Buffer.from(got).toString('latin1'));
  } finally {
    await t.cleanup?.();
  }
});

// REVIEW-3 B3: the second of two members named alike, reached by Find (not the tree's cursor): its edits and the
// insert into it go there, not to the first of that name.
test('huge edit: duplicate names: a value found with Find, deleted; a value inserted into the second "a"', async (t) => {
  const { page } = t;
  const dup = join(dir, 'dup-find.json');
  writeFileSync(dup, '{\n  "a": {"v": 1},\n  "a": {"v": 22}\n}\n');
  await t.open('/');
  await page.evaluate(() => localStorage.setItem('tk:hugeMin', '0'));
  await page.locator('.app:visible input[type=file]').setInputFiles(dup);
  t.assert(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'huge mode opens');
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-tree]')?.click());
  await until(page, () => !!document.querySelector('#hg-tree [role=treeitem], #hg-tree .tv-r'), null);
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+f`);
  await page.locator('.hg .findbar input').fill('22');
  t.assert(await until(page, () => /^v:\s*22/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null), 'Find selects the second a\'s v', await selRow(page));
  await page.keyboard.press('Escape');
  await page.locator('#hg-tree').focus();
  // Insert after it (in the second "a"), then delete it.
  await page.keyboard.press(`${MOD}+Enter`);
  await until(page, () => !!document.querySelector('.hg-box'), null);
  await page.locator('.hg-box input[aria-label="Name"]').fill('n');
  await page.locator('.hg-box .hg-box-kind').selectOption('number');
  await page.locator('.hg-box [aria-label="Value"]').fill('3');
  await page.locator('.hg-box [aria-label="Value"]').press('Enter');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.locator('.hg-file').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+f`);
  await page.locator('.hg .findbar input').fill('22');
  await until(page, () => /^v:\s*22/.test(document.querySelector('#hg-tree #htv-sel')?.textContent ?? ''), null);
  await page.keyboard.press('Escape');
  await page.locator('#hg-tree').focus();
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 2 changes/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  const doc = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 300));
    return document.querySelector('.hg-fe .ed textarea')?.value ?? document.querySelector('#hg-raw')?.textContent ?? '';
  });
  t.check(/"a": \{"v": 1\}.*"a": \{\s*"n": 3\s*\}/s.test(doc), 'the first "a" as it was; the second has n, not v', doc.slice(0, 200));
});

// Core round 8: one tab keeps a file's edits at a time (a Web Lock per file). A second tab on the same file says so
// calmly in its file bar; when the first closes, the second, unedited, is offered what the first kept; edited, it
// says the other tab's changes are kept, not its own. REVIEW-3 C5: the first edit's "Discarded · Undo".
test('huge edit: the same file in two tabs: the second says its edits aren\'t kept; then the first tab\'s are offered', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.waitForTimeout(1500);
  // A second tab, the same file.
  const b = await page.context().newPage();
  const tb = { ...t, page: b };
  await b.goto(page.url());
  await openHuge(tb, path);
  t.check(await until(b, () => /Open in another tab/.test(window.__vis('.hg-keep')?.textContent ?? ''), null, { timeout: 10_000 }), 'the second tab says it', await b.evaluate(() => window.__vis('.hg-file')?.textContent));
  t.check(/aren’t kept while users\.json is open in another tab/.test(await b.evaluate(() => window.__vis('.hg-keep')?.dataset.tip ?? '')), 'its tip says why');
  if (process.env.HUGE_SHOTS) {
    await b.locator('.hg-keep').hover();
    await b.waitForTimeout(600);
    await b.screenshot({ path: join(process.env.HUGE_SHOTS, 'r11-other-tab.png') });
  }
  t.check(!(await page.evaluate(() => !!window.__vis('.hg-keep'))), 'the first tab says nothing');
  // The first tab closes: the second, unedited, is offered what it kept.
  page.on('dialog', (d) => void d.accept());
  await page.close({ runBeforeUnload: true });
  t.check(await until(b, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 15_000 }), 'then the second is offered what the first kept');
  t.check(await until(b, () => !window.__vis('.hg-keep'), null), 'and keeps from now');
  // An edit instead of Restore: discarded, with an Undo that brings the offer back.
  await selectPath(b, '$.users[7].name');
  await b.keyboard.press('Delete');
  t.check(await until(b, () => [...document.querySelectorAll('.toast')].some((e) => /Discarded the 1 kept change/.test(e.textContent ?? '')), null, { timeout: 10_000 }), 'Discarded the 1 kept change', await b.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent)));
  await b.locator('.toast .toast-act', { hasText: 'Undo' }).click();
  t.check(await until(b, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? '') && !window.__vis('.hg-edited'), null, { timeout: 10_000 }), 'Undo: the edit gone, the offer back');
  await b.locator('.hg-restore .btn.primary').click();
  await until(b, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 });
  await selectPath(b, '$.users[5]');
  t.check(/\{2\}/.test(await b.evaluate(() => document.querySelector('#hg-tree #htv-sel')?.textContent ?? '')), 'restored: the first tab\'s edit');
  await b.close();
});

test('huge edit: two tabs, both edited: when the first closes, the second says the other tab\'s changes are the kept ones', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.waitForTimeout(1500);
  const b = await page.context().newPage();
  const tb = { ...t, page: b };
  await b.goto(page.url());
  await openHuge(tb, path);
  await until(b, () => /Open in another tab/.test(window.__vis('.hg-keep')?.textContent ?? ''), null, { timeout: 10_000 });
  await selectPath(b, '$.users[9].name');
  await b.keyboard.press('Delete');
  await until(b, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  page.on('dialog', (d) => void d.accept());
  await page.close({ runBeforeUnload: true });
  t.check(await until(b, () => /Kept in another tab/.test(window.__vis('.hg-keep')?.textContent ?? ''), null, { timeout: 15_000 }), 'the second says the other tab\'s are kept', await b.evaluate(() => window.__vis('.hg-keep')?.textContent));
  t.check(/Another tab kept its changes to users\.json: edits here won’t be kept/.test(await b.evaluate(() => window.__vis('.hg-keep')?.dataset.tip ?? '')), 'its tip says so');
  t.check(!(await b.evaluate(() => !!window.__vis('.hg-restore'))), 'nothing offered over its edits');
  // Another file: its edit couldn't be kept, as close() says.
  const other = join(dir, 'other-tabs.json');
  writeFileSync(other, '[4]');
  await openHuge(tb, other);
  t.check(await until(b, () => [...document.querySelectorAll('.toast')].some((e) => /Your 1 unsaved change to users\.json couldn’t be kept/.test(e.textContent ?? '')), null, { timeout: 10_000 }), 'its close says it couldn\'t be kept', await b.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent)));
  // The first tab's edit is still the file's session.
  await openHuge(tb, path);
  t.check(await until(b, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'reopened: the first tab\'s edit offered');
  await b.close();
});

// REVIEW-4 M1: the first edit made in the Format view's text editing discards an offered session; its toast's Undo,
// clicked with the window still open, leaves text editing, brings the offer back, and Restore puts it back whole.
test('huge edit: "Discarded · Undo" clicked while the Format view is edited: the kept session is offered again, whole', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await selectPath(page, '$.users[6].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 2 changes/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.waitForTimeout(1500);
  page.on('dialog', (d) => void d.accept());
  await page.reload();
  await openHuge(t, path);
  t.assert(await until(page, () => /Restore 2 unsaved changes from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 }), 'offered');
  // The first edit, typed in the Format view.
  await editFormatAt(page, '"user 9"');
  await page.keyboard.press('End');
  await page.keyboard.type('Q');
  t.check(await toasted(page, /Discarded the 2 kept changes/), 'discarded, said so', await toasts(page));
  t.check(!!(await page.evaluate(() => document.querySelector('.hg-fe'))), 'still editing the text');
  await page.locator('.toast .toast-act', { hasText: 'Undo' }).click();
  t.check(await until(page, () => /Restore 2 unsaved changes from/.test(window.__vis('.hg-restore')?.textContent ?? '') && !window.__vis('.hg-edited'), null, { timeout: 10_000 }), 'Undo: offered again, the typed key gone', await toasts(page));
  t.check(await until(page, () => !(document.querySelector('.hg-fe .ed textarea')?.value ?? 'Q').includes('Q'), null), 'the editor without the typed key');
  await page.locator('.hg-restore .btn.primary').click();
  t.check(await until(page, () => /Edited · 2 changes/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'restored: both changes', await edited(page));
  await selectPath(page, '$.users[5]');
  t.check(/\{2\}/.test(await selRow(page)), '$.users[5] as kept', await selRow(page));
  await selectPath(page, '$.users[6]');
  t.check(/\{2\}/.test(await selRow(page)), '$.users[6] as kept', await selRow(page));
  await selectPath(page, '$.users[9].name');
  t.check(/"user 9"/.test(await selRow(page)), 'the typed key not in it', await selRow(page));
});

// REVIEW-4 m4: "Open in another tab" is for another tab holding the file. The same tab opening the file again (its
// previous document still closing, keeping its edits) holds the lock a moment: no note then.
test('huge edit: the same file opened again in the same tab right after an edit: no "Open in another tab"', { engines: ['chromium'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[3].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.evaluate(() => {
    window.__keepSeen = false;
    new MutationObserver(() => {
      if (document.querySelector('.hg-keep')) window.__keepSeen = true;
    }).observe(document.body, { subtree: true, childList: true });
  });
  for (let k = 0; k < 3; k++) {
    await openHuge(t, path);
    await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 10_000 });
  }
  await page.waitForTimeout(2000);
  t.check(!(await page.evaluate(() => window.__keepSeen)), 'never said "Open in another tab"');
  // The file's lock held a moment by someone else (as another tab's sweep does): no note either. Held for good: it
  // shows, once it has lasted a second.
  const name = await page.evaluate(async () => (await navigator.locks.query()).held?.find((l) => l.name?.startsWith('tk-huge:'))?.name ?? '');
  t.assert(!!name, 'the open document holds its file\'s lock', name);
  const other = join(dir, 'other-lock.json');
  writeFileSync(other, '[5]');
  for (const [ms, want] of [
    [600, false],
    [4000, true],
  ]) {
    await openHuge(t, other);
    await page.evaluate(([n, ms]) => {
      window.__keepSeen = false;
      void navigator.locks.request(n, () => new Promise((r) => setTimeout(r, ms)));
    }, [name, ms]);
    await openHuge(t, path);
    await page.waitForTimeout(ms === 600 ? 2000 : 2500);
    t.check((await page.evaluate(() => window.__keepSeen)) === want, want ? 'held for good: said, after a second' : 'held a moment: not said', String(ms));
    await page.waitForTimeout(ms === 600 ? 0 : 2000);
  }
});

// Firefox and Safari (no File System Access pickers): Save downloads the edited document; no dialog, nothing asked.
// The download's SHA-256 is the edited document's (a tree edit, then a key typed in the Format view).
test('huge edit: without the pickers, Save downloads the edited document (tree edit, then typing)', { engines: ['firefox', 'webkit'] }, async (t) => {
  const { page } = t;
  await t.open('/');
  t.assert(!(await page.evaluate(() => 'showOpenFilePicker' in window || 'showSaveFilePicker' in window)), 'no pickers here');
  await openHuge(t, path);
  await selectPath(page, '$.users[2].name');
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box .hg-box-in.mono'), null);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('Grace');
  await page.keyboard.press('Enter');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  const want = structuredClone(doc);
  want.users[2].name = 'Grace';
  const save = async () => {
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), page.keyboard.press(`${MOD}+s`)]);
    t.check(!(await page.evaluate(() => !!window.__vis('.hg-modal'))), 'not asked where');
    t.check(d.suggestedFilename() === 'users.json', 'named as the file', d.suggestedFilename());
    return (await import('node:fs')).readFileSync(await d.path(), 'utf8');
  };
  let got = await save();
  t.check(sha(got) === sha(JSON.stringify(want, null, 2)), 'the download is the edited document (SHA-256)', got.slice(0, 80));
  t.check(/Edited · 1 change/.test(await edited(page)), 'still edited (the file itself is as it was)', await edited(page));
  // A key typed in the Format view, then Save at once: what was typed goes first.
  await editFormatAt(page, '"user 7"');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('X');
  got = await save();
  want.users[7].name = 'user 7X';
  t.check(sha(got) === sha(JSON.stringify(want, null, 2)), 'with the key typed (SHA-256)', got.slice(got.indexOf('"user 7') - 10, got.indexOf('"user 7') + 20));
});

// Round 16: Undo on "Discarded the N kept changes" clicked while a save runs. The toast host clears the toast, and
// the edit can't run till the save ends: the Undo must wait for it, not be lost (a session it could bring back
// would go at close). A file big enough that saving takes a while (~40 MB).
const bigUsers = join(dir, 'users-40mb.json');
if (!existsSync(bigUsers)) writeFileSync(bigUsers, JSON.stringify({ meta: { version: 1 }, users: records(400_000) }, null, 2));

/** The kept session of `p` (one change: $.users[5].name deleted) offered on reopening: its banner up. */
async function offered(t, open) {
  const { page } = t;
  await open();
  await selectPath(page, '$.users[5].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 20_000 });
  await page.waitForTimeout(1500);
  page.on('dialog', (d) => void d.accept());
  await page.reload();
  await open();
  t.assert(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? ''), null, { timeout: 20_000 }), 'offered');
}

/** The first edit (discards the offer: "Discarded · Undo"), then a save started and Undo clicked while it runs. */
async function undoDuringSave(t, save) {
  const { page } = t;
  await selectPath(page, '$.users[7].name');
  await page.keyboard.press('Delete');
  t.assert(await toasted(page, /Discarded the 1 kept change/), 'discarded, with Undo', await toasts(page));
  await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 20_000 });
  // (The save shows its progress; Undo clicked in the frame it does.)
  const clicked = page.evaluate(
    () =>
      new Promise((done) => {
        const end = performance.now() + 20_000;
        const look = () => {
          if (window.__vis('.hg-saving')) {
            const b = [...document.querySelectorAll('.toast .toast-act')].find((x) => x.textContent === 'Undo');
            b?.click();
            return done(!!b);
          }
          if (performance.now() > end) return done(false);
          requestAnimationFrame(look);
        };
        look();
      }),
  );
  await save();
  t.assert(await clicked, 'Undo clicked while saving');
}

test('huge edit: Undo on "Discarded" clicked while a Save as runs: the offer comes back once it ends', { engines: ['chromium'], timeout: 120_000 }, async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    await offered(t, () => openHuge(t, bigUsers));
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      window.showSaveFilePicker = async () => root.getFileHandle('copy-40mb.json', { create: true });
    });
    await undoDuringSave(t, () => page.keyboard.press(`${MOD}+Shift+s`));
    t.check(await toasted(page, /Undo runs once the save ends/), 'said it waits for the save', await toasts(page));
    t.check(await until(page, () => /Restore 1 unsaved change from/.test(window.__vis('.hg-restore')?.textContent ?? '') && !window.__vis('.hg-edited'), null, { timeout: 30_000 }), 'after the save: the edit undone, the offer back', await toasts(page));
    await page.locator('.hg-restore .btn.primary').click();
    await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 20_000 });
    await selectPath(page, '$.users[5]');
    t.check(/\{2\}/.test(await selRow(page)), 'restored: the kept change', await selRow(page));
    await selectPath(page, '$.users[7]');
    t.check(/\{3\}/.test(await selRow(page)), 'not the one undone', await selRow(page));
  } finally {
    await t.cleanup?.();
  }
});

test('huge edit: Undo on "Discarded" clicked while saving in place: said plainly that it can\'t come back', { engines: ['chromium'], timeout: 120_000 }, async (t) => {
  const page = await storagePage(t);
  try {
    await t.open('/');
    // The file opened through its handle (huge mode's Open file), so Save writes into it.
    const text = (await import('node:fs')).readFileSync(bigUsers);
    await page.evaluate(async () => {
      localStorage.setItem('tk:hugeMin', '0');
      const root = await navigator.storage.getDirectory();
      window.__h = await root.getFileHandle('own-40mb.json', { create: true });
      window.showOpenFilePicker = async () => [window.__h];
    });
    // (Written in parts: 40 MB in one evaluate is too much to pass.)
    for (let i = 0; i < text.length; i += 8 << 20) {
      await page.evaluate(
        async ([b64, first]) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const w = await window.__h.createWritable({ keepExistingData: !first });
          if (!first) await w.seek((await window.__h.getFile()).size);
          await w.write(bytes);
          await w.close();
        },
        [text.subarray(i, i + (8 << 20)).toString('base64'), i === 0],
      );
    }
    const open = async () => {
      await page.evaluate(() => {
        localStorage.setItem('tk:hugeMin', '0');
        window.showOpenFilePicker = async () => [window.__h];
      });
      await openHuge(t, path);
      await page.locator('.hg-file [aria-label="Input options"]').click();
      await page.locator('.hg-file [role=menuitem]', { hasText: 'Open file' }).click();
      t.assert(await until(page, () => /own-40mb\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? '') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 30_000 }), 'opened through its handle');
    };
    await page.evaluate(async () => {
      window.__h = await (await navigator.storage.getDirectory()).getFileHandle('own-40mb.json');
    });
    await offered(t, async () => {
      await page.evaluate(async () => {
        window.__h = await (await navigator.storage.getDirectory()).getFileHandle('own-40mb.json');
      });
      await open();
    });
    await undoDuringSave(t, () => page.keyboard.press(`${MOD}+s`));
    t.check(await toasted(page, /Undo runs once the save ends/), 'said it waits for the save', await toasts(page));
    t.check(await toasted(page, /Those kept changes can’t come back/), 'after the save in place: said it can\'t come back', await toasts(page));
    t.check(!(await page.evaluate(() => !!window.__vis('.hg-restore'))), 'no offer');
  } finally {
    await t.cleanup?.();
  }
});

// Format input and Minify input, as on the normal path: the whole file re-indented in place, one undo step each; the
// text editor on the left reads its window again.
test('huge edit: Format input re-indents a minified file in place, Minify input puts it on one line, each one undo step', async (t) => {
  const { page } = t;
  const min = join(dir, 'min-format.json');
  writeFileSync(min, JSON.stringify(doc));
  await t.open('/');
  await openHuge(t, min);
  t.assert(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed textarea'), null, { timeout: 15_000 }), 'the editor, once read');
  await page.locator('.hg-fe .ed textarea').focus();
  await page.keyboard.press('Shift+Alt+F');
  t.check(await toasted(page, /Formatted input/), 'said formatted', await toasts(page));
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? '').startsWith('{\n  "meta": {\n    "version": 1\n  },'), null, { timeout: 10_000 }), 'the editor has it indented', (await feText(page)).slice(0, 40));
  t.check(await until(page, () => /[\d,]+ lines/.test(window.__vis('.hg-sb')?.textContent ?? '') && !/^1 line/.test(window.__vis('.hg-sb .stats')?.textContent ?? ''), null), 'many lines now', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
  t.check(/Edited · 1 change/.test(await edited(page)), 'one change', await edited(page));
  // Minify input (Ctrl+Shift+Enter in the editor): one line again.
  await page.locator('.hg-fe .ed textarea').focus();
  await page.keyboard.press(`${MOD}+Shift+Enter`);
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? '').startsWith('{"meta":{"version":1},"users":[{"id":0,'), null, { timeout: 10_000 }), 'minified', (await feText(page)).slice(0, 40));
  t.check(await until(page, () => /Edited · 2 changes/.test(window.__vis('.hg-edited')?.textContent ?? ''), null), 'a second change', await edited(page));
  // Undo: indented again.
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? '').startsWith('{\n  "meta"'), null, { timeout: 10_000 }), 'undone: indented again', (await feText(page)).slice(0, 40));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Repair and Sort keys, from the palette, as on the normal path: the whole file written again, one undo step each.
test('huge edit: Repair JSON fixes what the normal path fixes; Sort input keys orders the names', async (t) => {
  const { page } = t;
  const broken = join(dir, 'repair-me.json');
  writeFileSync(broken, '{\n  "zeta": [1, 2,],\n  "alpha": {"y": true, "x": null,},\n}\n');
  await t.open('/');
  await page.evaluate(() => localStorage.setItem('tk:hugeMin', '0'));
  await page.locator('.app:visible input[type=file]').setInputFiles(broken);
  t.assert(await until(page, () => /Not strict JSON/.test(window.__vis('.hg .banner')?.textContent ?? ''), null, { timeout: 15_000 }), 'the issues said');
  const run = async (title) => {
    await page.keyboard.press(`${MOD}+k`);
    await until(page, () => !!document.querySelector('dialog.palette')?.open, null);
    await page.keyboard.type(title);
    await until(page, (s) => (document.querySelector('dialog.palette [role=option][aria-selected=true]')?.textContent ?? '').includes(s), title);
    await page.keyboard.press('Enter');
  };
  await run('Repair JSON');
  t.check(await toasted(page, /Formatted input · fixed 3 issues/), 'repaired, the issues counted', await toasts(page));
  t.check(await until(page, () => /^Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? '') && !window.__vis('.hg .banner'), null, { timeout: 10_000 }), 'valid now', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
  await run('Sort input keys');
  t.check(await toasted(page, /Sorted keys/), 'sorted, said so', await toasts(page));
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? document.querySelector('#hg-raw')?.textContent ?? '').replace(/\s+/g, '').startsWith('{"alpha":{"x":null,"y":true},"zeta":[1,2]}'), null, { timeout: 10_000 }), 'the names in order', (await feText(page)).slice(0, 60));
  t.check(/Edited · 2 changes/.test(await edited(page)), 'two changes', await edited(page));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Convert to a language or a format, as on the normal path (its converters): the output in the view, copied and
// downloaded; converted again after an edit; the whole-file commands are the picker's last choice.
// Share in large-file mode: the document's text (edits included) in a link, as the normal path makes it; the link
// opens it.
test('huge edit: Share copies a link of the large file\'s document; the link opens it', async (t) => {
  const { page } = t;
  const small = join(dir, 'share-me.json');
  writeFileSync(small, JSON.stringify({ shared: true, items: [1, 2, 3] }, null, 2));
  await t.open('/');
  await openHuge(t, small);
  await page.evaluate(() => (window.__clip = null));
  await page.locator('.hg-file').getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  const url = await until(page, () => window.__clip, null, { timeout: 15_000 });
  t.assert(typeof url === 'string' && /\/#a=/.test(url), 'a link copied', url);
  await page.evaluate(() => localStorage.removeItem('tk:hugeMin'));
  await page.goto(url);
  t.check(await until(page, () => /"shared": true/.test(window.__vis('.app .ed textarea')?.value ?? ''), null, { timeout: 20_000 }), 'the link opens the document', await page.evaluate(() => (window.__vis('.app .ed textarea')?.value ?? '').slice(0, 60)));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Kept for the next visit, as the editor's document is: a large file small enough (2.5 MB) opens again on reload,
// with its edits.
test('huge edit: the document is kept for the next visit; a reload opens it again with its edits', async (t) => {
  const { page } = t;
  const small = join(dir, 'keep-me.json');
  writeFileSync(small, JSON.stringify({ kept: 1, list: [1, 2, 3] }, null, 2));
  await t.open('/');
  await openHuge(t, small);
  t.assert(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed textarea'), null, { timeout: 20_000 }), 'the editor opened');
  await page.locator('.hg-fe .ed-hl > div').nth(1).click({ position: { x: 5, y: 8 } });
  await page.keyboard.press('End');
  await page.keyboard.type(' "added": true,');
  await until(page, () => /Edited/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 });
  t.check(await until(page, () => (localStorage.getItem('jf:doc') ?? '').includes('"added": true'), null, { timeout: 10_000 }), 'kept with the edit', await page.evaluate(() => (localStorage.getItem('jf:doc') ?? '').slice(0, 60)));
  await page.reload();
  t.check(await until(page, () => !!window.__vis('.hg') && /keep-me\.json/.test(window.__vis('.hg-file')?.textContent ?? ''), null, { timeout: 20_000 }), 'reloaded: large-file mode, its name');
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? '').includes('"added": true'), null, { timeout: 20_000 }), 'with its edit');
  // (WebKit reports a fetch the reload drops as a failed load.)
  const errs = t.errors.filter((e) => !/NetworkError: Load failed/.test(String(e)));
  t.check(!errs.length, 'no page errors', errs);
});

// Sort keys (the setting) in large-file mode's Format view: its output sorted, made as the normal path's.
test('huge edit: Sort keys sorts the Format view\'s output', async (t) => {
  const { page } = t;
  const unsorted = join(dir, 'unsorted.json');
  writeFileSync(unsorted, JSON.stringify({ b: 1, a: { d: 2, c: 3 } }, null, 2));
  await t.open('/');
  await openHuge(t, unsorted);
  await page.locator('.hg .vicons').getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Sort keys' }).click();
  t.check(await until(page, () => /\{\s*"a": \{\s*"c": 3,\s*"d": 2\s*\},\s*"b": 1\s*\}/.test((document.querySelector('#hg-format-out .cv-rows')?.innerText ?? '').replace(/^\d+$/gm, '')), null, { timeout: 15_000 }), 'sorted', await page.evaluate(() => document.querySelector('#hg-format-out .cv-rows')?.innerText?.slice(0, 120)));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// The Format view's output style, as the normal path's: Minify and String made from the document (copied, downloaded),
// kept as the setting; Pretty shows its lines again.
test('huge edit: the Format view shows Minify and String output, copied and downloaded; Pretty again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  const out = () => page.evaluate(() => document.querySelector('#hg-format-out .cv-rows')?.textContent ?? '');
  const style = (name) => page.locator('.hg .vmain [role=radiogroup] [role=radio]', { hasText: name }).click();
  await style('Minify');
  t.check(await until(page, () => /^\d*\{"meta":\{"version":1\},"users":\[\{"id":0,/.test(document.querySelector('#hg-format-out .cv-rows')?.textContent ?? ''), null, { timeout: 15_000 }), 'minified', (await out()).slice(0, 40));
  t.check(await page.evaluate(() => JSON.parse(localStorage.getItem('jf:settings') ?? '{}').minify === true), 'kept as the setting');
  await page.evaluate(() => (window.__clip = null));
  await page.locator('.hg .vicons .btn.icon[aria-label="Copy"]').click();
  t.check(await until(page, () => (window.__clip ?? '').startsWith('{"meta":{"version":1},"users":[') && !(window.__clip ?? '').includes('\n'), null), 'copied whole', await page.evaluate(() => String(window.__clip).slice(0, 40)));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), page.locator('.hg .vicons .btn.icon[aria-label="Download"]').click()]);
  t.check(dl.suggestedFilename() === 'users.min.json', 'downloaded as users.min.json', dl.suggestedFilename());
  await style('String');
  t.check(await until(page, () => /^\d*"\{\\"meta\\":\{\\"version\\":1\}/.test(document.querySelector('#hg-format-out .cv-rows')?.textContent ?? ''), null, { timeout: 15_000 }), 'one JSON string', (await out()).slice(0, 40));
  await style('Pretty');
  t.check(await until(page, () => !!window.__vis('#hg-format .cv-l[data-l]') && !document.querySelector('#hg-format-out'), null), 'its lines again');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

test('huge edit: Convert shows TypeScript and YAML as the normal path makes them, copied, downloaded; again after an edit', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-convert]')?.click());
  const out = () => page.evaluate(() => document.querySelector('#hg-convert .cv-rows')?.textContent ?? '');
  const pick = async (id) => {
    await page.locator('.hg .vmain select').selectOption(id);
    await until(page, () => !window.__vis('.hg .vmain .spin'), null, { timeout: 15_000 });
  };
  await pick('typescript');
  t.check(await until(page, () => /export interface RootUser \{/.test(document.querySelector('#hg-convert .cv-rows')?.textContent ?? '') || /interface Root \{/.test(document.querySelector('#hg-convert .cv-rows')?.textContent ?? ''), null, { timeout: 15_000 }), 'TypeScript', (await out()).slice(0, 80));
  await pick('yaml');
  t.check(await until(page, () => /users:/.test(document.querySelector('#hg-convert .cv-rows')?.textContent ?? '') && /name: user 0/.test(document.querySelector('#hg-convert .cv-rows')?.textContent ?? ''), null, { timeout: 15_000 }), 'YAML', (await out()).slice(0, 80));
  await page.evaluate(() => (window.__clip = null));
  await page.locator('.hg .vicons .btn.icon[aria-label="Copy"]').click();
  t.check(await until(page, () => /^meta:\n {2}version: 1\nusers:/.test(window.__clip ?? ''), null), 'copied whole', await page.evaluate(() => String(window.__clip).slice(0, 40)));
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), page.locator('.hg .vicons .btn.icon[aria-label="Download"]').click()]);
  t.check(dl.suggestedFilename() === 'users.yaml', 'downloaded as users.yaml', dl.suggestedFilename());
  // An edit: converted again.
  await selectPath(page, '$.meta.version');
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box .hg-box-in'), null);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('7');
  await page.keyboard.press('Enter');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-convert]')?.click());
  t.check(await until(page, () => /version: 7/.test(document.querySelector('#hg-convert .cv-rows')?.textContent ?? ''), null, { timeout: 15_000 }), 'converted again after the edit', (await out()).slice(0, 40));
  await pick('file');
  t.check(await until(page, () => /Convert, straight to a file/.test(window.__vis('.hg .view')?.textContent ?? ''), null), 'the whole-file commands');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Compare, as on the normal path: the modified document in a column of its own, the differences in the viewer (its
// panel); a difference chosen shows the file's line on the left; an edit of the file is compared again.
test('huge edit: Compare lists the differences with a pasted document; a jump shows the line; an edit compares again', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-compare]')?.click());
  t.assert(await until(page, () => !!document.querySelector('.hg-cmp .ed textarea') && document.documentElement.hasAttribute('data-huge-cmp'), null, { timeout: 10_000 }), 'the modified document\'s column');
  const b = structuredClone(doc);
  b.meta.version = 2;
  b.users[150].name = 'changed';
  await page.evaluate((x) => (navigator.clipboard.readText = async () => x), JSON.stringify(b, null, 2));
  await page.locator('.hg-cmp [aria-label="Modified document options"]').click();
  await page.locator('.hg-cmp [role=menuitem]', { hasText: 'Paste' }).click();
  const panel = () => page.evaluate(() => window.__vis('#hg-compare')?.textContent ?? '');
  t.check(await until(page, () => /0 added, 0 removed, 2 changed/.test(window.__vis('#hg-compare')?.textContent ?? ''), null, { timeout: 15_000 }), 'two changes', (await panel()).slice(-80));
  // The change in users[150]: the file's text there, on the left.
  await page.locator('#hg-compare', { hasText: '$.users[150].name' }).getByText('$.users[150].name').click();
  const want = text.split('\n').findIndex((l) => l.includes('"user 150"')) + 1;
  t.check(await until(page, (n) => new RegExp(`^Ln ${n},`).test((window.__vis('.statusbar .cursor')?.textContent ?? '').replace(/(\d),(?=\d)/g, '$1')), want, { timeout: 10_000 }), 'the file\'s line of it, on the left', await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent));
  // An edit of the file: compared again.
  await selectPath(page, '$.meta.version');
  await page.keyboard.press('F2');
  await until(page, () => !!document.querySelector('.hg-box .hg-box-in'), null);
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.type('2');
  await page.keyboard.press('Enter');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-compare]')?.click());
  t.check(await until(page, () => /0 added, 0 removed, 1 changed/.test(window.__vis('#hg-compare')?.textContent ?? ''), null, { timeout: 15_000 }), 'one change left after the edit', (await panel()).slice(-80));
  // Close compare: the columns back.
  await page.locator('.hg-cmp .btn.icon[aria-label="Close compare"]').click();
  t.check(await until(page, () => !document.querySelector('.hg-cmp') && !document.documentElement.hasAttribute('data-huge-cmp'), null), 'closed');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// The Schema view, as on the normal path: its schema editor beside the file, its panel in the viewer; generated from
// the document, valid; an edit that breaks a rule shows the error, and choosing it shows the file's line.
test('huge edit: Schema generates from the file, validates it, and an edit that breaks a rule shows the error', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-schema]')?.click());
  t.assert(await until(page, () => !!window.__vis('.pane-sch') && document.documentElement.hasAttribute('data-huge-sch'), null, { timeout: 20_000 }), 'the schema\'s column');
  await page.locator('.pane-sch button, #hg-schema button', { hasText: /Generate/ }).first().click();
  t.check(await until(page, () => /The document matches the schema/.test(window.__vis('#hg-schema')?.textContent ?? ''), null, { timeout: 15_000 }), 'generated, valid', await page.evaluate(() => window.__vis('#hg-schema')?.textContent?.slice(0, 80)));
  // (Every user has its id, the schema says: one without.)
  await selectPath(page, '$.users[7].id');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-schema]')?.click());
  t.check(await until(page, () => /\/users\/7/.test(window.__vis('#hg-schema')?.textContent ?? '') && /1 error/.test(window.__vis('#hg-schema')?.textContent ?? ''), null, { timeout: 15_000 }), 'the error, where', await page.evaluate(() => window.__vis('#hg-schema')?.textContent?.slice(0, 160)));
  await page.locator('#hg-schema').getByText('/users/7').first().click();
  const want = text.split('\n').findIndex((l) => l.includes('"id": 7,'));
  t.check(await until(page, (n) => new RegExp(`^Ln ${n},`).test((window.__vis('.statusbar .cursor')?.textContent ?? '').replace(/(\d),(?=\d)/g, '$1')), want, { timeout: 10_000 }), 'the file\'s line of it', await page.evaluate(() => window.__vis('.statusbar .cursor')?.textContent));
  // Another view: the schema's column goes.
  await page.evaluate(() => window.__vis('.hg [role=tab][aria-controls=hg-tree]')?.click());
  t.check(await until(page, () => !window.__vis('.pane-sch') && !document.documentElement.hasAttribute('data-huge-sch'), null), 'the column goes with the view');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Leaving the tool and coming back (Next.js keeps the page; the tool is made again): a large file stays open, its
// edits with it, as the editor keeps its document; another page's tool doesn't show it.
test('huge edit: a large file survives /privacy and Back, with its edits; other pages don\'t show it', async (t) => {
  const { page } = t;
  await t.open('/');
  await openHuge(t, path);
  await selectPath(page, '$.users[3].name');
  await page.keyboard.press('Delete');
  await until(page, () => /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null);
  await t.app.navigate(page, '/privacy');
  t.check(await page.evaluate(() => !document.documentElement.hasAttribute('data-huge')), 'not shown on /privacy');
  await page.evaluate(() => history.back());
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 30_000 });
  t.check(await until(page, () => document.documentElement.hasAttribute('data-huge') && /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? '') && /Edited · 1 change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 15_000 }), 'back: the file open, edited', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
  await selectPath(page, '$.users[3]');
  t.check(/\{2\}/.test(await selRow(page)), 'its edit kept ($.users[3] without its name)', await selRow(page));
  // The tool's keys and views are its: Alt+2 is the tree.
  await page.locator('#hg-tree').focus();
  await page.keyboard.press('Alt+1');
  t.check(await until(page, () => document.querySelector('.hg [role=tab][aria-selected=true]')?.textContent === 'Format', null), 'its keys work (Alt+1)');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Scrolled far from the caret (the window read elsewhere), a key goes back to the caret and acts there, with the
// keys pressed meanwhile, in order.
test('huge edit: scrolled far from the caret, typing goes back to it', async (t) => {
  const { page } = t;
  const big = join(dir, 'pretty-far.json');
  writeFileSync(big, JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ id: i, name: `user ${i}` })), null, 2));
  await t.open('/');
  await openHuge(t, big);
  t.assert(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed-hl > div'), null, { timeout: 20_000 }), 'the editor opened');
  await page.locator('.hg-fe .ed-hl > div').nth(3).click({ position: { x: 5, y: 8 } });
  await page.keyboard.press('End');
  await page.keyboard.type('A');
  // (Taken in first: Firefox's typed text arrives as input a moment later, and shows the caret again.)
  await until(page, () => /Edited/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 });
  await page.waitForTimeout(300);
  await page.evaluate(() => { const el = document.querySelector('.hg-fe .ed'); el.scrollTop = el.scrollHeight * 0.9; });
  t.assert(await until(page, () => +(document.querySelector('.hg-fe .ed-gl > div')?.textContent ?? 0) > 5000, null, { timeout: 10_000 }), 'the window read far below', await page.evaluate(() => ({ top: document.querySelector('.hg-fe .ed')?.scrollTop, h: document.querySelector('.hg-fe .ed')?.scrollHeight, gut: [...document.querySelectorAll('.hg-fe .ed-gl > div')].slice(0, 3).map((d) => d.textContent), fe: !!document.querySelector('.hg-fe') })));
  await page.keyboard.type('BC');
  await page.keyboard.press('Backspace');
  t.check(await until(page, () => (document.querySelector('.hg-fe .ed textarea')?.value ?? '').split('\n')[3]?.endsWith('AB'), null, { timeout: 10_000 }), 'typed at the caret, in order', (await feText(page)).split('\n').slice(0, 5));
  t.check(await until(page, () => /Edited · [12] change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'edited', await edited(page));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// Wrap (the setting, on by default; Alt+Z) in the left editor: its rows wrap, scrolled far its lines are the file's.
test('huge edit: the editor wraps lines as the setting says; Alt+Z turns it off and on', async (t) => {
  const { page } = t;
  const big = join(dir, 'pretty-wrap.json');
  writeFileSync(big, JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ id: i, text: 'word '.repeat(60) })), null, 2));
  await t.open('/');
  await openHuge(t, big);
  t.assert(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed-hl > div'), null, { timeout: 20_000 }), 'the editor opened');
  const state = () => page.evaluate(() => { const ed = document.querySelector('.hg-fe .ed'); const nums = [...document.querySelectorAll('.hg-fe .ed-gl > div')].map((d) => +d.textContent).filter((n) => n > 0); return { wrap: ed.classList.contains('wrap'), fits: ed.scrollWidth <= ed.clientWidth + 2, first: nums[0] ?? 0 }; });
  let st = await state();
  t.check(st.wrap && st.fits, 'wrapped, no sideways scroll', st);
  await page.evaluate(() => { const el = document.querySelector('.hg-fe .ed'); el.scrollTop = el.scrollHeight * 0.8; });
  t.check(await until(page, () => +([...document.querySelectorAll('.hg-fe .ed-gl > div')].map((d) => +d.textContent).find((n) => n > 0) ?? 0) > 50_000, null, { timeout: 10_000 }), 'scrolled far: the file\'s line numbers', await state());
  const before = (await state()).first;
  await page.locator('.hg-fe .ed').click({ position: { x: 300, y: 100 } });
  await page.keyboard.press('Alt+z');
  t.check(await until(page, () => !document.querySelector('.hg-fe .ed').classList.contains('wrap'), null), 'Alt+Z: not wrapped', await state());
  st = await state();
  t.check(!st.fits && Math.abs(st.first - before) < 5, 'sideways scroll, the same lines', { before, st });
  await page.keyboard.press('Alt+z');
  t.check(await until(page, () => document.querySelector('.hg-fe .ed').classList.contains('wrap'), null), 'Alt+Z again: wrapped');
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// A minified file within what the editor held as a document (8 MiB on a desktop: rules.ts lineLimit): the editor
// opens on its one line, typing there goes in.
test('huge edit: a minified file of a few MB opens in the editor on its one line, typing goes in', async (t) => {
  const { page } = t;
  const min = join(dir, 'min-2mb.json');
  writeFileSync(min, JSON.stringify({ users: Array.from({ length: 40_000 }, (_, i) => ({ id: i, name: `user ${i}`, tags: ['a', 'b'] })) }));
  await t.open('/');
  await openHuge(t, min);
  t.assert(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed textarea'), null, { timeout: 20_000 }), 'the editor opened on its line');
  await page.locator('.hg-fe .ed').click({ position: { x: 120, y: 18 } });
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('"x":1,');
  t.check(await until(page, () => /Edited · \d+ change/.test(window.__vis('.hg-edited')?.textContent ?? ''), null, { timeout: 10_000 }), 'edited', await edited(page));
  t.check((await feText(page)).startsWith('{"x":1,"users":[{"id":0,'), 'typed at its start', (await feText(page)).slice(0, 30));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// A minified file longer than that stays as written on the left; a double click there offers Format, which puts it
// on lines the editor opens on.
test('huge edit: a double click on a minified file\'s one line offers Format; formatted, the editor opens', async (t) => {
  const { page } = t;
  const min = join(dir, 'min-long.json');
  writeFileSync(min, JSON.stringify({ users: Array.from({ length: 200_000 }, (_, i) => ({ id: i, name: `user ${i}`, tags: ['a', 'b'] })) }));
  await t.open('/');
  await openHuge(t, min);
  t.assert(await until(page, () => !!window.__vis('#hg-raw .cv-l[data-l]') && !document.querySelector('.hg-fe'), null, { timeout: 15_000 }), 'as written, no editor (its line is over 8 MiB)');
  await page.locator('#hg-raw .cv-l[data-l]').first().dblclick({ position: { x: 200, y: 8 } });
  t.check(await toasted(page, /This line is too long to edit here: format the file/), 'Format offered', await toasts(page));
  await page.locator('.toast .toast-act', { hasText: 'Format' }).click();
  t.check(await until(page, () => !!document.querySelector('.hg-fe:not(.hg-fe-wait) .ed textarea') && (document.querySelector('.hg-fe .ed textarea')?.value ?? '').startsWith('{\n  "users": [\n'), null, { timeout: 20_000 }), 'formatted: the editor on its lines', (await feText(page)).slice(0, 30));
  t.check(/Edited · 1 change/.test(await edited(page)), 'one change, undoable', await edited(page));
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// One engine (tk:hugeMin 0: the editor takes no document): the page starts on large-file mode's empty document at the
// first sign of a visitor (nothing for a page only loaded), keys typed while it opens all go there, in order (brackets
// closed and typed over as there); a sample opens there; closing it gives an empty document again, its start buttons.
test('huge edit: one engine: the page starts on an empty document; typed at once, a sample, closed: empty again', async (t) => {
  const { page } = t;
  await t.open('/');
  await page.evaluate(() => {
    localStorage.setItem('tk:hugeMin', '0');
    localStorage.removeItem('jf:doc');
    localStorage.removeItem('jf:file');
  });
  await page.reload();
  await page.waitForFunction(() => performance.getEntriesByName('tk:engine').length > 0);
  t.check(!(await page.evaluate(() => document.documentElement.hasAttribute('data-huge'))), 'nothing opened for a page only loaded');
  const typed = '[1, 2, {"a": "typed at once"}]';
  await page.keyboard.type(typed, { delay: 10 });
  const value = () => page.evaluate(() => document.querySelector('.hg-fe .ed textarea')?.value ?? null);
  t.check(await until(page, (v) => document.querySelector('.hg-fe .ed textarea')?.value === v, typed, { timeout: 15_000 }), 'every key typed there, in order', await value());
  t.check(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 10_000 }), 'checked', await page.evaluate(() => window.__vis('.hg-sb')?.textContent));
  t.check(await page.evaluate(() => window.__vis('.hg-file .fname')?.textContent === 'Input' && !window.__vis('.hg-file [aria-label="Close file"]')), 'named as the editor\'s document, nothing to close');
  // (Its sizes, as the normal status bar's: raw, minified, gzip.)
  t.check(await until(page, () => /30 B raw\s*27 B min\s*\d+ B gzip/.test(window.__vis('.hg-sb .sizes')?.textContent ?? ''), null, { timeout: 10_000 }), 'raw, minified and gzip sizes', await page.evaluate(() => window.__vis('.hg-sb .sizes')?.textContent));
  t.check(await page.evaluate(() => document.querySelector('.pane-ed textarea')?.value === ''), 'nothing left in the editor');
  await page.locator('.hg-file').getByRole('button', { name: 'Input options' }).click();
  await page.getByRole('menuitem', { name: 'Try a sample' }).click();
  t.check(await until(page, () => /sample\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? '') && /"Ada Lovelace"/.test(document.querySelector('.hg-fe .ed textarea')?.value ?? ''), null, { timeout: 15_000 }), 'the sample opens there');
  // Undo past the load brings back the typed document, Redo the sample (as the editor's undo does).
  await page.locator('#hg-format').focus();
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, (v) => document.querySelector('.hg-fe .ed textarea')?.value === v && window.__vis('.hg-file .fname')?.textContent === 'Input', typed, { timeout: 15_000 }), 'Undo: the typed document back', await value());
  await page.locator('#hg-format').focus();
  await page.keyboard.press(`${MOD}+Shift+z`);
  t.check(await until(page, () => /sample\.json/.test(window.__vis('.hg-file .fname')?.textContent ?? ''), null, { timeout: 15_000 }), 'Redo: the sample again');
  await page.locator('.hg-file > [aria-label="Close file"]').click();
  t.check(await until(page, () => document.documentElement.hasAttribute('data-huge-blank') && !!window.__vis('.starts') && document.querySelector('.hg-fe .ed textarea')?.value === '', null, { timeout: 15_000 }), 'closed: an empty document, the ways to start shown');
  t.check(await until(page, () => !!document.activeElement?.closest('.hg-fe'), null, { timeout: 5000 }), 'its editor has the keys');
  // Clear empties it; Undo brings back what was cleared.
  await page.keyboard.type('[true]');
  t.check(await until(page, () => document.querySelector('.hg-fe .ed textarea')?.value === '[true]', null, { timeout: 10_000 }), 'typed again', await value());
  await page.locator('.hg-file').getByRole('button', { name: 'Input options' }).click();
  await page.getByRole('menuitem', { name: 'Clear' }).click();
  t.check(await until(page, () => document.documentElement.hasAttribute('data-huge-blank') && document.querySelector('.hg-fe .ed textarea')?.value === '', null, { timeout: 15_000 }), 'Clear: an empty document', await value());
  await page.locator('#hg-format').focus();
  await page.keyboard.press(`${MOD}+z`);
  t.check(await until(page, () => document.querySelector('.hg-fe .ed textarea')?.value === '[true]', null, { timeout: 15_000 }), 'Undo: what was cleared, back', await value());
  t.check(!t.errors.length, 'no page errors', t.errors);
});

// JSON written as a string, as the normal path offers: Unescape JSON writes the JSON inside in place (one undo step);
// escapes pasted without their quotes (invalid) are offered it too. A fixable document's banner offers Repair input.
test('huge edit: a JSON string holding JSON offers Unescape JSON, in place; a fixable one Repair input', async (t) => {
  const { page } = t;
  const cases = [
    ['escaped.json', JSON.stringify(JSON.stringify({ a: 1, b: [true] }))],
    ['bare.json', JSON.stringify({ a: 1, b: [true] }).replace(/"/g, '\\"')],
  ];
  await t.open('/');
  for (const [name, body] of cases) {
    const p = join(dir, name);
    writeFileSync(p, body);
    await page.evaluate(() => localStorage.setItem('tk:hugeMin', '0'));
    await page.locator('.app:visible input[type=file]').setInputFiles(p);
    const button = page.locator('.hg .banner').getByRole('button', { name: 'Unescape JSON' });
    t.check(await until(page, () => !!window.__vis('.hg .banner button.accent'), null, { timeout: 15_000 }), `${name}: Unescape offered`, await page.evaluate(() => window.__vis('.hg .banner')?.textContent));
    await button.click();
    t.check(await until(page, () => /^\{\n {2}"a": 1,\n {2}"b": \[\n {4}true\n {2}\]\n\}$/.test(document.querySelector('.hg-fe .ed textarea')?.value ?? ''), null, { timeout: 15_000 }), `${name}: the JSON inside, formatted`, await page.evaluate(() => document.querySelector('.hg-fe .ed textarea')?.value));
    t.check(await until(page, () => !window.__vis('.hg .banner'), null, { timeout: 10_000 }), `${name}: no banner after`);
  }
  const loose = join(dir, 'loose.json');
  writeFileSync(loose, "{a: 1, 'b': [true,],}");
  await page.locator('.app:visible input[type=file]').setInputFiles(loose);
  const repair = page.locator('.hg .banner').getByRole('button', { name: 'Repair input' });
  t.check(await until(page, () => /Repair input/.test(window.__vis('.hg .banner')?.textContent ?? ''), null, { timeout: 15_000 }), 'fixable: Repair input offered', await page.evaluate(() => window.__vis('.hg .banner')?.textContent));
  await repair.click();
  t.check(await until(page, () => /Valid JSON/.test(window.__vis('.hg-sb')?.textContent ?? ''), null, { timeout: 15_000 }), 'repaired', await page.evaluate(() => document.querySelector('.hg-fe .ed textarea')?.value));
  t.check(!t.errors.length, 'no page errors', t.errors);
});
