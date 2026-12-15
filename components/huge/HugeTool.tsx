'use client';

/*
 * Huge-file mode's viewer: shown instead of the editor and the normal viewer while a file too big for the
 * editor is open (lib/huge/session.ts), laid out as they are: the document as written on the left (where the editor
 * is; edited there), the views on the right, the normal tool's splitter between. Loaded only then (JsonTool's HugeHost), with its styles
 * (app/huge.css), so the first load carries none of it.
 */
import '@/app/huge.css';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { PRIVATE } from '@/lib/analytics';
import { act } from '@/lib/engine/instance';
import { useT } from '@/lib/i18n/react';
import { CONVERT_MAX, current, type HugeSession } from '@/lib/huge/session';
import { TARGETS } from '@/lib/engine/targets';
import { oneEngine } from '@/lib/engine/rules';
import { HUGE_VIEWS, type HugeStore, type HugeUI, type HugeView } from '@/lib/huge/state';
import { store, useUI } from '@/lib/engine/store';
import type { Portal } from '@/lib/huge/kit';
import { Icon, type IconName } from '../icons';
import { MCheck, MHead, MItem, MSep, Menu, WrapItem } from '../menu';
import ShapeView from './HugeShape';
import { CloseConfirm, EditBoxView, EditButtons, EditMenu, RestoreBar, SaveAsk, TextDialog } from './HugeEdit';
import FormatEditView from './HugeFormatEdit';
import CommandsView from './HugeCommands';
import { CompareDiff, CompareSide } from './HugeCompare';

function useHuge<T>(store: HugeStore, select: (s: HugeUI) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.get()), () => select(store.get()));
}

const LABELS: Record<HugeView, string> = { format: 'Format', tree: 'Tree', table: 'Table', graph: 'Graph', convert: 'Convert', compare: 'Compare', schema: 'Schema', shape: 'Shape' };
/** In the normal tool's order and numbers (Alt+1 to Alt+7), then Shape (Alt+8): see HUGE_VIEWS. */
const VIEWS = HUGE_VIEWS.map((id) => ({ id, label: LABELS[id] }));

function IconBtn({ icon, label, onClick, on, tip }: { icon: IconName; label: string; onClick: () => void; on?: boolean; tip?: string }) {
  const t = useT();
  return (
    <button type="button" className={`btn icon${on ? ' on' : ''}`} aria-label={t(label)} data-tip={tip ?? t(label)} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

// ── File bar and progress ───────────────────────────────────────────────────

/** What the input is read as (one engine: another format than JSON is read in the editor, until large-file mode reads it). */
function FormatPick() {
  const t = useT();
  return (
    <label className="pick fmt-pick" data-tip={t('Read the input as JSON, YAML, CSV, XML or TOML')}>
      <span className="sr-only">{t('Input format')}</span>
      <select value="json" onChange={(e) => act((en) => en.setInput(e.target.value as 'json'))}>
        {['JSON', 'YAML', 'CSV', 'XML', 'TOML'].map((f) => (
          <option key={f} value={f.toLowerCase()}>
            {f}
          </option>
        ))}
      </select>
      <Icon name="down" size={12} />
    </label>
  );
}

function FileBar({ s }: { s: HugeSession }) {
  const name = useHuge(s.ui, (u) => u.name);
  const size = useHuge(s.ui, (u) => u.size);
  // (Re-drawn when edits come or go: a file with unsaved edits isn't offered to the editor.)
  useHuge(s.ui, (u) => !!u.edit?.edited);
  const t = useT();
  return (
    <div className="toolbar hg-file" role="toolbar" aria-label={t('File')}>
      {/* (The page's empty document, or one typed or pasted: named nothing, as the editor's.) */}
      <span className={`fname ${PRIVATE}`} title={name || undefined}>
        {name ? (
          <>
            <Icon name="file" size={14} />
            {name}
            <span className="hg-bytes">{t.bytes(size)}</span>
          </>
        ) : (
          t('Input')
        )}
      </span>
      {oneEngine() && <FormatPick />}
      <span className="grow" />
      <EditButtons s={s} />
      {/* (As the normal path's: the document in a link, made from its text: up to 16 MB, engine.ts HUGE_SHARE_MAX.) */}
      <Menu label="Share" icon="share" tip="Share this JSON as a link or a button (nothing is uploaded)">
        {(close) => (
          <>
            <MItem label="Copy link" onClick={() => act((e) => void e.share())} close={close} />
            <MItem label="Copy Markdown button" onClick={() => act((e) => void e.share('markdown'))} close={close} />
            <MItem label="Copy HTML button" onClick={() => act((e) => void e.share('html'))} close={close} />
          </>
        )}
      </Menu>
      <Menu label="Input options">
        {(close) => (
          <>
            <MItem label="Paste" keys="mod+V" onClick={() => act((e) => e.paste())} close={close} />
            <MItem label="Open file" keys="mod+O" onClick={() => (s.editable ? void s.openFile() : act((e) => e.openFile()))} close={close} />
            <MItem label="Load from URL" onClick={() => act((e) => e.openPalette('url'))} close={close} />
            <MItem label="Try a sample" onClick={() => act((e) => e.sample())} close={close} />
            {s.fitsEditor && <MItem label="Open in editor" onClick={() => s.openInEditor()} close={close} />}
            <MSep />
            {name && <MItem label="Close file" onClick={() => s.askClose()} close={close} />}
            {oneEngine() && <MItem label="Clear" onClick={() => act((e) => e.clear())} close={close} />}
          </>
        )}
      </Menu>
      {name && <IconBtn icon="x" label="Close file" tip={oneEngine() ? t('Close file') : t('Close the file and go back to the editor')} onClick={() => s.askClose()} />}
    </div>
  );
}

/** The index's progress: a thin bar under the file bar while it runs. */
function Progress({ s }: { s: HugeSession }) {
  const { bytes, done, cancelled } = useHuge(s.ui, (u) => u.index);
  const size = useHuge(s.ui, (u) => u.size);
  const t = useT();
  if (done || cancelled) return null;
  const pct = size ? Math.min(100, (bytes / size) * 100) : 0;
  return (
    <div className="hg-bar" role="progressbar" aria-label={t('Indexing')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

// ── Viewer toolbar ──────────────────────────────────────────────────────────

function Tabs({ s }: { s: HugeSession }) {
  const view = useHuge(s.ui, (u) => u.view);
  const t = useT();
  return (
    <>
      <div
        className="tabs"
        role="tablist"
        aria-label={t('View')}
        onKeyDown={(e) => {
          const i = VIEWS.findIndex((v) => v.id === view);
          const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          const to = e.key === 'Home' ? 0 : e.key === 'End' ? VIEWS.length - 1 : d ? (i + d + VIEWS.length) % VIEWS.length : -1;
          if (to < 0) return;
          e.preventDefault();
          s.setView(VIEWS[to].id);
          (e.currentTarget.children[to] as HTMLElement | undefined)?.focus();
        }}
      >
        {VIEWS.map((v, i) => (
          <button
            key={v.id}
            type="button"
            role="tab"
            tabIndex={view === v.id ? 0 : -1}
            aria-selected={view === v.id}
            aria-controls={`hg-${v.id}`}
            data-tip={`Alt+${i + 1}`}
            onClick={() => s.setView(v.id)}
          >
            {t(v.label)}
          </button>
        ))}
      </div>
      <label className="pick tabs-pick">
        <span className="sr-only">{t('View')}</span>
        <select value={view} onChange={(e) => s.setView(e.target.value as HugeView)}>
          {VIEWS.map((v) => (
            <option key={v.id} value={v.id}>
              {t(v.label)}
            </option>
          ))}
        </select>
        <Icon name="down" size={13} />
      </label>
    </>
  );
}

function SelPath({ s }: { s: HugeSession }) {
  const sel = useHuge(s.ui, (u) => u.sel);
  const t = useT();
  if (!sel) return <span className="muted sm nowrap">{t('Select a node')}</span>;
  return (
    <button type="button" className={`path ${PRIVATE}`} onClick={() => s.copyPath()} data-tip={t('Copy path')}>
      {sel.path.length > 300 ? sel.path.slice(0, 300) + '…' : sel.path}
    </button>
  );
}

function TableWhere({ s }: { s: HugeSession }) {
  const { path, rows, cols, ok } = useHuge(s.ui, (u) => u.table);
  const t = useT();
  if (!ok) return <span className="muted sm">{t('Select an array or object')}</span>;
  return (
    <nav className={`crumbs ${PRIVATE}`} aria-label={t('Table location')}>
      {s.tablePath.length > 0 && (
        <button type="button" onClick={() => void s.tableGoto([])}>
          $
        </button>
      )}
      <span className="hg-tpath" title={path}>
        {s.tablePath.length ? path.slice(1) : '$'}
      </span>
      <span className="muted sm dims">
        {t.num(rows)} × {t.num(cols)}
      </span>
    </nav>
  );
}

function ViewBar({ s }: { s: HugeSession }) {
  const view = useHuge(s.ui, (u) => u.view);
  const findOpen = useHuge(s.ui, (u) => u.find.open);
  const t = useT();
  const mod = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl+';
  const sorted = useUI((u) => u.settings.sortKeys);
  const styled = useHuge(s.ui, (u) => u.view === 'format' && (u.style !== 'pretty' || sorted));
  const browse = (view === 'format' && !styled) || view === 'tree' || view === 'table';
  const find = <IconBtn icon="search" label={`${t('Find')}${t(' · ')}${mod}F`} on={findOpen} onClick={() => (findOpen ? s.closeFind() : s.openFind())} />;
  return (
    <div className="toolbar vbar" role="toolbar" aria-label={t('Viewer')}>
      <Tabs s={s} />
      <span className="grow" />
      <div className="vmain">
        {view === 'tree' && <SelPath s={s} />}
        {view === 'table' && <TableWhere s={s} />}
        {view === 'graph' && <GraphWhere s={s} />}
        {view === 'convert' && <ConvertPick s={s} />}
        {view === 'format' && <OutputStyle s={s} />}
      </div>
      {(view === 'convert' || styled) && <ConvertIcons s={s} />}
      {styled && (
        <Menu label="More options">
          {() => <FormatItems />}
        </Menu>
      )}
      {view === 'graph' && <GraphIcons s={s} find={find} />}
      {browse && (
        <div className="vicons">
          {find}
          <IconBtn icon="copy" label="Copy value" onClick={() => void s.copyValue()} />
          <IconBtn icon="download" label="Save value as file" onClick={() => s.saveValue()} />
          <Menu label="More options">
            {(close) => (
              <>
                {view === 'format' && <FormatItems />}
                <MHead>Large file</MHead>
                <MItem label={view === 'format' ? 'Go to line…' : view === 'table' ? 'Go to row…' : 'Go to path…'} keys="mod+G" onClick={() => s.openAsk()} close={close} />
                {view !== 'format' && (
                  <>
                    <MItem label="Copy path" keys="P" onClick={() => s.copyPath()} close={close} />
                    <MItem label="Copy value" keys="C" onClick={() => void s.copyValue()} close={close} />
                  </>
                )}
                <MItem label="Save value as file" keys="mod+S" onClick={() => s.saveValue()} close={close} />
                <MSep />
                <MItem label="Open file" keys="mod+O" onClick={() => act((e) => e.openFile())} close={close} />
                <MItem label="Close file" onClick={() => s.close(true)} close={close} />
              </>
            )}
          </Menu>
        </div>
      )}
    </div>
  );
}

// ── Banner, Find and Go to ──────────────────────────────────────────────────

/** The normal path's banner: an error, or a fixable issue (several top-level values, for one), once known. */
function ErrorBanner({ s }: { s: HugeSession }) {
  useHuge(s.ui, (u) => u.index);
  // (JSON written as a string, as the normal path's banner offers: session.ts keepSoon.)
  const escaped = useHuge(s.ui, (u) => u.escaped);
  const p = s.problem();
  const t = useT();
  const unescape = (
    <button type="button" className="btn sm accent" onClick={() => void s.reformat('unescape', 'banner')}>
      {t('Unescape JSON')}
    </button>
  );
  if (escaped && (!p || p.kind === 'warning')) {
    return (
      <div className="banner info" role="status" aria-live="polite">
        <Icon name="braces" size={15} />
        <span className="b-msg">
          <b>{t('This is a JSON string that contains JSON')}</b>
          <span>{t('Unescape it to view and edit the inner document.')}</span>
        </span>
        {unescape}
      </div>
    );
  }
  if (!p || p.kind === 'warning') return null;
  const err = p.kind === 'error';
  return (
    <div className={`banner ${err ? 'err' : 'warn'}`} role="status" aria-live="polite">
      <Icon name="alert" size={15} />
      <button type="button" className="b-msg" onClick={() => void s.gotoError()}>
        <b>{err ? t('Invalid JSON') : t('Not strict JSON')}</b>
        <span>{t('Ln {line}, Col {col}: {msg}', { line: t.num(p.line), col: t.num(p.col), msg: t.msg(p.msg) })}</span>
      </button>
      <button type="button" className="btn sm" onClick={() => void s.gotoError()}>
        {t('Go to error')}
      </button>
      {escaped
        ? unescape
        : !err &&
          s.editable && (
            <button type="button" className="btn sm accent" onClick={() => void s.reformat('repair', 'banner')} data-tip={t('Replace the input with the repaired JSON')}>
              <Icon name="wand" size={14} /> {t('Repair input')}
            </button>
          )}
    </div>
  );
}

/** Find in the file (Ctrl+F): each opening is a new bar, its query selected. */
function FindBar({ s }: { s: HugeSession }) {
  const open = useHuge(s.ui, (u) => u.find.open && (u.view === 'format' || u.view === 'tree' || u.view === 'table' || u.view === 'graph'));
  const seq = useHuge(s.ui, (u) => u.find.seq);
  return open ? <FindInput key={seq} s={s} /> : null;
}

function FindInput({ s }: { s: HugeSession }) {
  const f = useHuge(s.ui, (u) => u.find);
  const view = useHuge(s.ui, (u) => u.view);
  const t = useT();
  const [text, setText] = useState(f.q);
  const timer = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
    return () => window.clearTimeout(timer.current);
  }, []);
  const run = (v: string) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => s.runFind(v), v.length > 2 ? 150 : 250);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      window.clearTimeout(timer.current);
      if (text !== f.q) s.runFind(text);
      else s.findStep(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      window.clearTimeout(timer.current);
      s.closeFind();
      document.querySelector<HTMLElement>(`#hg-${view} .hg-focus, #hg-${view}`)?.focus();
    }
  };
  const total = f.more ? t('{n}+', { n: t.num(f.total) }) : t.num(f.total);
  let count = '';
  if (text && text === f.q) {
    if (f.total) count = t('{i} of {total}', { i: f.index >= 0 ? t.num(f.index + 1) : '–', total: f.done ? total : t('{n}+', { n: t.num(f.total) }) });
    else count = f.done ? t('No results') : '';
  }
  return (
    <div className="findbar" role="search">
      <Icon name="search" size={14} />
      <input
        ref={input}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          run(e.target.value);
        }}
        onKeyDown={onKey}
        placeholder={t(view === 'format' ? 'Find' : 'Find, or $.path')}
        aria-label={t('Find in file')}
        spellCheck={false}
        autoComplete="off"
      />
      <span className={`count ${PRIVATE}`} aria-live="polite">
        {count}
        {text && text === f.q && !f.done && <span className="hg-searching"> {t('searching {percent}', { percent: Math.floor(f.read * 100) + '%' })}</span>}
      </span>
      <button type="button" className="btn icon sm" aria-label={t('Previous match')} onClick={() => s.findStep(-1)}>
        <Icon name="up" size={14} />
      </button>
      <button type="button" className="btn icon sm" aria-label={t('Next match')} onClick={() => s.findStep(1)}>
        <Icon name="down" size={14} />
      </button>
      <button type="button" className="btn icon sm" aria-label={t('Close find')} onClick={() => s.closeFind()}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/** The "Go to" bar: over the views, or (Go to line from the file as written) over it, `left`. */
function AskBar({ s, left = false }: { s: HugeSession; left?: boolean }) {
  const ask = useHuge(s.ui, (u) => u.ask);
  const view = useHuge(s.ui, (u) => u.view);
  const t = useT();
  const [text, setText] = useState('');
  const [bad, setBad] = useState(false);
  if (!ask || (ask.kind === 'line' && !!ask.input) !== left) return null;
  const label =
    ask.kind === 'line'
      ? t('Go to line (1 to {max})', { max: t.num(ask.max) })
      : ask.kind === 'row'
        ? t('Go to row (0 to {max})', { max: t.num(Math.max(0, ask.max - 1)) })
        : ask.kind === 'index'
          ? t('Go to index (0 to {max})', { max: t.num(Math.max(0, ask.max - 1)) + (ask.partial ? '+' : '') })
          : t('Go to path, such as $.users[0].name');
  const close = () => {
    s.closeAsk();
    document.querySelector<HTMLElement>(left ? '.hg-fe .ed textarea, #hg-raw' : `#hg-${view}`)?.focus();
  };
  return (
    <div className="findbar hg-ask" role="search">
      <Icon name="path" size={14} />
      <input
        autoFocus
        className={bad ? 'bad' : undefined}
        value={text}
        inputMode={ask.kind === 'path' ? 'text' : 'numeric'}
        onChange={(e) => {
          setText(e.target.value);
          setBad(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (s.answer(text)) close();
            else setBad(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            close();
          }
        }}
        placeholder={label}
        aria-label={label}
        aria-invalid={bad}
        spellCheck={false}
        autoComplete="off"
      />
      <button type="button" className="btn icon sm" aria-label={t('Close')} onClick={close}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

// ── Views ───────────────────────────────────────────────────────────────────

/** Mounts a view on its element while the element exists. */
function useMount(mount: (el: HTMLElement) => () => void, deps: unknown[]) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    return mount(ref.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return ref;
}

/** The Format view (the right pane): the document, pretty. */
function FormatView({ s, hidden }: { s: HugeSession; hidden: boolean }) {
  const t = useT();
  const ref = useMount((el) => s.mountLines(el), []);
  return (
    <div id="hg-format" className="cv hg-lines" ref={ref} hidden={hidden} tabIndex={0} aria-label={t('Formatted output')}>
      <div className="cv-sizer">
        <div className="cv-rows" />
      </div>
    </div>
  );
}

/** The document as written (the left pane, where the normal tool has its editor), or its text being edited. */
function InputView({ s }: { s: HugeSession }) {
  const editing = useHuge(s.ui, (u) => !!u.fe && u.feReady);
  const t = useT();
  const ref = useMount((el) => s.mountInput(el), []);
  return (
    <div className={`hg-inbody ${PRIVATE}`}>
      <div id="hg-raw" className="cv hg-lines" ref={ref} hidden={editing} tabIndex={0} aria-label={t('The file as it is written')}>
        <div className="cv-sizer">
          <div className="cv-rows" />
        </div>
      </div>
      <FormatEditView s={s} />
      <AskBar s={s} left />
    </div>
  );
}

/** Where the tree or the table would be when no value could be read (the error comes before any). */
function NoRoot({ hidden }: { hidden: boolean }) {
  const t = useT();
  return (
    <div className="hg-notyet" hidden={hidden}>
      <b>{t('No value could be read before the error')}</b>
      <p>{t('The Format view shows the file as it is written, with the error marked.')}</p>
    </div>
  );
}

function TreeView({ s, hidden }: { s: HugeSession; hidden: boolean }) {
  const t = useT();
  const noRoot = useHuge(s.ui, (u) => u.noRoot && u.index.done);
  const ref = useMount((el) => s.mountTree(el), []);
  if (noRoot) return <NoRoot hidden={hidden} />;
  return (
    <div id="hg-tree" className="tv" ref={ref} tabIndex={0} role="tree" aria-label={t('JSON tree')} hidden={hidden}>
      <div className="tv-sizer">
        <div className="tv-rows" />
        <div className="tv-acts" hidden>
          <button type="button" data-a="value" aria-label={t('Copy value')} data-tip={t('Copy value')}>
            <Icon name="copy" size={14} />
          </button>
          <button type="button" data-a="path" aria-label={t('Copy path')} data-tip={t('Copy path')}>
            <Icon name="path" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}

function TableView({ s, hidden }: { s: HugeSession; hidden: boolean }) {
  const t = useT();
  const noRoot = useHuge(s.ui, (u) => u.noRoot && u.index.done);
  const ref = useMount((el) => s.mountTable(el), []);
  if (noRoot) return <NoRoot hidden={hidden} />;
  return (
    <div id="hg-table" className="tbl" ref={ref} hidden={hidden}>
      <div className="tb-head" role="row" aria-rowindex={1} />
      <div className="tb-sizer" role="none">
        <div className="tb-rows" role="none" />
      </div>
      <div className="tb-empty" hidden>
        {t('Select an array or object in the tree to see it as a table.')}
      </div>
    </div>
  );
}

// ── Convert ─────────────────────────────────────────────────────────────────

/** Convert's target: the normal path's languages and formats (their output in the view), or the whole-file commands. */
function ConvertPick({ s }: { s: HugeSession }) {
  const target = useHuge(s.ui, (u) => u.conv.target);
  const loading = useHuge(s.ui, (u) => u.conv.loading);
  const t = useT();
  return (
    <>
      {loading && <i className="spin muted" />}
      <label className="pick">
        <span className="sr-only">{t('Convert to')}</span>
        <select value={target} onChange={(e) => s.setConvertTarget(e.target.value)}>
          {(['Types', 'Data'] as const).map((g) => (
            <optgroup key={g} label={t(g === 'Types' ? 'Types & schemas' : 'Data formats')}>
              {TARGETS.filter((x) => x.group === g).map((x) => (
                <option key={x.id} value={x.id}>
                  {t(x.label)}
                </option>
              ))}
            </optgroup>
          ))}
          <option value="file">{t('Write to a file (any size)')}</option>
        </select>
        <Icon name="down" size={13} />
      </label>
    </>
  );
}

/** The Format view's options in its menu, as the normal path's: Sort keys (its output, sorted), Wrap lines. */
function FormatItems() {
  const sortKeys = useUI((u) => u.settings.sortKeys);
  return (
    <>
      <MHead>Format</MHead>
      <MCheck label="Sort keys" checked={sortKeys} onClick={() => act((e) => e.setFormat({ sortKeys: !sortKeys }))} />
      <WrapItem />
      <MSep />
    </>
  );
}

/** The Format view's output style, as the normal path's: Pretty (the document's lines), Minify, String. */
function OutputStyle({ s }: { s: HugeSession }) {
  const style = useHuge(s.ui, (u) => u.style);
  const t = useT();
  const opt = (id: 'pretty' | 'minify' | 'string', label: string, tip: string) => (
    <button type="button" role="radio" aria-checked={style === id} onClick={() => s.setOutputStyle(id)} data-tip={t(tip)}>
      {t(label)}
    </button>
  );
  return (
    <div className="seg seg-sm" role="radiogroup" aria-label={t('Output style')}>
      {opt('pretty', 'Pretty', 'Indented and readable')}
      {opt('minify', 'Minify', 'One line, no whitespace')}
      {opt('string', 'String', 'Minified, then escaped as one JSON string')}
    </div>
  );
}

function ConvertIcons({ s }: { s: HugeSession }) {
  const target = useHuge(s.ui, (u) => (u.view === 'format' ? u.style : u.conv.target));
  if (target === 'file') return null;
  return (
    <div className="vicons">
      <IconBtn icon="copy" label="Copy" onClick={() => s.copyConverted()} />
      <IconBtn icon="download" label="Download" onClick={() => void s.downloadConverted()} />
    </div>
  );
}

/** Convert's output (as the normal path's), or the whole-file commands. */
function ConvertView({ s }: { s: HugeSession }) {
  const target = useHuge(s.ui, (u) => u.conv.target);
  return target === 'file' ? <CommandsView s={s} /> : <ConvertOut s={s} />;
}

/** Convert's output, or (`format`) the Format view's minified one (Minify, String): made the same way, shown in a code view. */
function ConvertOut({ s, format = false }: { s: HugeSession; format?: boolean }) {
  const error = useHuge(s.ui, (u) => u.conv.error);
  const note = useHuge(s.ui, (u) => u.conv.note);
  const too = useHuge(s.ui, (u) => u.conv.too);
  const t = useT();
  const ref = useMount((el) => s.mountConvert(el), []);
  const max = { max: t.bytes(CONVERT_MAX) };
  const say = too ? (format ? t('Minify and String show here for files up to {max}: Convert’s “Write to a file” minifies any size', max) : t('Converting here works on files up to {max}: Write to a file converts any size', max)) : error ? t.msg(error) : null;
  return (
    <>
      {say && <div className="cv-note">{say}</div>}
      {!say && note && <div className="cv-note">{t.msg(note)}</div>}
      <div id={format ? 'hg-format-out' : 'hg-convert'} className={`cv ${PRIVATE}`} ref={ref} hidden={!!say} tabIndex={0} aria-label={t(format ? 'Formatted output' : 'Converted output')}>
        <div className="cv-sizer">
          <div className="cv-rows" />
        </div>
      </div>
    </>
  );
}

/** Graph and Compare: not for files this big yet, said kindly, with where to go instead. */
/** Compare: not for files this large, said kindly, with where to go instead. */
function NotYet({ s }: { s: HugeSession }) {
  const t = useT();
  return (
    <div id="hg-compare" className="hg-notyet" tabIndex={-1}>
      <Icon name="diff" size={22} />
      <b>{t('Compare works with documents up to {max}', { max: t.bytes(CONVERT_MAX) })}</b>
      <p>{t('To compare parts of this file, save a value as a file and open it in another tab.')}</p>
      <button type="button" className="btn" onClick={() => s.setView('tree')}>
        <Icon name="tree" size={14} />
        <span className="lbl">{t('Open the tree')}</span>
      </button>
      {s.fitsEditor && (
        <button type="button" className="btn" onClick={() => s.openInEditor()}>
          <Icon name="code" size={14} />
          <span className="lbl">{t('Open in editor')}</span>
        </button>
      )}
    </div>
  );
}

/**
 * The graph of the part being explored (lib/huge/graph.ts draws it with the normal tool's graph): its root,
 * a few levels deep, "+N more" rows reading the next items.
 */
function GraphView({ s, hidden }: { s: HugeSession; hidden: boolean }) {
  const ref = useMount((el) => s.mountGraph(el), []);
  // The page's theme (Light, Dark, System): the graph's colours follow.
  const theme = useUI((u) => u.settings.theme);
  useEffect(() => s.themeChanged(), [s, theme]);
  // (The graph names itself and its keys: see GraphView.)
  return <div id="hg-graph" className="gv hg-graph" ref={ref} tabIndex={0} hidden={hidden} />;
}

/** Where the graph starts (click: up a level), how much it shows, and showing it from the selected value. */
function GraphWhere({ s }: { s: HugeSession }) {
  const g = useHuge(s.ui, (u) => u.graph);
  const hasSel = useHuge(s.ui, (u) => !!u.sel);
  const t = useT();
  if (!g) return <span className="muted sm nowrap">{t('Loading…')}</span>;
  return (
    <span className="hg-gwhere">
      <button type="button" className="btn icon sm" disabled={!g.up} onClick={() => void s.graphUp()} aria-label={t('Up a level')} data-tip={`${t('Up a level')}${t(' · ')}U`}>
        <Icon name="up" size={14} />
      </button>
      <span className={`path hg-gpath ${PRIVATE}`} title={g.path}>
        {g.path.length > 120 ? g.path.slice(0, 120) + '…' : g.path}
      </span>
      <span className={`muted sm nowrap ${PRIVATE}`} title={g.full ? t('The graph shows {n} values at most: show it from a part to see more', { n: t.num(2000) }) : undefined}>
        {g.full ? t('{n} values (all it shows)', { n: t.num(g.shown) }) : t.n(g.shown, '{n} value', '{n} values')}
      </span>
      <button type="button" className="btn sm" disabled={!hasSel} onClick={() => void s.graphFrom()} data-tip={`${t('Show the graph from the selected value')}${t(' · ')}R`}>
        {t('From selected')}
      </button>
    </span>
  );
}

function GraphIcons({ s, find }: { s: HugeSession; find: ReactNode }) {
  return (
    <div className="vicons">
      {find}
      <IconBtn icon="copy" label="Copy value" onClick={() => void s.copyValue()} />
      <Menu label="More options">
        {(close) => (
          <>
            <MHead>Graph</MHead>
            <MItem label="Fit to screen" keys="0" onClick={() => s.graphFit()} close={close} />
            <MItem label="Zoom in" keys="+" onClick={() => s.graphZoom(1.25)} close={close} />
            <MItem label="Zoom out" keys="-" onClick={() => s.graphZoom(0.8)} close={close} />
            <MItem label="Collapse all" onClick={() => s.graphCollapse()} close={close} />
            <MSep />
            <MItem label="Up a level" keys="U" onClick={() => void s.graphUp()} close={close} />
            <MItem label="Show the graph from the selected value" keys="R" onClick={() => void s.graphFrom()} close={close} />
            <MSep />
            <MItem label="Copy path" keys="P" onClick={() => s.copyPath()} close={close} />
            <MItem label="Copy value" keys="C" onClick={() => void s.copyValue()} close={close} />
            <MItem label="Save value as file" keys="mod+S" onClick={() => s.saveValue()} close={close} />
            <MSep />
            <MItem label="Export PNG" onClick={() => void s.graphExport('png')} close={close} />
            <MItem label="Export SVG" onClick={() => void s.graphExport('svg')} close={close} />
          </>
        )}
      </Menu>
    </div>
  );
}

// ── Status bar ──────────────────────────────────────────────────────────────

function Status({ s }: { s: HugeSession }) {
  const st = useHuge(s.ui, (u) => u.index);
  const size = useHuge(s.ui, (u) => u.size);
  const eta = useHuge(s.ui, (u) => u.eta);
  const took = useHuge(s.ui, (u) => u.took);
  const t = useT();
  if (!st.done && !st.cancelled) {
    return (
      <span className="st muted hg-st">
        <i className="spin" />
        <span className="st-msg">
          {t('Indexing {done} of {size}', { done: t.bytes(st.bytes), size: t.bytes(size) })}
          {eta !== null && eta >= 1 && <span className="st-pct"> {t('· ~{time} left', { time: t.dur(Math.ceil(eta)) })}</span>}
        </span>
        <button type="button" className="st-link hg-cancel" onClick={() => s.cancel()} data-tip={s.canStop ? t('Stop indexing: what is read so far stays open') : t('Stop and close the file')} data-tip-up="">
          {t('Cancel')}
        </button>
      </span>
    );
  }
  // (Empty, as a new editor: ready for a document.)
  if (size === 0)
    return (
      <span className="st muted">
        <span className="st-msg">{t('Ready')}</span>
      </span>
    );
  const p = s.problem();
  if (p && p.kind !== 'warning') {
    return (
      <button type="button" className={`st st-link ${p.kind === 'error' ? 'err' : 'warn'}`} onClick={() => void s.gotoError()} title={t('Go to error')}>
        <i className="dot" />
        <span className="st-msg">{t('Ln {line}, Col {col}: {msg}', { line: t.num(p.line), col: t.num(p.col), msg: t.msg(p.msg) })}</span>
      </button>
    );
  }
  const stats = (
    <span className="stats muted" title={took !== null ? t('Indexed in {time}', { time: t.dur(Math.max(1, Math.round(took / 1000))) }) : undefined}>
      {t.n(st.lines, '{n} line', '{n} lines')} · {t.n(st.nodes, '{n} node', '{n} nodes')} · {t('depth {depth}', { depth: st.depth })}
    </span>
  );
  if (st.cancelled) {
    return (
      <>
        <span className="st warn">
          <i className="dot" />
          <span className="st-msg">{t('Indexing stopped at {done} of {size}', { done: t.bytes(st.bytes), size: t.bytes(size) })}</span>
        </span>
        {stats}
      </>
    );
  }
  return (
    <>
      <span className="st ok" title={st.jsonl ? t('One JSON value per line, shown as an array of records') : undefined}>
        <i className="dot" />
        <span className="st-msg">{st.jsonl ? t.n(st.records, 'JSON Lines · {n} record', 'JSON Lines · {n} records') : t('Valid JSON')}</span>
        {st.status && st.status.warnings > 0 && (
          <button type="button" className="st-link warn" onClick={() => void s.gotoError()} title={st.status.msg ? t.msg(st.status.msg) : undefined}>
            · {st.status.more ? t('{n}+ duplicate keys', { n: t.num(st.status.warnings) }) : t.n(st.status.warnings, '{n} duplicate key', '{n} duplicate keys')}
          </button>
        )}
      </span>
      <Sizes s={s} size={size} />
      {stats}
    </>
  );
}

const CODECS = [
  ['gzip', 'gzip'],
  ['brotli', 'brotli'],
  ['zstd', 'zstd'],
] as const;

/** Raw, minified and compressed sizes side by side, as the normal status bar shows them (session.ts keepSoon). */
function Sizes({ s, size }: { s: HugeSession; size: number }) {
  const sizes = useHuge(s.ui, (u) => u.sizes);
  const t = useT();
  const less = (n: number) => (size > n ? t(' · ') + t('{percent}% smaller than the input', { percent: Math.round((1 - n / size) * 100) }) : '');
  return (
    <span className={sizes?.stale ? 'sizes stale' : 'sizes'}>
      <span className="sz sz-raw" data-tip={t('Input, as typed')} data-tip-up="">
        {t.bytes(size)} <i>{t('raw')}</i>
      </span>
      {sizes && (
        <>
          <span className="sz sz-min" data-tip={t('Minified') + less(sizes.min)} data-tip-up="">
            {t.bytes(sizes.min)} <i>{t('min')}</i>
          </span>
          {CODECS.map(([k, label]) => {
            const n = sizes[k];
            return n === undefined ? null : (
              <span key={k} className="sz" data-tip={t('Minified, then {codec}-compressed (what a server sends)', { codec: label }) + less(n)} data-tip-up="">
                {t.bytes(n)} <i>{label}</i>
              </span>
            );
          })}
        </>
      )}
    </span>
  );
}

/** The status, in the tool's own status bar (`bar`). */
function StatusPortal({ s, bar, portal }: { s: HugeSession; bar: HTMLElement | null; portal: Portal }) {
  return bar ? portal(<div className={`sb-l hg-sb ${PRIVATE}`}>{<Status s={s} />}</div>, bar) : null;
}

// ── Root ────────────────────────────────────────────────────────────────────

/**
 * The Schema view's results: the normal path's panel (JsonTool's SchemaColumn portals it here, store.schemaHost), its
 * schema editor in its column beside the file (html[data-huge-sch]: the four columns, as Compare's).
 */
function SchemaHost() {
  const ref = useCallback((el: HTMLDivElement | null) => store.set({ schemaHost: el }), []);
  useLayoutEffect(() => {
    document.documentElement.dataset.hugeSch = '';
    return () => {
      delete document.documentElement.dataset.hugeSch;
      store.set({ schemaHost: null });
    };
  }, []);
  return <div id="hg-schema" className="cmp-host hg-sch" ref={ref} tabIndex={-1} />;
}

/** The Schema view on a file bigger than it reads: said so, with Open in editor (up to 300 MB). */
function SchemaTooBig({ s }: { s: HugeSession }) {
  const t = useT();
  return (
    <div id="hg-schema" className="hg-notyet" tabIndex={-1}>
      <Icon name="check" size={22} />
      <b>{t('Validating works with documents up to {max}', { max: t.bytes(CONVERT_MAX) })}</b>
      {s.fitsEditor && (
        <button type="button" className="btn" onClick={() => s.openInEditor()}>
          <Icon name="code" size={14} />
          <span className="lbl">{t('Open in editor')}</span>
        </button>
      )}
    </div>
  );
}

/** Compare's modified document, in a column of its own while Compare shows (html[data-huge-cmp]: the four columns). */
function CompareColumn({ s }: { s: HugeSession }) {
  const on = useHuge(s.ui, (u) => u.view === 'compare') && s.size <= CONVERT_MAX;
  useLayoutEffect(() => {
    if (!on) return;
    document.documentElement.dataset.hugeCmp = '';
    return () => {
      delete document.documentElement.dataset.hugeCmp;
    };
  }, [on]);
  return on ? <CompareSide s={s} /> : null;
}

/** An empty document: the tool's name and the ways to start show over it (html[data-huge-blank]), as over the editor's. */
function BlankMarker({ s }: { s: HugeSession }) {
  const blank = useHuge(s.ui, (u) => u.size === 0 && u.index.done);
  useLayoutEffect(() => {
    if (!blank) return;
    document.documentElement.dataset.hugeBlank = '';
    return () => {
      delete document.documentElement.dataset.hugeBlank;
    };
  }, [blank]);
  return null;
}

/** The status bar's caret is the text editor's while it's open (html[data-huge-edit]): the normal editor's after. */
function CaretMarker({ s }: { s: HugeSession }) {
  const editing = useHuge(s.ui, (u) => !!u.fe);
  useLayoutEffect(() => {
    if (!editing) return;
    const was = store.get().cursor;
    document.documentElement.dataset.hugeEdit = '';
    return () => {
      delete document.documentElement.dataset.hugeEdit;
      store.set({ cursor: was });
    };
  }, [editing]);
  return null;
}

function HugePane({ s, paneRef }: { s: HugeSession; paneRef: (el: HTMLElement | null) => void }) {
  const view = useHuge(s.ui, (u) => u.view);
  const sorted = useUI((u) => u.settings.sortKeys);
  const styled = useHuge(s.ui, (u) => u.style !== 'pretty' || sorted);
  const t = useT();
  // Views are made the first time they are shown, then kept (their place, what is open).
  const [seen, setSeen] = useState<Set<HugeView>>(() => new Set([view]));
  if (!seen.has(view)) setSeen(new Set(seen).add(view));
  return (
    <section className="pane hg" aria-label={t('Viewer')} ref={paneRef}>
      <ViewBar s={s} />
      <div
        className={`view ${PRIVATE}`}
        onContextMenu={(e) => {
          // The edit menu on the tree, table and graph (Shift+right click: the browser's, as in the normal tool).
          const el = e.target as HTMLElement;
          if (!s.editable || e.shiftKey || !el.closest('#hg-tree, #hg-table, #hg-graph') || el.closest('.hg-box')) return;
          e.preventDefault();
          s.pickUnder(el);
          s.openMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <RestoreBar s={s} />
        <ErrorBanner s={s} />
        <FindBar s={s} />
        <AskBar s={s} />
        {seen.has('format') && <FormatView s={s} hidden={view !== 'format' || styled} />}
        {view === 'format' && styled && <ConvertOut s={s} format />}
        {seen.has('tree') && <TreeView s={s} hidden={view !== 'tree'} />}
        {seen.has('table') && <TableView s={s} hidden={view !== 'table'} />}
        {seen.has('shape') && <ShapeView s={s} hidden={view !== 'shape'} />}
        {view === 'convert' && <ConvertView s={s} />}
        {seen.has('graph') && <GraphView s={s} hidden={view !== 'graph'} />}
        {view === 'compare' && (s.size > CONVERT_MAX ? <NotYet s={s} /> : <CompareDiff s={s} />)}
        {view === 'schema' && (s.size > CONVERT_MAX ? <SchemaTooBig s={s} /> : <SchemaHost />)}
        <EditBoxView s={s} />
        <EditMenu s={s} />
        <TextDialog s={s} />
        <CloseConfirm s={s} />
        <SaveAsk s={s} />
      </div>
    </section>
  );
}

export default function HugeTool({ portal }: { portal: Portal }) {
  const [s] = useState(() => current);
  const t = useT();
  // The tool's own status bar (pages left keep theirs in the document, hidden).
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const paneRef = useCallback((el: HTMLElement | null) => {
    if (el) setBar(el.closest('.app')?.querySelector<HTMLElement>('.statusbar') ?? null);
  }, []);
  useLayoutEffect(() => {
    if (!s) return;
    // (The page's empty document: what was typed meanwhile, and the keys, before the editor they went to hides.)
    const typing = s.shown();
    document.documentElement.dataset.huge = '';
    // The open view takes the keys (the text editor, for the page's empty document that had them).
    if (!typing) requestAnimationFrame(() => document.querySelector<HTMLElement>(`#hg-${s.ui.get().view}`)?.focus({ preventScroll: true }));
    return () => {
      delete document.documentElement.dataset.huge;
    };
  }, [s]);
  if (!s || s.closed) return null;
  return (
    <>
      <section className="pane hg-in" aria-label={t('JSON input')}>
        <FileBar s={s} />
        <Progress s={s} />
        <InputView s={s} />
        {/* (Takes the keys while the text editor opens: session.ts shown.) */}
        <textarea className="hg-proxy" tabIndex={-1} aria-hidden="true" />
      </section>
      <CompareColumn s={s} />
      <HugePane s={s} paneRef={paneRef} />
      <CaretMarker s={s} />
      <BlankMarker s={s} />
      <StatusPortal s={s} bar={bar} portal={portal} />
    </>
  );
}
