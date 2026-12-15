/*
 * A huge file, open: what huge mode's views get. The session owns the source (the core's index, or
 * SmallSource), the views the UI mounts (tree, lines, table), the selection, Find, "Go to", copying and
 * saving values, and the index's progress. The engine only routes a big file here (Engine.loadFile) and
 * hands over the keys and the view switch while it is open (HugeHook); opening any other document closes it.
 */
import { ARR, OBJ, STR, parse } from '../json/parser';
import { stringify } from '../json/format';
import { formatPath, parsePath } from '../json/path';
import { rt } from '../i18n/ui';
import { reportError, track } from '../analytics';
import { store } from '../engine/store';
import { setHugeKeep } from '../engine/instance';
import type { FormatJob, Measured } from './format.worker';
import type { ConvertJob, Converted } from './convert.worker';
import type { CodeView } from '../engine/codeview';
import { targetInfo } from '../engine/targets';
import { kit } from './kit';
import { utf8Bytes } from './utf8';
import { MAX_DOCUMENT, holdsEscapedJson, holdsJson, oneEngine } from '../engine/rules';
import type { ReactNode } from 'react';
import type { Portal } from './kit';
import { fileKind, type Events, type InputSource } from '../analytics/events';
import { StreamFind } from './find';
import { HugeLinesView } from './lines-view';
import { HUGE_VIEWS, HugeStore, type Ask, type EditUI, type HugeUI, type HugeView, type OutputStyle } from './state';
import type { LineHighlighter } from '../engine/codeview';
import { HugeEditing, adjustPath, boxText, dedent, editError, kindOf, valueJson, type Effect, type EditOp, type ValueKind } from './edits';
import { pickExisting, pickFile, pickSave, pickers, watchDrops, writable } from './handles';
import { planSave, readable, sameFile, type SaveChoice } from './save-plan';
import { PASTE_MAX } from './text-window';
import { HugeTasks } from './tasks';
import { HugeTableView } from './table-view';
import { HugeGraph } from './graph';
import { HugeTreeView } from './tree-view';
import type { Open } from './tree-model';
import type { HugeNode, HugeSource, IndexState, Seg } from './source';
import type { Editor } from '../engine/editor';

/** Bytes a value may have to be copied (bigger: save it as a file). */
export const COPY_MAX = 16 * 1024 * 1024;
/** Format input and Minify input in place: documents up to this size (bytes; bigger: Convert writes a copy). */
export const FORMAT_MAX = 64 * 1024 * 1024;
/** Documents kept for the next visit up to this (bytes; the editor's MAX_PERSIST, in characters). */
const KEEP_MAX = 2_500_000;
/** How often the views re-read counts that grow while indexing (ms). */
const GROW_EVERY = 1000;

/** What the session needs of the engine (the Engine itself). */
export interface HugeHost {
  toast(msg: string, kind?: 'ok' | 'err' | 'info', action?: { label: string; run: () => void }, ms?: number): void;
  readonly indent: string;
  /** Soft wrap: the setting (Alt+Z), for this one's editors and code views; told of changes by the hook's `wrap`. */
  readonly wrap: boolean;
  openFile(): void;
  saveBlob(blob: Blob, name: string): void;
  /** Back to the editor (huge mode closed by the user). */
  focusEditor(): void;
  /** Opens a file (again: as text, whatever it looks like). `editor`: in the editor, whatever its size (up to MAX_DOCUMENT). */
  loadFile(f: File, source: InputSource, asText: boolean, editor?: boolean): Promise<void>;
  /** The normal tool's editor (huge mode makes another of its kind for "Edit as text": see kit.ts). */
  readonly ed: Editor;
  /** The normal tool's Convert output view (huge mode's Convert makes another of its kind: see kit.ts). */
  readonly code: CodeView;
  /** Convert's target chosen here, kept as the normal tool's setting. */
  setConvertTarget(target: string): void;
  /** The document as it is now, kept for the next visit as the editor's is (null: too big to keep). */
  keepDoc(text: string | null, name: string, edited?: boolean): void;
  /** The Format view's output style chosen here, kept as the normal tool's settings (minify, escape). */
  setOutputStyle(style: OutputStyle): void;
  /** The normal Format view's JSON highlighter (rows that may start inside a string), for the minified outputs. */
  readonly jsonRow: LineHighlighter;
  /** The Schema view's document (this one's, while it shows: feedSchema), its watch, and its column and panel shown. */
  hugeDoc: { id: number; text: string; jump(at: number, focus: boolean): void } | null;
  readonly docWatch: ((doc: { text: string | null; id: number } | null) => void) | null;
  hugeSchema(on: boolean, view?: Exclude<HugeView, 'shape' | 'schema'>): void;
  /** What was typed in the editor before the empty document showed (one engine), and its caret: taken from it. */
  takeTyped(blank: boolean): { text: string; caret: number; keys: EarlyKey[] } | null;
  /** Nothing left to undo (or redo) here: the document a load replaced back (or the loaded one again). True: done. */
  undoHugeLoad(op: 'undo' | 'redo'): boolean;
  /** A whole document pasted over everything here: true if the tool opens it elsewhere (a JWT, decoded in the editor). */
  pasteDoc(text: string): boolean;
}

/** What the engine asks of huge mode while it is open (once closed, it takes nothing: every answer is false). */
export interface HugeHook {
  /** A key the tool's shortcuts would take: true if huge mode took it (and stopped it). */
  key(e: KeyboardEvent): boolean;
  /** A view switch (tabs, Alt+digit, the palette): true if huge mode took it. */
  view(v: HugeView): boolean;
  /** Find (Ctrl+F, /): true if huge mode took it. */
  find(): boolean;
  /** Another document replaces the huge one. */
  close(): void;
  /** The tool is left (its engine destroyed, the page kept): the file stays open for the next engine there. */
  leave(): void;
  /** Soft wrap turned on or off (Alt+Z, the menus). */
  wrap(on: boolean): void;
  /** Open (false once closed). */
  live(): boolean;
  /** The document's name ('' for one typed or pasted). */
  name(): string;
  /**
   * The document's text as it is now (what's typed included), read whole: for an AI agent's tools and share links.
   * Null: bigger than CONVERT_MAX, or closed.
   */
  text(): Promise<string | null>;
  /** Compare's modified document while Compare shows (else null). */
  compared(): string | null;
  /** The Format view's output style chosen elsewhere (an agent, the palette). */
  style(style: OutputStyle): void;
  /** Convert's target chosen elsewhere. */
  target(target: string): void;
  /** Repair (or another rewrite) in place, as its command; resolves once done. */
  reformat(kind: Reformat): Promise<void>;
  /** Compare's modified document given (an agent's): Compare shows it. */
  compare(text: string): void;
}

export interface HugeOpen {
  name: string;
  source: InputSource;
  /** Opened in huge mode by the debug override (localStorage['tk:hugeMin']). */
  forced: boolean;
  /** The file's size and last change (Save tells the opened file from another by them). */
  size: number;
  lastModified: number;
  /** The file's handle, when huge mode opened it (its Open file, or a drop on it): Save writes into it. */
  handle: FileSystemFileHandle | null;
  /** The file itself (read before saving over a picked file, to check it still is as it was opened). */
  file: Blob;
  /** A copy made for huge mode (a .gz file decompressed): Save makes a new file, never offers to overwrite it. */
  copy: boolean;
  /** The page's empty document (one engine: Engine.startBlank), nothing opened: named nothing, its opening not reported. */
  blank?: boolean;
  /** A landing page's sample: its opening isn't reported (the editor's isn't). */
  quiet?: boolean;
}

/** A key or paste before the text editor is there to take it (see catchEarly): it acts there once it is. */
export type EarlyKey = { init: KeyboardEventInit; key: string; mod: boolean } | { paste: string };

/** Where an edit was asked from (the huge_edit event). */
export type EditFrom = Events['huge_edit']['from'];
/** The most a value's text may be for the edit box (more: the text dialog). */
const BOX_MAX = 64 * 1024;
/** Typing joined into one undo step by the core: changes this close together (ms, editor.ts TYPING_MS). */
const TYPING_PAUSE = 1000;
/** A pause in typing this long (ms): the views read the document again (the text editor's changes shown there). */
const TYPED_REFRESH = 600;
/** How long another tab must have held the file before the file bar says so (ms; REVIEW-4 m4). */
const OTHER_TAB_MS = 1000;
/** How long "Discarded the 12 kept changes · Undo" is offered (ms). */
const ASIDE_MS = 10_000;
/** Closing waits this long at most for what's typed in the Format view to be taken in (ms). */
const TYPED_WAIT = 3000;

/** What the Format view's editing window does for the session (components/huge/HugeFormatEdit.tsx). */
export interface FormatEditApi {
  /** Resolves once everything typed is taken in by the document. */
  flush(): Promise<void>;
  /** The caret's byte in the document. */
  caretByte(): number;
  /** The window read again where it is (after undo). */
  reload(): Promise<void>;
  /** The caret at byte `at` (the window read there if it's outside); the keys to it unless `focus` is false. */
  goto(at: number, focus?: boolean): Promise<void>;
  /** Where the editor is scrolled (px: the file as written's rows are as tall, so it shows the same lines). */
  top(): number;
  /** The whole document as typed, when the window holds all of it (a small one); else null. */
  whole(): string | null;
}

/** Ids of a huge document's versions for the Schema view (Engine.hugeDoc): apart from the engine's docIds. */
const HUGE_DOC_ID = 1 << 30;

/** Convert to a language or a format: documents up to this size (bytes; bigger: whole-file commands, streamed). */
export const CONVERT_MAX = 64 * 1024 * 1024;

/** A worker of its own for one job (`make`: new Worker(new URL(…)) written out, for the bundler): posts `msg`, resolves with its one answer. */
function oneShot<T>(make: () => Worker, msg: unknown): Promise<T> {
  return new Promise((done, fail) => {
    const w = make();
    w.onmessage = (e: MessageEvent<T>) => {
      w.terminate();
      done(e.data);
    };
    w.onerror = (e) => {
      w.terminate();
      fail(new Error(e.message));
    };
    w.postMessage(msg);
  });
}

/** The document converted in a worker of its own (convert.worker.ts). */
const convertOff = (job: ConvertJob) => oneShot<Converted>(() => new Worker(new URL('./convert.worker.ts', import.meta.url)), job);
/** The document as an Excel workbook, made in a worker of its own (xlsx.worker.ts); null: not JSON. */
const xlsxOff = (text: string, lines: boolean, name: string) => oneShot<Blob | null>(() => new Worker(new URL('./xlsx.worker.ts', import.meta.url)), { text, lines, name });

/** What reformat writes: Format input, Minify input, Sort keys (A to Z), Repair. */
export type Reformat = 'format' | 'minify' | 'sort' | 'repair' | 'unescape';

/** A document written again in a worker of its own (format.worker.ts): `out` null when it isn't JSON. */
/** The most the status bar's minified and compressed sizes are measured for (the document's bytes). */
const SIZES_MAX = 32 * 1024 * 1024;
const reformatOff = (job: FormatJob) => oneShot<{ out: string | null; fixed: number; sizes?: Measured | null }>(() => new Worker(new URL('./format.worker.ts', import.meta.url)), job);

let seq = 0;
/** The open session (components/huge/HugeTool.tsx reads it). */
export let current: HugeSession | null = null;
const setCurrent = (s: HugeSession | null) => {
  current = s;
};

type HugeSize = Events['huge_opened']['size'];
const SIZES: [number, HugeSize][] = [
  [300 * 1024 ** 2, '0-300MB'],
  [1024 ** 3, '300MB-1GB'],
  [10 * 1024 ** 3, '1-10GB'],
  [100 * 1024 ** 3, '10-100GB'],
];
export const hugeSize = (bytes: number): HugeSize => SIZES.find(([edge]) => bytes < edge)?.[1] ?? '100GB+';

export class HugeSession {
  readonly id = ++seq;
  readonly ui: HugeStore;
  private tree: HugeTreeView | null = null;
  private lines: HugeLinesView | null = null;
  /** The document as written (the left pane). */
  private input: HugeLinesView | null = null;
  private table: HugeTableView | null = null;
  private graph: HugeGraph | null = null;
  private root: HugeNode | null = null;
  /** The selected value and its path. */
  /** (`at`: its index path, where known: which member, where names repeat.) */
  private sel: { node: HugeNode; path: Seg[]; at?: number[] } | null = null;
  /** The table's container and its path. */
  private tableAt: { node: HugeNode | null; path: Seg[] } = { node: null, path: [] };
  private find: StreamFind;
  /** The Format view's mode was chosen (by the user, or once from the file's shape). */
  private stopState: () => void;
  private began = performance.now();
  private samples: [number, number][] = [];
  private grewAt = 0;
  private growTimer: ReturnType<typeof setTimeout> | 0 = 0;
  private reported = false;
  private dead = false;
  /** The container a "Go to index" bar is for. */
  private askOpen: Open | null = null;
  private rootBusy = false;
  /** The file has several top-level values (as last seen). */
  private multi = false;
  /** The Shape panel's and the commands' work (made when first shown). */
  private work: HugeTasks | null = null;
  private closers: (() => void)[] = [];
  /** Edits (null: the source can't edit). */
  private editing: HugeEditing | null = null;
  /** The opened file's handle (Save writes into it), its size and last change as last saved or opened. */
  private handle: FileSystemFileHandle | null;
  private file: { size: number; lastModified: number };
  /** The opened file (or the one saved in place): what the document reads. */
  private opened: Blob;
  /** "Save changes to big.json" is asked: its answer. */
  private saveAnswer: ((a: SaveChoice) => void) | null = null;
  private saving: { stop(): void } | null = null;
  /** A kept session of this file: not looked at yet, offered (the banner), or answered (restored, dropped, edited on). */
  private offer: 'none' | 'shown' | 'done' = 'none';
  /** Where the edit box or text dialog was opened from (the huge_edit event). */
  private editFrom: EditFrom = 'menu';

  /**
   * `viewer`: its UI (components/huge/HugeTool.tsx) as JsonTool renders it (the store holds it while the
   * session is open).
   */
  /** The page it was opened on: it shows there only (Next.js keeps other pages, each with its own tool). */
  private readonly path = location.pathname;

  constructor(
    private host: HugeHost,
    readonly src: HugeSource,
    readonly meta: HugeOpen,
    viewer: (portal: Portal) => ReactNode,
  ) {
    this.viewer = (portal) => (location.pathname === this.path ? viewer(portal) : null);
    const index = src.state();
    // (Starts in the view the tool shows, when huge mode has it.)
    const shown = store.get().settings.view;
    // (One engine: every document here, opened in the view the tool shows, Format first.)
    const view = shown === 'format' || shown === 'tree' || shown === 'table' ? shown : oneEngine() ? (shown === 'graph' || shown === 'convert' ? shown : 'format') : 'tree';
    this.ui = new HugeStore({
      name: meta.name,
      size: src.size,
      view,
      mode: 'pretty',
      wrap: host.wrap,
      style: store.get().settings.escape ? 'string' : store.get().settings.minify ? 'minify' : 'pretty',
      index,
      rate: 0,
      eta: null,
      took: null,
      sel: null,
      find: { q: '', total: 0, index: -1, read: 0, done: true, more: false, waiting: false, open: false, seq: 0 },
      ask: null,
      table: { path: '$', rows: 0, cols: 0, ok: false },
      lines: 0,
      noRoot: false,
      graph: null,
      edit: src.edits ? { ready: false, edited: false, steps: 0, canUndo: false, canRedo: false, busy: false, saving: null, restore: null, confirm: false, saveAsk: false, inPlace: !!meta.handle, keeping: 'no' } : null,
      box: null,
      textEdit: null,
      menu: null,
      fe: null,
      feInfo: null,
      feReady: false,
      docVer: 0,
      cmpSet: 0,
      sizes: null,
      escaped: false,
      cmpText: '',
      cmpName: null,
      // (A file too big to convert here: Convert opens on the whole-file commands.)
      conv: { target: meta.size > CONVERT_MAX ? 'file' : store.get().settings.target || 'typescript', loading: false, error: null, note: null, too: false },
    });
    this.handle = meta.handle;
    this.file = { size: meta.size, lastModified: meta.lastModified };
    this.opened = meta.file;
    if (src.edits) {
      this.editing = new HugeEditing({
        src,
        selPath: () => this.sel?.path ?? null,
        selAt: () => this.sel?.at ?? null,
        changed: (fx, select, selectAt) => this.afterEdit(fx, select, selectAt),
        refused: (msg) => this.host.toast(msg, 'info'),
        failed: (e) => this.failed(e),
      });
      window.addEventListener('beforeunload', this.onUnload);
      // (A file dropped meanwhile brings its handle: saved in place.)
      this.closers.push(watchDrops());
      // The palette's edit commands (components/dialogs.tsx).
      const cmd = (e: Event) => this.command((e as CustomEvent<string>).detail);
      window.addEventListener('tk:huge-cmd', cmd);
      this.closers.push(() => window.removeEventListener('tk:huge-cmd', cmd));
    }
    this.find = new StreamFind(src, (at) => void this.jumpTo(at), () => this.ui.set({ find: { ...this.ui.get().find, ...this.find.view() } }), (e) => this.failed(e));
    this.stopState = src.onState(this.onState);
  }

  /** Left open when the tool was left (leave): its first engine's load signal, aborted then, doesn't close it. */
  private left = false;

  /** The load it came from was stopped: another document replaces it (not the tool being left: see leave). */
  aborted() {
    if (!this.left) this.close();
  }

  /** Its UI as JsonTool renders it, on its own page only (see path). */
  private readonly viewer: (portal: Portal) => ReactNode;

  /**
   * The tool left (Next.js keeps the page; the tool is made again when it is back, with another engine): the file
   * stays open, and the next engine on its page takes it (rehost), as the editor keeps its document.
   */
  private leave() {
    if (this.dead) return;
    this.left = true;
    setHugeKeep((e) => this.rehost(e as unknown as HugeHost));
    // (Shown nowhere meanwhile: other pages' tools are their own.)
    if (store.get().huge === this.viewer) store.set({ huge: null });
  }

  /** A new engine on this file's page: it's the host now, and gets the hook (null: another page, or closed). */
  private rehost(host: HugeHost): HugeHook | null {
    if (this.dead || location.pathname !== this.path) return null;
    setHugeKeep(null);
    this.left = false;
    this.host = host;
    store.set({ huge: this.viewer });
    // (The Schema view open: the new engine's column and panel, on this document.)
    if (this.ui.get().view === 'schema') {
      host.hugeSchema(true);
      void this.feedSchema();
    }
    return this.hook;
  }

  /** Shows the file: huge mode takes the viewer and the keys. */
  async start() {
    if (current && current !== this) current.close();
    setCurrent(this);
    store.set({ huge: this.viewer });
    this.onState(this.src.state());
    await this.readRoot();
  }

  /** Reads the root (again as indexing goes on, until the first value is there). */
  private async readRoot() {
    if (this.dead || this.root || this.rootBusy) return;
    this.rootBusy = true;
    try {
      const root = await this.src.root();
      if (this.dead) return;
      if (!this.root && !performance.getEntriesByName('tk:huge:root').length) performance.mark('tk:huge:root');
      this.root = root;
      this.ui.set({ noRoot: false });
      this.tableAt = { node: root, path: [] };
      this.tree?.setRoot(root);
      this.table?.setNode(root);
      this.ui.set({ table: { path: '$', rows: root.count, cols: 0, ok: root.t >= ARR } });
    } catch (e) {
      if (this.dead) return;
      // Not even a first value yet: tried again as indexing goes on; at its end, the error says why.
      const st = this.src.state();
      if (st.done) {
        this.ui.set({ noRoot: true });
        if (!st.error) this.failed(e);
      }
    } finally {
      this.rootBusy = false;
    }
  }

  readonly hook: HugeHook = {
    key: (e) => {
      if (this.dead || !this.key(e)) return false;
      e.preventDefault();
      e.stopPropagation();
      return true;
    },
    view: (v) => !this.dead && (this.setView(v), true),
    find: () => !this.dead && (this.openFind(), true),
    close: () => this.close(),
    leave: () => this.leave(),
    wrap: (on) => {
      if (this.dead) return;
      this.ui.set({ wrap: on });
      this.code?.setWrap(on);
    },
    live: () => !this.dead,
    name: () => this.ui.get().name,
    text: () => this.wholeText(),
    compared: () => (!this.dead && this.ui.get().view === 'compare' ? this.ui.get().cmpText : null),
    // (Sort keys too: the setting changed with it, made again when it did.)
    style: (style) => {
      if (this.dead) return;
      if (style !== this.ui.get().style) this.ui.set({ style, conv: { ...this.ui.get().conv, error: null, note: null } });
      void this.runConvert();
    },
    target: (target) => {
      const c = this.ui.get().conv;
      if (this.dead || target === c.target) return;
      this.ui.set({ conv: { ...c, target, error: null, note: null } });
      void this.runConvert();
    },
    reformat: (kind) => (this.dead ? Promise.resolve() : this.reformat(kind, 'toolbar')),
    compare: (text) => {
      if (this.dead) return;
      this.setCompareText(text, null);
      // (Compare's editor takes it, open already or when it opens.)
      this.ui.set({ cmpSet: this.ui.get().cmpSet + 1 });
      this.setView('compare');
    },
  };

  private keepTimer = 0;
  /** An edit since the document was last kept (a landing page's sample is kept from then: Engine.keepDoc). */
  private keptEdit = false;
  /** The document kept for the next visit (as the editor keeps its own), once edits rest: when small enough (KEEP_MAX). */
  private keepSoon(edited = false) {
    clearTimeout(this.keepTimer);
    this.keptEdit ||= edited;
    const sizes = this.ui.get().sizes;
    if (sizes && !sizes.stale) this.ui.set({ sizes: { ...sizes, stale: true } });
    this.keepTimer = window.setTimeout(async () => {
      if (this.dead) return;
      const name = this.ui.get().name;
      const st = this.src.state();
      const size = st.docSize ?? this.src.size;
      // (Its sizes, as the normal status bar's: of strict JSON, one value, up to SIZES_MAX.)
      const measure = size > 0 && size <= SIZES_MAX && st.done && st.status?.kind === 'valid' && !st.jsonl && !st.multi;
      const ed = this.keptEdit;
      this.keptEdit = false;
      if (size > KEEP_MAX) this.host.keepDoc(null, name, ed);
      if (size > SIZES_MAX) return this.ui.set({ sizes: null, escaped: false });
      const ver = this.ui.get().docVer;
      const text = await this.wholeText();
      if (this.dead) return;
      if (size <= KEEP_MAX) this.host.keepDoc(text, name, ed);
      // (JSON written as a string, as the normal path tells it: a string holding JSON, or escapes pasted without quotes.)
      const head = text?.slice(0, 4000).trim() ?? '';
      const kind = st.status?.kind;
      let escaped = false;
      try {
        escaped = !!text && st.done && (kind === 'valid' ? head[0] === '"' && holdsJson(JSON.parse(text) as string) : !!kind && head.includes('\\"') && /^"?\s*[[{]/.test(head) && holdsEscapedJson(text));
      } catch {
        /* not one string */
      }
      if (escaped !== this.ui.get().escaped) this.ui.set({ escaped });
      if (!measure || text === null) return this.ui.set({ sizes: null });
      const r = await reformatOff({ text, indent: '', measure: true }).catch(() => null);
      if (!this.dead && this.ui.get().docVer === ver) this.ui.set({ sizes: r?.sizes ? { ...r.sizes, stale: false } : null });
    }, 500);
  }

  /** The document's text now, what's typed included, read whole (null: over CONVERT_MAX, closed, or unreadable). */
  private async wholeText(): Promise<string | null> {
    if (this.dead) return null;
    await this.fe?.flush().catch(() => undefined);
    const size = this.src.state().docSize ?? this.src.size;
    if (this.dead || size > CONVERT_MAX) return null;
    return this.src.textAt(0, size, size + 8).then((r) => (this.dead ? null : r.text), () => null);
  }

  /** Leaves huge mode (`back`: the user closed it, back to the editor). */
  close(back = false) {
    if (this.dead) return;
    // (A small document as typed this moment, kept: the next one's Undo brings it back, even typed just now.)
    const whole = this.fe?.whole();
    if (whole != null && whole.length <= KEEP_MAX) this.host.keepDoc(whole, this.ui.get().name);
    setHugeKeep(null);
    this.report(this.src.state().done ? 'done' : 'replaced');
    this.dead = true;
    this.find.stop();
    this.stopState();
    this.saving?.stop();
    this.answerSave('cancel');
    this.dropAsideUndo();
    this.reofferWait = null;
    clearTimeout(this.otherTimer);
    window.removeEventListener('beforeunload', this.onUnload);
    clearTimeout(this.growTimer);
    clearTimeout(this.typedTimer);
    clearTimeout(this.keepTimer);
    // What's typed in the Format view goes first, the newest key too; then closing keeps the edits not kept yet, and
    // ends the core's worker. Replaced by another document with unsaved edits: they are said kept once they are, and
    // offered when the file is opened again.
    const typed = this.fe ? Promise.race([this.fe.flush(), new Promise((r) => setTimeout(r, TYPED_WAIT))]) : null;
    const { src, host, meta } = this;
    void (async () => {
      if (typed) await typed.catch(() => undefined);
      const e = src.state().edit;
      // (Whether they are, as the core says: not when too big, or a write failed.)
      const kept = await src.destroy();
      if (back || !e?.edited || meta.blank || !meta.name) return;
      if (kept) host.toast(rt.n(e.steps, 'Your {n} unsaved change to {name} is kept: reopen it to restore it', 'Your {n} unsaved changes to {name} are kept: reopen it to restore them', { name: meta.name }), 'info', undefined, 8000);
      else host.toast(rt.n(e.steps, 'Your {n} unsaved change to {name} couldn’t be kept', 'Your {n} unsaved changes to {name} couldn’t be kept', { name: meta.name }), 'err', undefined, 10_000);
    })();
    // (The Schema view's column and panel: the normal path's again, on its document.)
    if (this.ui.get().view === 'schema') this.host.hugeSchema(false);
    this.host.hugeDoc = null;
    this.tree?.destroy();
    this.lines?.destroy();
    this.input?.destroy();
    this.table?.destroy();
    this.graph?.destroy();
    this.graph = null;
    this.work?.destroy();
    this.work = null;
    for (const f of this.closers.splice(0)) f();
    this.tree = this.lines = this.input = null;
    this.table = null;
    if (current === this) setCurrent(null);
    if (store.get().huge === this.viewer) store.set({ huge: null });
    if (back) this.host.focusEditor();
  }

  get closed() {
    return this.dead;
  }

  /** The name files made of it start from: the document's ('data.json' for one typed or pasted, as the editor's). */
  get fileName() {
    return this.meta.name || 'data.json';
  }

  /** Runs `f` when the session closes (a decompressed file's storage is let go then). */
  onClose(f: () => void) {
    if (this.dead) f();
    else this.closers.push(f);
  }

  private failed(e: unknown) {
    if (this.dead) return;
    reportError(e, 'huge');
    this.host.toast(`Couldn't read ${this.meta.name}`, 'err');
  }

  // ── Index progress ─────────────────────────────────────────────────────

  private onState = (st: IndexState) => {
    if (this.dead) return;
    const was = this.ui.get().index;
    const wasEnded = was.done || was.cancelled;
    const now = performance.now();
    this.samples.push([now, st.bytes]);
    while (this.samples.length > 2 && now - this.samples[0][0] > 3000) this.samples.shift();
    const [t0, b0] = this.samples[0];
    const rate = now > t0 + 200 ? ((st.bytes - b0) / (now - t0)) * 1000 : 0;
    const ended = st.done || st.cancelled;
    const eta = !ended && rate > 0 && now - this.began > 400 ? (this.src.size - st.bytes) / rate : null;
    this.ui.set({ index: st, rate, eta, took: ended ? (this.ui.get().took ?? now - this.began) : null, ...(st.docSize !== undefined && { size: st.docSize }) });
    this.editState(st);
    // A second top-level value appeared: the root is the list of them now, and pretty lines shifted by its "[".
    if (st.multi !== this.multi) {
      this.multi = st.multi;
      if (this.root && this.root.at >= 0) {
        this.root = null;
        this.lines?.reload();
        this.input?.reload();
      }
    }
    if (!this.root) void this.readRoot();
    if (ended && !wasEnded) {
      this.report(st.error ? 'error' : st.cancelled ? 'cancelled' : 'done');
      // (An empty document isn't an error: there's nothing in it yet, as in a new editor.)
      if (st.error && st.bytes < 1 && (st.docSize ?? this.src.size) > 0) this.host.toast(`${this.meta.name} isn't valid JSON`, 'err');
    }
    // (The file's text being edited: the other views read the document again in a pause in typing; each key's
    // state would otherwise send them all to the worker, ahead of the next key.)
    if (this.ui.get().fe && !(ended && !wasEnded)) return;
    // The views take the counts that grew, at most once a second (and at once when it ends, or when the
    // Format view's first lines are there to read). Done before (an edit's state): nothing grew.
    if (ended) {
      if (!wasEnded) {
        this.grow(true);
        // (Read: its text editable on the left, and Convert's output can be made.)
        this.autoEdit();
        if (this.ui.get().view === 'convert') void this.runConvert();
        this.keepSoon();
      }
    } else if ((this.lines && !this.lines.count && this.src.lineCount(this.lines.mode) > 0) || (this.input && !this.input.count && this.src.lineCount('raw') > 0)) this.grow(false);
    // (Four times as often in the first seconds: the first rows and counts show at once.)
    else if (!this.growTimer) this.growTimer = setTimeout(() => this.grow(false), Math.max(0, (now - this.began < 3000 ? GROW_EVERY / 4 : GROW_EVERY) - (now - this.grewAt)));
  };

  private grow(all: boolean) {
    clearTimeout(this.growTimer);
    this.growTimer = 0;
    if (this.dead) return;
    this.grewAt = performance.now();
    this.lines?.grow();
    this.input?.grow();
    this.ui.set({ lines: this.lines?.count ?? this.src.lineCount(this.ui.get().mode) });
    void this.tree?.refreshCounts(all);
    if (all) void this.refreshGraph();
    if (this.root?.partial || all) {
      void this.src.root().then((r) => {
        if (this.dead) return;
        this.root = r;
        // (A tree shown meanwhile has the root as it was: it takes this one.)
        this.tree?.updateRoot(r);
        const t = this.tableAt.node;
        if (t && t.at === r.at && t.depth === r.depth) {
          this.tableAt.node = r;
          this.table?.grow(r);
        }
      }, () => undefined);
    }
  }

  /** The huge_opened event, once: when indexing ends, or when the file is closed first. */
  private report(outcome: 'done' | 'error' | 'cancelled' | 'replaced') {
    if (this.reported || this.meta.blank || this.meta.quiet) return;
    this.reported = true;
    const st = this.src.state();
    track('huge_opened', {
      source: this.meta.source,
      file_kind: fileKind(this.meta.name),
      size: hugeSize(this.src.size),
      outcome,
      jsonl: st.jsonl,
      index_ms: Math.round(performance.now() - this.began),
      forced: this.meta.forced,
    });
  }

  /** Can indexing stop while the file stays open? (Else Cancel closes the file.) */
  get canStop() {
    return !!this.src.cancel;
  }

  /** Cancel: stops indexing (browsing what was read goes on), or closes the file if its source can't stop. */
  cancel() {
    if (this.src.cancel) this.src.cancel();
    else this.close(true);
  }

  // ── Views ──────────────────────────────────────────────────────────────

  /** The document's size now (bytes: edits included). */
  get size() {
    return this.src.state().docSize ?? this.src.size;
  }

  /** The indent unit the tool writes with (Settings). */
  get indent() {
    return this.host.indent;
  }

  /** The Shape panel's and the Convert view's work over the file (lib/huge/tasks.ts). */
  get tasks(): HugeTasks {
    return (this.work ??= new HugeTasks(this));
  }

  mountTree(el: HTMLElement) {
    this.tree?.destroy();
    const tree = (this.tree = new HugeTreeView(el, this.src, {
      select: (node, path, _how, at) => this.select(node, path, 'tree', at),
      copy: (node, path, what) => (what === 'path' ? this.copyPath(path) : void this.copyValue(node, path)),
      gotoIndex: (o) => this.askIndex(o),
      escape: () => undefined,
      failed: (e) => this.failed(e),
    }));
    if (this.root) tree.setRoot(this.root);
    // (Back in the tree: the selection made elsewhere shows there.)
    if (this.sel) void this.src.locate(this.sel.node.at).then((chain) => !this.dead && this.tree === tree && tree.reveal(chain, null));
    return () => {
      if (this.tree === tree) this.tree = null;
      tree.destroy();
    };
  }

  /** The Format view's lines (the right pane: pretty). */
  mountLines(el: HTMLElement) {
    this.lines?.destroy();
    const mode = this.ui.get().mode;
    const lines = (this.lines = new HugeLinesView(el, this.src, mode, this.host.indent, {
      pick: (at) => void this.pickAt(at, 'lines'),
      failed: (e) => this.failed(e),
    }));
    this.ui.set({ lines: lines.count });
    if (this.sel) void this.showLine(this.sel.node.at, false);
    else lines.render(true);
    return () => {
      if (this.lines === lines) this.lines = null;
      lines.destroy();
    };
  }

  /**
   * The document as written (the left pane, where the normal tool has its editor): a click selects the value there
   * (shown in the views), a double click edits the text there.
   */
  mountInput(el: HTMLElement) {
    this.input?.destroy();
    const input = (this.input = new HugeLinesView(el, this.src, 'raw', this.host.indent, {
      pick: (at) => void this.pickAt(at, 'input'),
      edit: (at) => this.editing && void this.formatEdit(at),
      failed: (e) => this.failed(e),
    }));
    if (this.sel) void this.showInput(this.sel.node.at);
    else input.render(true);
    // (A file read before this mounted: editable now.)
    requestAnimationFrame(() => this.autoEdit());
    return () => {
      if (this.input === input) this.input = null;
      input.destroy();
    };
  }

  mountTable(el: HTMLElement) {
    this.table?.destroy();
    const table = (this.table = new HugeTableView(el, this.src, {
      select: (node, rel) => this.select(node, [...this.tableAt.path, ...rel], 'table'),
      drill: (node, rel) => this.showTable(node, [...this.tableAt.path, ...rel]),
      shape: (rows, cols) => this.ui.set({ table: { ...this.ui.get().table, rows, cols, ok: true } }),
      failed: (e) => this.failed(e),
    }));
    if (this.tableAt.node) table.setNode(this.tableAt.node);
    return () => {
      if (this.table === table) this.table = null;
      table.destroy();
    };
  }

  mountGraph(el: HTMLElement) {
    this.graph?.destroy();
    const graph = (this.graph = new HugeGraph(el, {
      src: this.src,
      select: (node, path) => this.select(node, path, 'graph'),
      copy: (node, path, what) => (what === 'path' ? this.copyPath(path) : void this.copyValue(node, path)),
      escape: () => document.querySelector<HTMLElement>('.hg [role="tab"][aria-selected="true"]')?.focus(),
      changed: (path, shown, full) => this.ui.set({ graph: { path: formatPath(path), up: path.length > 0, shown, full } }),
      failed: (e) => this.failed(e),
    }));
    graph.onUp = () => void this.graphUp();
    graph.onFrom = () => void this.graphFrom();
    if (this.ui.get().view === 'graph') {
      graph.activate();
      void this.graphFor();
    }
    return () => {
      if (this.graph === graph) this.graph = null;
      graph.destroy();
    };
  }

  /**
   * The graph for the selection: the part it shows already has it (selected there), or the part from the selected
   * container (the container holding a selected value; the file's root with nothing selected).
   */
  private async graphFor() {
    const g = this.graph;
    if (!g || !this.root) return;
    const sel = this.sel;
    if (g.rootPath && (!sel || g.has(sel.path))) return g.select(sel?.path ?? null);
    if (!sel || !sel.path.length) {
      // (The root as read now: the one kept may be from while the file was being read, partial: its count then.
      // The Graph opened right as indexing ended showed an empty root (WebKit, CI run 42038805184).)
      const root = this.root.partial ? await this.src.root().catch(() => this.root!) : this.root;
      if (this.dead || this.graph !== g) return;
      this.root = root;
      return g.show(root, []);
    }
    if (sel.node.t >= ARR) return g.show(sel.node, sel.path, sel.path);
    const up = sel.path.slice(0, -1);
    const chain = await this.src.resolve(up);
    if (this.dead || this.graph !== g || !chain) return;
    await g.show(chain[chain.length - 1], up, sel.path);
  }

  /** The graph's root one level up (the old root stays selected). */
  async graphUp() {
    const g = this.graph;
    const path = g?.rootPath;
    if (!g || !path?.length) return;
    const up = path.slice(0, -1);
    const chain = up.length ? await this.src.resolve(up) : [this.root!];
    if (this.dead || this.graph !== g || !chain?.length) return;
    await g.show(chain[chain.length - 1], up, path);
  }

  /** The graph from the selected value (its container for a value). */
  async graphFrom() {
    const g = this.graph;
    const sel = this.sel;
    if (!g || !sel) return;
    if (sel.node.t >= ARR) return g.show(sel.node, sel.path, sel.path);
    const up = sel.path.slice(0, -1);
    const chain = up.length ? await this.src.resolve(up) : [this.root!];
    if (this.dead || this.graph !== g || !chain?.length) return;
    await g.show(chain[chain.length - 1], up, sel.path);
  }

  /** Indexing ended: the graph's counts are read again (its root and selection kept). */
  private async refreshGraph(moved?: Seg[]) {
    const g = this.graph;
    let path = moved ?? g?.rootPath;
    if (!g || !path) return;
    let chain = path.length ? await this.src.resolve(path) : [await this.src.root()];
    // (Gone after an edit: from the root.)
    if (!chain?.length && moved) {
      path = [];
      chain = [await this.src.root()];
    }
    if (this.dead || this.graph !== g || !chain?.length) return;
    await g.refresh(chain[chain.length - 1], this.sel?.path ?? null, moved ? path : undefined);
  }

  graphFit() {
    this.graph?.fit();
  }

  graphZoom(f: number) {
    this.graph?.zoomBy(f);
  }

  graphCollapse() {
    this.graph?.collapseAll();
  }

  /** Saves the graph shown as an image (PNG at twice the size, or SVG). */
  async graphExport(format: 'png' | 'svg') {
    const g = this.graph;
    if (!g) return;
    try {
      const blob = await g.exportImage({ format, area: 'all', background: 'theme', scale: 2 });
      if (this.dead) return;
      track('feature_used', { feature: format === 'png' ? 'graph_export_png' : 'graph_export_svg' });
      this.host.saveBlob(blob, `${this.fileName.replace(/\.[^.]+$/, '')}-graph.${format}`);
    } catch (e) {
      // (Why, as the normal tool says it: a canvas too big for this browser, and the like.)
      if (this.dead) return;
      reportError(e, 'export');
      this.host.toast(rt("Couldn't download graph: {error}", { error: rt.msg(e instanceof Error ? e.message : 'Graph export failed') }), 'err');
    }
  }

  /** The page's theme changed: the graph draws in the new colours. */
  themeChanged() {
    this.graph?.theme();
  }

  setView(view: HugeView) {
    const was = this.ui.get().view;
    if (view === was) return;
    if (view === 'graph') {
      this.graph?.activate();
      void this.graphFor();
    } else if (was === 'graph') this.graph?.deactivate();
    // The table shows the selected container (or the one holding the selected value).
    if (view === 'table' && this.sel) void this.tableForSel();
    this.ui.set({ view, ask: null });
    track('view_opened', { view, via: 'other' });
    if (view === 'convert') void this.runConvert();
    // The Schema view: the normal path's column and panel, on this document's text (up to CONVERT_MAX).
    if (view === 'schema') void this.feedSchema();
    if (view === 'schema' || was === 'schema') this.host.hugeSchema(view === 'schema', view === 'shape' || view === 'schema' ? 'format' : view);
    // Find follows the view without searching again (its matches are places in the file, whatever the view):
    // the current one is shown in this view. Shape and Convert read the whole file themselves: a search still
    // running stops there rather than read alongside them.
    const q = this.ui.get().find.q;
    if (q && (view === 'format' || view === 'tree' || view === 'table')) {
      const at = this.find.index >= 0 ? this.find.hits[this.find.index] : -1;
      if (at >= 0) requestAnimationFrame(() => !this.dead && void this.jumpTo(at));
    } else if (q && (view === 'shape' || view === 'convert')) this.find.stop();
  }

  /** The table's container: `node` at `path`. */
  showTable(node: HugeNode, path: Seg[]) {
    if (node.t < ARR) return;
    this.tableAt = { node, path };
    this.table?.setNode(node);
    this.ui.set({ table: { path: formatPath(path), rows: node.count, cols: 0, ok: true } });
    if (this.ui.get().view !== 'table') this.setView('table');
  }

  /** Shows the table of the container at `path` (the breadcrumbs). */
  async tableGoto(path: Seg[]) {
    const chain = await this.src.resolve(path);
    if (this.dead || !chain) return;
    this.showTable(chain[chain.length - 1], path);
  }

  get tablePath() {
    return this.tableAt.path;
  }

  private async tableForSel() {
    const sel = this.sel;
    if (!sel) return;
    if (sel.node.t >= ARR) return this.showTable(sel.node, sel.path);
    if (!sel.path.length) return;
    const parent = await this.src.resolve(sel.path.slice(0, -1));
    if (this.dead || !parent) return;
    this.showTable(parent[parent.length - 1], sel.path.slice(0, -1));
  }

  // ── Selection ──────────────────────────────────────────────────────────

  private select(node: HugeNode, path: Seg[], from: 'tree' | 'table' | 'lines' | 'input' | 'graph', at?: number[], quiet = false) {
    const sel: { node: HugeNode; path: Seg[]; at?: number[] } = { node, path, ...(at && at.length === path.length && { at }) };
    this.sel = sel;
    // (No index path given (the table, the graph): found from the value's first byte, which says which member.)
    if (!sel.at && path.length) void this.indexPath(node, path).then((x) => x && this.sel === sel && (sel.at = x));
    this.ui.set({ sel: { path: formatPath(path), t: node.t, bytes: node.end < 0 ? -1 : node.end - node.at, count: node.count, partial: !!node.partial, named: typeof path[path.length - 1] === 'string', root: !path.length } });
    if (from !== 'lines' && this.lines) void this.showLine(node.at, false);
    // (Not after an edit: typing goes on where the caret is.)
    if (from !== 'input' && !quiet) void this.showInput(node.at);
    // The tree follows a choice in the graph (and the graph one elsewhere, when it shows that value).
    if (from === 'graph') void this.src.resolve(path).then((chain) => chain && !this.dead && this.tree?.reveal(chain, null));
    else this.graph?.select(path);
  }

  /** `node`'s index path (each segment's index in its container), from the chain down to its first byte. */
  private async indexPath(node: HugeNode, path: Seg[]): Promise<number[] | undefined> {
    const chain = await this.src.locate(node.at).catch(() => null);
    const last = chain?.[chain.length - 1];
    if (!chain || !last || chain.length !== path.length + 1 || last.at !== node.at) return undefined;
    return chain.slice(1).map((n) => n.i);
  }

  /** The value an edit is for, with its index path (found now if it isn't known yet: which member, where names repeat). */
  private async targetAt(): Promise<{ node: HugeNode; path: Seg[]; at?: number[] } | null> {
    const t = this.target();
    if (!t || t.at || !t.path.length) return t;
    const at = await this.indexPath(t.node, t.path);
    return at ? { ...t, at } : t;
  }

  /** A click in the Format view or the document as written: selects the value there. */
  private async pickAt(at: number, from: 'lines' | 'input') {
    const chain = await this.src.locate(at);
    if (this.dead || !chain.length) return;
    const node = chain[chain.length - 1];
    this.select(
      node,
      chain.slice(1).map((n) => n.key as Seg),
      from,
      chain.slice(1).map((n) => n.i),
    );
    this.tree?.reveal(chain, null);
  }

  /** The line showing offset `at` in the Format view. */
  private async showLine(at: number, hit: boolean) {
    const lines = this.lines;
    if (!lines) return;
    const k = await this.src.lineOf(lines.mode, Math.max(0, at));
    if (this.dead || this.lines !== lines) return;
    lines.goto(k, hit && lines.mode === 'raw' ? at : -1, true);
  }

  /** The line of offset `at` in the document as written, shown (its text edited: the caret goes there, the keys stay). */
  private async showInput(at: number) {
    if (this.fe) return this.fe.goto(at, false).catch((e: unknown) => this.formatFailed(e));
    const input = this.input;
    if (!input) return;
    const k = await this.src.lineOf('raw', Math.max(0, at));
    if (this.dead || this.input !== input) return;
    input.goto(k, -1, true);
  }

  // ── Find ───────────────────────────────────────────────────────────────

  openFind() {
    const f = this.ui.get().find;
    this.ui.set({ find: { ...f, open: true, seq: f.seq + 1 }, ask: null });
  }

  closeFind() {
    this.find.stop();
    this.tree?.setFind('', -1);
    this.lines?.setFind('');
    this.ui.set({ find: { q: '', total: 0, index: -1, read: 0, done: true, more: false, waiting: false, open: false, seq: this.ui.get().find.seq + 1 } });
  }

  /** Searches the file for `q` (a $.path in the tree goes there). */
  runFind(q: string) {
    const view = this.ui.get().view;
    if ((view === 'tree' || view === 'table' || view === 'graph') && (q[0] === '$' || (q[0] === '/' && q.length > 1))) {
      const segs = parsePath(q);
      if (segs) {
        this.find.stop();
        void this.gotoPath(segs, q);
        return;
      }
    }
    this.tree?.setFind(q, -1);
    this.lines?.setFind(q);
    this.find.start(q, this.position());
  }

  findStep(dir: 1 | -1) {
    this.find.step(dir);
  }

  /** Where the open view is: Find goes to the first match from here. */
  private position() {
    const view = this.ui.get().view;
    if (view === 'format' && this.lines) {
      const top = this.lines.lines.get(this.lines.topLine);
      return top ? top.at : 0;
    }
    return this.sel ? this.sel.node.at : 0;
  }

  /** Goes to a match: its value in the tree or the table, its line in the Format view. */
  private async jumpTo(at: number) {
    const view = this.ui.get().view;
    const q = this.ui.get().find.q;
    if (view === 'format') {
      void this.showInput(at);
      return this.showLine(at, true);
    }
    const chain = await this.src.locate(at);
    if (this.dead || !chain.length) return;
    const node = chain[chain.length - 1];
    if (view === 'table') {
      const tn = this.tableAt.node;
      const d = tn ? chain.findIndex((n) => n.at === tn.at && n.depth === tn.depth) : -1;
      if (d >= 0 && chain[d + 1]) this.table?.gotoRow(chain[d + 1].i, true);
      this.select(node, chain.slice(1).map((n) => n.key as Seg), 'table', chain.slice(1).map((n) => n.i));
      return;
    }
    this.tree?.setFind(q, node.at);
    this.tree?.reveal(chain, null);
    this.select(node, chain.slice(1).map((n) => n.key as Seg), 'tree', chain.slice(1).map((n) => n.i));
    // (In the Graph: the match selected there, or the part around it shown.)
    if (view === 'graph') void this.graphFor();
  }

  /** Goes to the value at byte `at` (the Shape panel's places): the tree, opened to it, and selected. */
  async revealAt(at: number) {
    const chain = await this.src.locate(at);
    if (this.dead || !chain.length) return;
    if (this.ui.get().view !== 'tree') this.setView('tree');
    const node = chain[chain.length - 1];
    // (The tree mounts in the next frame when it wasn't shown yet.)
    await new Promise((r) => requestAnimationFrame(r));
    if (this.dead) return;
    this.tree?.setFind('', node.at);
    this.tree?.reveal(chain, null);
    this.select(node, chain.slice(1).map((n) => n.key as Seg), 'tree', chain.slice(1).map((n) => n.i));
  }

  /** Goes to the value at `segs` (from Find's $.path or the "Go to" bar). */
  async gotoPath(segs: Seg[], q?: string) {
    const chain = await this.src.resolve(segs);
    if (this.dead) return;
    if (!chain) {
      if (q !== undefined) this.ui.set({ find: { ...this.ui.get().find, q, total: 0, index: -1, done: true } });
      else this.host.toast('No value at that path', 'info');
      return;
    }
    const node = chain[chain.length - 1];
    if (q !== undefined) this.ui.set({ find: { ...this.ui.get().find, q, total: 1, index: 0, done: true, read: 1 } });
    const view = this.ui.get().view;
    if (view === 'table') {
      if (node.t >= ARR) this.showTable(node, segs);
      else if (chain.length > 1) {
        this.showTable(chain[chain.length - 2], segs.slice(0, -1));
        this.table?.gotoRow(node.i, true);
      }
    } else if (view !== 'tree' && view !== 'graph') this.setView('tree');
    this.tree?.setFind('', node.at);
    this.tree?.reveal(chain, null);
    this.select(node, segs, 'tree', chain.slice(1).map((n) => n.i));
    // (The Graph stays: the value selected there, or the part around it shown.)
    if (view === 'graph') void this.graphFor();
  }

  // ── Go to ──────────────────────────────────────────────────────────────

  /** Opens the "Go to" bar for the open view (line, index in the selected container, or row). */
  openAsk() {
    const s = this.ui.get();
    let ask: Ask = { kind: 'path' };
    // (From the file as written, or its editor: its lines, as the normal editor's Go to line.)
    if (document.activeElement?.closest('.hg-in')) ask = { kind: 'line', max: this.src.lineCount('raw'), input: true };
    else if (s.view === 'format') ask = { kind: 'line', max: this.lines?.count ?? s.lines };
    else if (s.view === 'table' && this.tableAt.node) ask = { kind: 'row', max: this.tableAt.node.count };
    this.askOpen = null;
    this.ui.set({ ask, find: { ...s.find, open: false } });
  }

  /** Line `k` of the file as written: the caret there in its editor (or the line shown, current). */
  private async gotoInputLine(k: number) {
    const [line] = await this.src.lines('raw', k, 1, 1, '');
    if (this.dead || !line) return;
    if (this.fe) return this.fe.goto(line.at).catch((e: unknown) => this.formatFailed(e));
    this.input?.goto(k, -1, true);
    this.input?.el.focus({ preventScroll: true });
  }

  private askIndex(o: Open) {
    this.askOpen = o;
    this.ui.set({ ask: { kind: 'index', max: o.node.count, partial: !!o.node.partial } });
  }

  closeAsk() {
    this.ui.set({ ask: null });
  }

  /** The "Go to" bar's answer. False: not understood (the bar stays). */
  answer(text: string): boolean {
    const ask = this.ui.get().ask;
    if (!ask) return false;
    const t = text.trim().replace(/[\s,_]/g, '');
    if (ask.kind === 'path') {
      const segs = text.trim() ? parsePath(text.trim()[0] === '$' || text.trim()[0] === '/' ? text.trim() : '$.' + text.trim()) : null;
      if (!segs) return false;
      void this.gotoPath(segs);
      this.closeAsk();
      return true;
    }
    if (!/^\d+$/.test(t)) return false;
    const n = Number(t);
    if (ask.kind === 'line') {
      if (n < 1 || n > ask.max) return false;
      if (ask.input) void this.gotoInputLine(n - 1);
      else this.lines?.goto(n - 1, -1, true);
    } else if (ask.kind === 'row') {
      if (n >= ask.max) return false;
      this.table?.gotoRow(n);
    } else {
      const o = this.askOpen;
      if (!o || n >= ask.max) return false;
      this.tree?.gotoIndex(o, n);
      this.tree?.focus();
    }
    this.closeAsk();
    return true;
  }

  /** The problem the status bar shows: the normal path's (once the file is read), else where reading stopped. */
  problem() {
    const st = this.src.state();
    // (Empty: nothing to say yet, as the normal path's "Ready".)
    if ((st.docSize ?? this.src.size) === 0) return null;
    const b = st.status;
    if (b && b.kind !== 'valid') return { kind: b.kind, msg: b.msg ?? '', at: b.at, line: b.line, col: b.col };
    if (b?.warnings && b.msg) return { kind: 'warning' as const, msg: b.msg, at: b.at, line: b.line, col: b.col };
    return st.error ? { kind: 'error' as const, ...st.error } : null;
  }

  /** Go to error (or the issue, or the first warning): its line in the document as written, marked. */
  async gotoError() {
    const err = this.problem();
    if (!err) return;
    if (this.fe) return this.fe.goto(err.at).catch((e: unknown) => this.formatFailed(e));
    // (Its text editable: the editor opens there.)
    const e = this.ui.get().edit;
    if (this.editing && e && !e.saving && !e.busy && this.src.state().done) return this.formatEdit(err.at);
    const input = this.input;
    if (!input) return;
    input.setError(err.line - 1, err.col - 1);
    input.goto(err.line - 1, err.at, true);
    input.el.focus({ preventScroll: true });
  }

  // ── Copy and save ──────────────────────────────────────────────────────

  get selected() {
    return this.sel;
  }

  copyPath(path: Seg[] | undefined = this.sel?.path) {
    if (!path) return this.host.toast('Select a value first', 'info');
    track('feature_used', { feature: 'copy_path' });
    void this.copy(formatPath(path), 'Copied path');
  }

  /** Copies a value (as the normal tool does: a string as itself, the rest as indented JSON) if it isn't too big. */
  async copyValue(node: HugeNode | undefined = this.sel?.node, path: Seg[] | undefined = this.sel?.path) {
    if (!node) return this.host.toast('Select a value first', 'info');
    track('feature_used', { feature: 'copy_value' });
    if (node.end < 0) return this.host.toast('That value is still being indexed. Try again once it is.', 'info');
    const bytes = node.end - node.at;
    const save = { label: 'Save as file', run: () => this.saveValue(node, path) };
    if (bytes > COPY_MAX) return this.host.toast(`That value is too large to copy (${rt.bytes(bytes)})`, 'info', save);
    try {
      const raw = await this.src.raw(node, COPY_MAX);
      if (this.dead) return;
      if (raw === null) return this.host.toast(`That value is too large to copy (${rt.bytes(bytes)})`, 'info', save);
      let text = raw;
      if (node.t === STR) text = JSON.parse(raw) as string;
      else if (node.t >= ARR) {
        const res = parse(raw);
        if (res.root && !res.error) text = stringify(res.root, this.host.indent);
      }
      await this.copy(text, node.t >= ARR ? 'Copied value as JSON' : 'Copied value');
    } catch (e) {
      this.failed(e);
    }
  }

  /** Saves a value (any size: its bytes as written) as a file. */
  async saveValue(node: HugeNode | undefined = this.sel?.node, path: Seg[] | undefined = this.sel?.path) {
    if (!node) return this.host.toast('Select a value to save it as a file', 'info');
    if (node.end < 0) return this.host.toast('That value is still being indexed. Try again once it is.', 'info');
    track('feature_used', { feature: 'download_output' });
    const base = this.fileName.replace(/\.[^.]+$/, '');
    const last = path?.length ? String(path[path.length - 1]).replace(/[^\w.-]+/g, '_').slice(0, 40) : '';
    try {
      // (The document's bytes: its edits too. A Blob of the file's slices and the edits', nothing copied.)
      const blob = await this.src.slice(node);
      if (!this.dead) this.host.saveBlob(blob, `${base}${last ? '-' + last : ''}.${node.t === STR ? 'txt' : 'json'}`);
    } catch (e) {
      this.failed(e);
    }
  }

  private async copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.host.toast(msg, 'ok');
    } catch {
      this.host.toast("Couldn't copy: your browser refused the clipboard", 'err');
    }
  }

  // ── Editing ────────────────────────────────────────────────────────────

  /** Leaving the page with unsaved edits: the browser asks (they are kept for next time too: a session). */
  private onUnload = (e: BeforeUnloadEvent) => {
    if (!this.ui.get().edit?.edited) return;
    e.preventDefault();
    e.returnValue = '';
  };

  private setEdit(patch: Partial<EditUI>) {
    const e = this.ui.get().edit;
    if (e) this.ui.set({ edit: { ...e, ...patch } });
  }

  /** The edit state, from the source's: after each edit, undo or save, and as the document is read again. */
  private editState(st: IndexState = this.src.state()) {
    const ui = this.ui.get().edit;
    const e = st.edit;
    const ed = this.editing;
    if (!ui || !e || !ed) return;
    let restore = ui.restore;
    const touched = e.edited || e.canUndo || e.canRedo;
    // A kept session of this file: offered once, before anything is edited (and only if the core can put it back).
    if (e.session && this.offer === 'none' && !touched && st.done && e.session.restorable !== false) {
      this.offer = 'shown';
      restore = { steps: e.session.steps, time: e.session.time };
    }
    // Not after an edit, even undone: its edits were made on the file as opened, and would be spliced into these.
    // Editing on is the answer then: the kept edits go, these are kept instead (the core keeps nothing over a
    // session on offer).
    // The core sets the session aside (and keeps these edits instead); it does so itself when the session turned up
    // only after the first edit (REVIEW-3 C8). Not over what another tab kept: that stays as it is.
    if (touched && e.session && this.offer !== 'done' && e.keeping !== 'other-tab-kept') {
      this.offer = 'done';
      void this.src.edits?.dropSession(true).catch((err: unknown) => this.failed(err));
    }
    // Set aside: said once, with an Undo that brings the offer back (REVIEW-3 C5), while nothing more is edited.
    const aside = e.setAside ?? null;
    const key = aside ? `${aside.time}:${aside.steps}` : '';
    if (aside && key !== this.asideKey) {
      this.offer = 'done';
      this.asideUndo(aside.steps, e.steps);
    } else if (!aside || (this.asideAction && e.steps !== this.asideSteps)) this.dropAsideUndo();
    this.asideKey = key;
    if (!e.session || touched) restore = null;
    // An Undo that waited: run once the save or the read ends, if it's still the same set-aside session and nothing
    // else was changed; else said plainly (a save in place lets go of it and of the history).
    const w = this.reofferWait;
    if (w && st.done && !this.ui.get().edit?.saving) {
      this.reofferWait = null;
      if (aside && key === w.key && e.steps === w.steps) void this.reoffer();
      else this.host.toast(rt('Those kept changes can’t come back: the edits since can’t all be undone'), 'info');
    }
    this.setEdit({ ready: st.done && !ui.saving, edited: e.edited, steps: e.edited ? e.steps : 0, canUndo: e.canUndo, canRedo: e.canRedo, busy: ed.busy || (e.edited && !st.done), restore, inPlace: !!this.handle, keeping: this.keepingShown(e.keeping ?? 'no', ui.keeping) });
  }

  /** Since when the core has said another tab holds the file (0: it doesn't now), and the timer that confirms it. */
  private otherSince = 0;
  private otherTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `keeping` as the file bar says it: 'other-tab' once it has lasted OTHER_TAB_MS. The file's lock is also busy
   * for a moment when this tab's previous document of the file is still being closed (its edits kept), or another
   * tab's sweep deletes an old session: no note for that (REVIEW-4 m4).
   */
  private keepingShown(k: EditUI['keeping'], shown: EditUI['keeping']): EditUI['keeping'] {
    if (k !== 'other-tab') {
      this.otherSince = 0;
      clearTimeout(this.otherTimer);
      return k;
    }
    const now = performance.now();
    if (!this.otherSince) {
      this.otherSince = now;
      this.otherTimer = setTimeout(() => !this.dead && this.editState(), OTHER_TAB_MS);
    }
    return shown === 'other-tab' || now - this.otherSince >= OTHER_TAB_MS ? 'other-tab' : 'no';
  }

  /** An Undo clicked while a save ran or the document was read again: the set-aside session it's for, and the steps. */
  private reofferWait: { key: string; steps: number } | null = null;

  /** The set-aside session's toast, its Undo, and the steps it was shown at. */
  private asideKey = '';
  private asideAction: { label: string; run: () => void } | null = null;
  private asideSteps = 0;
  private asideTimer: ReturnType<typeof setTimeout> | undefined;

  /** "Discarded the 12 kept changes · Undo" (for ASIDE_MS, while no other edit is made). */
  private asideUndo(n: number, steps: number) {
    this.dropAsideUndo();
    const action = { label: 'Undo', run: () => void this.reoffer() };
    this.asideAction = action;
    this.asideSteps = steps;
    this.host.toast(rt.n(n, 'Discarded the {n} kept change', 'Discarded the {n} kept changes'), 'info', action);
    this.asideTimer = setTimeout(() => this.dropAsideUndo(), ASIDE_MS);
  }

  private dropAsideUndo() {
    clearTimeout(this.asideTimer);
    if (this.asideAction && store.get().toast?.action === this.asideAction) store.set({ toast: null });
    this.asideAction = null;
  }

  /** The toast's Undo: the kept session back on offer (the edits since undone and forgotten), the banner again. */
  private async reoffer() {
    // (From the Format view's text editing: what's typed goes in first, and is undone with the rest. Asked before
    // the toast goes, so an Undo that can't run now isn't lost: REVIEW-4 M1.)
    await this.fe?.flush();
    if (this.dead) return;
    // A save running, or the document read again after an edit: the Undo waits for it, and runs then if it still can
    // (editState). The toast is gone by now (the host clears it before its action), so it's said.
    const saving = !!this.ui.get().edit?.saving;
    if (saving || !this.src.state().done) {
      this.reofferWait = { key: this.asideKey, steps: this.asideSteps };
      this.dropAsideUndo();
      this.host.toast(saving ? 'Undo runs once the save ends' : 'Undo runs once the file is read', 'info');
      return;
    }
    if (!this.canEdit()) return;
    this.dropAsideUndo();
    this.setEdit({ busy: true });
    const ok = await this.editing!.run({ op: 'reoffer' }, 'banner');
    if (this.dead) return;
    // (Offered again, as at an open.)
    if (ok) this.offer = 'none';
    this.editState();
  }

  /** Edits can be asked now; else says why. */
  private canEdit(): boolean {
    const e = this.ui.get().edit;
    if (!e || !this.editing || this.dead) return false;
    if (e.saving) {
      this.host.toast('Wait for the save to finish', 'info');
      return false;
    }
    if (!this.src.state().done) {
      this.host.toast('The file is still being read: it can be edited once it is', 'info');
      return false;
    }
    return true;
  }

  /** Runs edit `op` (one undo step): the views read the document again after it. */
  async edit(op: EditOp, from: EditFrom): Promise<boolean> {
    if (!this.canEdit()) return false;
    // (What's typed in the text editor goes first: the edit is made on the document with it, and the editor's window
    // is read again after it: afterEdit.)
    if (this.fe) {
      await this.fe.flush();
      if (this.dead || !this.canEdit()) return false;
    }
    this.setEdit({ busy: true });
    const ok = await this.editing!.run(op, from);
    if (!this.dead) this.editState();
    // (The text editor closed, it may open now: a minified file formatted has lines it can hold.)
    if (ok && !this.dead && !this.ui.get().fe) {
      this.feOff = false;
      this.autoEdit();
    }
    return ok;
  }

  undo(from: EditFrom) {
    if (this.fe && from === 'format') return void this.formatUndo('undo', from);
    if (this.ui.get().edit?.canUndo) void this.edit({ op: 'undo' }, from);
    else if (!this.host.undoHugeLoad('undo') && this.editing) this.host.toast('Nothing to undo', 'info');
  }

  redo(from: EditFrom) {
    if (this.fe && from === 'format') return void this.formatUndo('redo', from);
    if (this.ui.get().edit?.canRedo) void this.edit({ op: 'redo' }, from);
    else if (!this.host.undoHugeLoad('redo') && this.editing) this.host.toast('Nothing to redo', 'info');
  }

  /**
   * After an edit: every view reads the document again (nodes from before it are stale), with what was open open
   * again (moved as `fx` says), and `select` selected (where the edit says; else where the selection was, or the
   * nearest value above it that's still there).
   */
  private async afterEdit(fx: Effect, select: Seg[] | null, selectAt: number[] | null = null, text = true) {
    if (this.dead) return;
    const tree = this.tree;
    const opens = tree ? tree.openPaths().slice(1).map((p) => adjustPath(p, fx)).filter((p): p is Seg[] => !!p) : [];
    const graphPath = this.graph?.rootPath ? (adjustPath(this.graph.rootPath, fx) ?? this.graph.rootPath.slice(0, -1)) : null;
    let tablePath = adjustPath(this.tableAt.path, fx) ?? this.tableAt.path.slice(0, -1);
    let root: HugeNode;
    try {
      root = await this.src.root();
    } catch {
      // (Broken before its first value: nothing to show till it's fixed; the error says where.)
      if (!this.dead) this.ui.set({ noRoot: true });
      return;
    }
    if (this.dead) return;
    this.root = root;
    if (this.ui.get().noRoot) this.ui.set({ noRoot: false });
    const at = async (p: Seg[]) => (p.length ? await this.src.resolve(p) : [root]);
    let path = select ?? (this.sel ? adjustPath(this.sel.path, fx) : null);
    // (By its index path where the edit says it: where names repeat, the member it made or changed: REVIEW-3 B3.)
    let chain = path ? (selectAt && selectAt.length === path.length && path.length ? await this.src.resolve(path, undefined, selectAt) : null) ?? (await at(path)) : null;
    while (path && !chain && path.length) {
      path = path.slice(0, -1);
      chain = await at(path);
    }
    if (this.dead) return;
    if (tree) {
      const chains: HugeNode[][] = [];
      for (const p of opens) {
        const c = await this.src.resolve(p);
        if (c) chains.push(c);
      }
      if (this.dead) return;
      tree.reload(root, chains, chain);
    }
    if (chain && path) this.select(chain[chain.length - 1], path, 'tree', chain.slice(1).map((n) => n.i), true);
    else {
      this.sel = null;
      this.ui.set({ sel: null });
    }
    // The table: the same container (or the one above it, gone), read again where it was scrolled.
    let tc = await at(tablePath);
    while (!tc && tablePath.length) {
      tablePath = tablePath.slice(0, -1);
      tc = await at(tablePath);
    }
    const tn = tc?.[tc.length - 1];
    if (this.dead) return;
    if (tn && tn.t >= ARR) {
      this.tableAt = { node: tn, path: tablePath };
      this.table?.reload(tn);
      this.ui.set({ table: { ...this.ui.get().table, path: formatPath(tablePath), rows: tn.count, ok: true } });
    }
    this.lines?.reload();
    this.input?.reload();
    this.ui.set({ lines: this.lines?.count ?? this.src.lineCount(this.ui.get().mode) });
    if (graphPath) void this.refreshGraph(graphPath);
    // Find's matches were places in the document before the edit: searched again.
    const f = this.ui.get().find;
    if (f.open && f.q) this.runFind(f.q);
    // (The text editor's window holds the bytes from before an edit made elsewhere: read again. Not for its own typing.)
    if (text) await this.fe?.reload();
    // Convert's output was of the document before: converted again (when it shows).
    this.ui.set({ docVer: this.ui.get().docVer + 1 });
    this.keepSoon(true);
    if (this.ui.get().view === 'schema') void this.feedSchema(true);
    if (this.outShown()) void this.runConvert();
  }

  /** The value an edit acts on: the selected one (or the root). */
  private target(): { node: HugeNode; path: Seg[]; at?: number[] } | null {
    return this.sel ?? (this.root ? { node: this.root, path: [] } : null);
  }

  /** Where the edit box opens: over the selected row's value (or name) in the tree, its cell in the table. */
  private anchor(part: 'value' | 'name'): { x: number; y: number; w: number } | null {
    const view = this.ui.get().view;
    let el: Element | null = null;
    let box: DOMRect | null = null;
    if (view === 'tree') {
      const row = document.querySelector('#hg-tree #htv-sel');
      if (!row) return null;
      const r = row.getBoundingClientRect();
      const k = part === 'name' ? row.querySelector('.tv-k') : row.querySelector('.tv-c, .tv-root');
      const x = k ? (part === 'name' ? k.getBoundingClientRect().left : k.getBoundingClientRect().right + 6) : r.left;
      return { x, y: r.top, w: Math.max(240, r.right - x - 8) };
    }
    if (view === 'table') {
      el = document.querySelector('#hg-table .tb-r.on .tb-td.on') ?? document.querySelector('#hg-table .tb-r.on');
      box = el?.getBoundingClientRect() ?? null;
      return box ? { x: box.left, y: box.top, w: Math.max(240, box.width) } : null;
    }
    return null;
  }

  /** Edits the selected value: in the edit box, or (a container, a long string) as text. */
  async editValue(from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    if (t.node.t >= ARR) return this.openText(from);
    let json: string | null = null;
    if (t.node.clipped) {
      // (A long string: its whole text, if the box can hold it; else the text dialog.)
      if (t.node.end - t.node.at > BOX_MAX) return this.openText(from);
      json = await this.src.edits!.nodeText(t.node, BOX_MAX).catch(() => null);
      if (json === null || this.dead) return this.openText(from);
    }
    this.editFrom = from;
    this.ui.set({ box: { mode: 'value', path: t.path, i: t.node.i, indexes: t.at, label: formatPath(t.path), index: 0, named: false, kind: kindOf(t.node.t), text: boxText(t.node, json), name: '', at: this.anchor('value') } });
  }

  /** Renames the selected object member. */
  async renameSel(from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    const key = t.path[t.path.length - 1];
    if (typeof key !== 'string') return void this.host.toast('Only the members of an object have names', 'info');
    this.editFrom = from;
    this.ui.set({ box: { mode: 'rename', path: t.path, i: t.node.i, indexes: t.at, label: formatPath(t.path), index: 0, named: true, kind: 'string', text: '', name: key, at: this.anchor('name') } });
  }

  /** Inserts a value after the selected one, or inside it (a container: at its end). */
  async insertSel(where: 'after' | 'inside', from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    const inside = where === 'inside' || !t.path.length;
    if (inside && t.node.t < ARR) return void this.host.toast('Only an array or an object can hold values', 'info');
    const path = inside ? t.path : t.path.slice(0, -1);
    const index = inside ? t.node.count : t.node.i + 1;
    // (Into an object: the container itself, or the selected value's, when its last step is a name.)
    const named = inside ? t.node.t === OBJ && !this.listRoot(t) : typeof t.path[t.path.length - 1] === 'string';
    this.editFrom = from;
    // (The container's index path: which one, where names repeat.)
    const indexes = inside ? t.at : t.at?.slice(0, -1);
    this.ui.set({ box: { mode: 'insert', path, indexes, label: formatPath(path), index, named, kind: 'string', text: '', name: '', at: this.anchor('value') } });
  }

  /** The root of several top-level values (an array of them, as shown). */
  private listRoot(t: { path: Seg[]; node: HugeNode }) {
    return !t.path.length && this.src.state().multi;
  }

  async removeSel(from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    if (!t.path.length) return void this.host.toast("The root value can't be deleted: edit it instead", 'info');
    void this.edit({ op: 'remove', path: t.path, i: t.node.i, at: t.at }, from);
  }

  async duplicateSel(from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    if (!t.path.length) return void this.host.toast("The root value can't be duplicated", 'info');
    void this.edit({ op: 'duplicate', path: t.path, i: t.node.i, at: t.at }, from);
  }

  /** The edit box's answer: the edit made, or why what was typed can't be (the box stays then). */
  async commitBox(kind: ValueKind, text: string, name: string): Promise<string | null> {
    const b = this.ui.get().box;
    if (!b) return null;
    let op: EditOp;
    if (b.mode === 'rename') {
      if (name === b.name) {
        this.closeBox();
        return null;
      }
      op = { op: 'rename', path: b.path, i: b.i, at: b.indexes, name };
    } else {
      const v = valueJson(kind, text);
      if ('error' in v) return v.error;
      op = b.mode === 'value' ? { op: 'set', path: b.path, i: b.i, at: b.indexes, json: v.json } : { op: 'insert', parent: b.path, parentAt: b.indexes, index: b.index, json: v.json, name: b.named ? name : null };
    }
    this.closeBox();
    await this.edit(op, this.editFrom);
    return null;
  }

  /** Closes the edit box (focus back to the view). */
  closeBox() {
    this.ui.set({ box: null });
    this.focusView();
  }

  /** The text editor's caret rests at byte `at`: the value there is selected in the views. */
  caretAt(at: number) {
    if (!this.dead) void this.pickAt(at, 'input').catch(() => undefined);
  }

  /**
   * Format input, Minify input, Sort keys or Repair, in place, as on the normal path: the document written again with
   * the tool's indent (Minify: none), fixable issues fixed (Repair: more), one undo step. One value, up to FORMAT_MAX.
   */
  async reformat(kind: Reformat, from: EditFrom = 'key') {
    if (!this.canEdit()) return;
    const st = this.src.state();
    if (st.jsonl || st.multi) return this.host.toast('Formatting in place works on one JSON value: Convert saves a formatted copy', 'info');
    const status = st.status?.kind ?? 'valid';
    if (kind === 'repair' && status === 'valid') return this.host.toast('Already valid JSON, nothing to repair', 'info');
    if (kind !== 'repair' && kind !== 'unescape' && status === 'error') return this.host.toast('Can\'t do that yet. Fix the error first.', 'info');
    const size = st.docSize ?? this.src.size;
    if (size > FORMAT_MAX) return this.host.toast(rt('Formatting in place works on files up to {max}: Convert saves a formatted copy', { max: rt.bytes(FORMAT_MAX) }), 'info');
    await this.fe?.flush();
    if (this.dead) return;
    this.setEdit({ busy: true });
    let r: { out: string | null; fixed: number } = { out: null, fixed: 0 };
    let same = false;
    // (Valid, the value's bytes: what's around it, a byte order mark or the spaces after it, stays. Else the whole
    // file: what's around a broken value may be what's broken.)
    let a = 0;
    let b = size;
    try {
      if (status === 'valid') {
        const root = await this.src.root();
        if (root.at >= 0 && root.end > root.at) [a, b] = [root.at, root.end];
      }
      const { text, bad } = await this.src.textAt(a, b, b - a + 8);
      // (Bytes that aren't UTF-8 would come back changed: not written again.)
      if (!bad?.length) {
        r = await reformatOff({ text, indent: kind === 'minify' ? '' : this.host.indent, sortKeys: kind === 'sort', repair: kind === 'repair', unescape: kind === 'unescape' });
        same = r.out === text;
      }
    } catch (e) {
      this.failed(e);
    }
    if (this.dead) return;
    this.setEdit({ busy: false });
    if (r.out === null) return this.host.toast(kind === 'unescape' ? 'This doesn\'t look like an escaped JSON string' : 'Can\'t do that yet. Fix the error first.', kind === 'unescape' ? 'err' : 'info');
    const done = rt(kind === 'minify' ? 'Minified input' : kind === 'sort' ? 'Sorted keys' : kind === 'unescape' ? 'Unescaped' : 'Formatted input') + (r.fixed ? `${rt(' · ')}${rt.n(r.fixed, 'fixed {n} issue', 'fixed {n} issues')}` : '');
    if (same) return this.host.toast(`${done}${rt(' · ')}${rt('no changes')}`, 'info');
    if (await this.edit({ op: kind, a, b, text: r.out }, from)) {
      const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
      this.host.toast(`${done}${rt(' · ')}${rt('{mod}Z to undo', { mod })}`, 'ok');
    }
  }

  // ── Convert to a language or a format ─────────────────────────────────

  /** Convert's target: one of the normal path's (kept as its setting is), or 'file' (streamed whole-file commands). */
  /** Convert's output, or the Format view's minified ones, shows (made again after an edit). */
  private outShown() {
    return this.ui.get().view === 'convert' || this.outTarget().startsWith(':');
  }

  /**
   * What the output view shows: Convert's target, or the Format view's style (':minify', ':string'; ':pretty' with
   * keys sorted, the setting: the document's own lines aren't sorted).
   */
  private outTarget() {
    const u = this.ui.get();
    return u.view === 'format' && (u.style !== 'pretty' || store.get().settings.sortKeys) ? `:${u.style}` : u.conv.target;
  }

  /** The Format view's output: pretty (the document's lines), minified, or as one JSON string (Pretty, Minify, String). */
  setOutputStyle(style: OutputStyle) {
    if (this.dead) return;
    if (this.ui.get().view !== 'format') this.setView('format');
    if (style === this.ui.get().style) return;
    this.ui.set({ style, conv: { ...this.ui.get().conv, error: null, note: null } });
    this.host.setOutputStyle(style);
    void this.runConvert();
  }

  setConvertTarget(target: string) {
    const c = this.ui.get().conv;
    if (target === c.target) return;
    this.ui.set({ conv: { ...c, target, error: null, note: null } });
    if (target !== 'file') this.host.setConvertTarget(target);
    void this.runConvert();
  }

  /** The Convert view's output (returns how to let it go). */
  mountConvert(el: HTMLElement) {
    const view = (this.code = new kit.CodeView(el));
    view.setWrap(this.ui.get().wrap);
    this.convKey = '';
    void this.runConvert();
    return () => {
      if (this.code === view) this.code = null;
      view.destroy();
    };
  }

  /**
   * Converts the document to Convert's target, as the normal path does (its converters, in a worker of their own,
   * from the document's text: up to CONVERT_MAX), and shows it. Again when the target, the document or the
   * settings changed; not while the file is being read (once it is).
   */
  private async runConvert() {
    const c = this.ui.get().conv;
    const code = this.code;
    const target = this.outTarget();
    if (this.dead || !code || target === 'file') return;
    const st = this.src.state();
    const size = st.docSize ?? this.src.size;
    const set = store.get().settings;
    const opts = { rootName: set.rootName, tsStyle: set.tsStyle, csharpLib: set.csharpLib, flat: set.flat };
    const styled = target.startsWith(':');
    const key = `${target}:${this.ui.get().docVer}:${JSON.stringify(opts)}:${set.sortKeys}:${st.done}`;
    if (key === this.convKey) return;
    this.convKey = key;
    const seq = ++this.convSeq;
    const show = (patch: Partial<HugeUI['conv']>, text = '') => {
      if (seq !== this.convSeq || this.dead) return;
      if (patch.error !== undefined || text) void import('../convert').then((mod) => {
        if (seq !== this.convSeq || this.dead || this.code !== code) return;
        if (styled) code.setText(text, this.host.jsonRow, true);
        else if (target === 'csv' || target === 'xlsx') code.setText(text, (line, _s, _e, state) => mod.csvLine(line, state), false, { start: mod.CSV_START, scan: mod.csvScan });
        else {
          const rows = mod.codeRows(targetInfo(target).lang);
          code.setText(text, rows.hl, false, rows.scanner);
        }
      });
      this.convOut = text;
      this.ui.set({ conv: { ...this.ui.get().conv, loading: false, error: null, note: null, too: false, ...patch } });
    };
    if (size > CONVERT_MAX) return show({ too: true });
    if (!st.done) return this.ui.set({ conv: { ...c, loading: true } });
    const invalid = styled ? "Can't format it yet. Fix the error first." : 'Paste or open valid JSON on the left to convert it.';
    if (st.status?.kind === 'error') return show({ error: invalid });
    this.ui.set({ conv: { ...c, loading: true } });
    try {
      const { text, bad } = await this.src.textAt(0, size, size + 8);
      if (seq !== this.convSeq) return;
      if (bad?.length) return show({ error: invalid });
      if (styled) {
        const f = await reformatOff({ text, indent: target === ':pretty' ? this.host.indent : '', sortKeys: set.sortKeys, escape: target === ':string', lines: st.jsonl || st.multi });
        return f.out === null ? show({ error: invalid }) : show({}, f.out);
      }
      const r = await convertOff({ text, target, opts, lines: st.jsonl || st.multi });
      show({ error: r.error, note: r.note || null }, r.out);
    } catch (e) {
      this.failed(e);
      show({ error: 'The result is too large' });
    }
  }

  // ── Schema ────────────────────────────────────────────────────────────

  /**
   * The Schema view's document: this one's text (read whole: up to CONVERT_MAX) as the engine's hugeDoc, told to the
   * view (`edited`: an edit made, the result shown is an older version's until this one is read).
   */
  private async feedSchema(edited = false) {
    const host = this.host;
    if (edited) host.docWatch?.(null);
    const ver = this.ui.get().docVer;
    const text = await this.compareText();
    if (this.dead || ver !== this.ui.get().docVer || this.ui.get().view !== 'schema' || text === null) return;
    host.hugeDoc = { id: HUGE_DOC_ID + ver, text, jump: (at, focus) => (focus ? void this.formatEdit(utf8Bytes(text, 0, at)) : this.compareJump(text, at)) };
    host.docWatch?.({ text, id: host.hugeDoc.id });
  }

  // ── Compare ───────────────────────────────────────────────────────────

  /** Compare's modified document (typed, pasted or opened: `name`, the file it came from; undefined: unchanged). */
  setCompareText(text: string, name?: string | null) {
    if (this.dead) return;
    const u = this.ui.get();
    if (text !== u.cmpText || (name !== undefined && name !== u.cmpName)) this.ui.set({ cmpText: text, ...(name !== undefined && { cmpName: name }) });
  }

  /** The document's text for Compare (null: bigger than CONVERT_MAX), read once per version of it. */
  compareText(): Promise<string | null> {
    const ver = this.ui.get().docVer;
    if (this.cmpLeft?.ver !== ver) {
      const size = this.src.state().docSize ?? this.src.size;
      this.cmpLeft = { ver, text: size > CONVERT_MAX ? Promise.resolve(null) : this.src.textAt(0, size, size + 8).then((r) => r.text, () => null) };
    }
    return this.cmpLeft.text;
  }

  /** A difference chosen in Compare's panel: the file's text there, at UTF-16 offset `at` of its `text`, in view. */
  compareJump(text: string, at: number) {
    const byte = utf8Bytes(text, 0, Math.min(at, text.length));
    void this.showInput(byte);
  }

  /** The clipboard's text (null: none, or refused: said why). */
  async readClipboard(): Promise<string | null> {
    try {
      const text = await navigator.clipboard.readText();
      if (text) return text;
      this.host.toast('Your clipboard is empty', 'info');
    } catch {
      this.host.toast(rt('Press {mod}V to paste', { mod: /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+' }), 'info');
    }
    return null;
  }

  /** A file for Compare's modified document: its text, up to CONVERT_MAX (null: bigger, or unreadable: said why). */
  async readCompareFile(f: File): Promise<string | null> {
    if (f.size > CONVERT_MAX) {
      this.host.toast(rt('Compare works with documents up to {max}', { max: rt.bytes(CONVERT_MAX) }), 'info');
      return null;
    }
    try {
      return await f.text();
    } catch {
      this.host.toast(`Couldn't read ${f.name}`, 'err');
      return null;
    }
  }

  /** Convert's output copied (as the normal path's Copy in that view). */
  copyConverted() {
    const out = this.convOut;
    if (!out) return this.host.toast('Nothing to copy yet', 'info');
    track('feature_used', { feature: this.outTarget().startsWith(':') ? 'copy_output' : 'copy_convert' });
    void navigator.clipboard.writeText(out).then(
      () => this.host.toast('Copied to clipboard', 'ok'),
      () => this.host.toast("Couldn't copy: your browser refused the clipboard", 'err'),
    );
  }

  /** Convert's output downloaded, named as the file with the target's extension (Excel: the .xlsx itself). */
  async downloadConverted() {
    const target = this.outTarget();
    const base = this.meta.name.replace(/\.(json|jsonl|ndjson|geojson|txt|gz)$/gi, '') || 'data';
    // (The Format view's minified outputs: JSON, as the normal path's Download names them.)
    if (target.startsWith(':')) {
      if (!this.convOut) return this.host.toast('Nothing to download yet', 'info');
      track('feature_used', { feature: 'download_output' });
      return this.host.saveBlob(new Blob([this.convOut], { type: 'application/json' }), `${base}${target === ':minify' ? '.min' : ''}.json`);
    }
    const info = targetInfo(target);
    track('feature_used', { feature: info.id === 'xlsx' ? 'export_xlsx' : 'download_convert' });
    if (info.id === 'xlsx') {
      const size = this.src.state().docSize ?? this.src.size;
      if (size > CONVERT_MAX) return;
      const { text } = await this.src.textAt(0, size, size + 8);
      const blob = await xlsxOff(text, this.src.state().jsonl || this.src.state().multi, base);
      if (blob && !this.dead) this.host.saveBlob(blob, `${base}.xlsx`);
      return;
    }
    if (!this.convOut) return this.host.toast('Nothing to download yet', 'info');
    this.host.saveBlob(new Blob([this.convOut], { type: info.mime }), `${base}.${info.ext}`);
  }

  /** The text editor's window is drawn (or let go): the file as written hides under it (or shows again). */
  formatReady(on: boolean) {
    if (!this.dead && this.ui.get().feReady !== on) this.ui.set({ feReady: on });
  }

  /**
   * The text editor couldn't open where asked (a line longer than its window can hold, a lone CR, bytes it can't
   * keep, nothing to edit): the file as written stays; said why when it was asked for.
   */
  editRefused(why: 'none' | 'long' | 'cr' | 'bytes') {
    const asked = !!this.ui.get().fe?.focus;
    this.feOff = true;
    this.ui.set({ fe: null, feInfo: null, feReady: false });
    if (!asked || this.dead) return;
    // (A minified file, one long line: formatted, it has lines the editor holds. Offered when it can be.)
    if (why === 'long' && this.size <= FORMAT_MAX && !this.src.state().jsonl && !this.src.state().multi && this.src.state().status?.kind !== 'error')
      return this.host.toast('This line is too long to edit here: format the file to edit it as text, or edit its values from the tree', 'info', { label: rt('Format'), run: () => void this.reformat('format', 'toolbar') }, 8000);
    this.host.toast(
      why === 'long'
        ? 'This line is too long to edit here: edit its values from the tree, or as text'
        : why === 'cr'
          ? 'This part of the file has line ends this editor can’t keep (a lone CR): edit it from the tree'
          : why === 'bytes'
            ? 'This part of the file can’t be edited here: edit it from the tree'
            : 'Nothing to edit here',
      'info',
    );
  }

  /** The keys to the open view (Esc in the text editor). */
  focusViews() {
    this.focusView();
  }

  private focusView() {
    const view = this.ui.get().view;
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`#hg-${view} .hg-focus, #hg-${view}`)?.focus({ preventScroll: true }));
  }

  /** Opens the selected value as text in the normal editor (its dialog), read from the document (≤ 64 MB). */
  async openText(from: EditFrom) {
    if (!this.target() || !this.canEdit()) return;
    const t = await this.targetAt();
    if (!t || this.dead) return;
    this.editFrom = from;
    const path = t.path;
    this.ui.set({ box: null, textEdit: { path, label: formatPath(path), text: null, i: t.node.i, at: t.at } });
    try {
      const text = dedent(await this.src.edits!.nodeText(t.node));
      const te = this.ui.get().textEdit;
      if (!this.dead && te && te.path === path) this.ui.set({ textEdit: { ...te, text } });
    } catch (e) {
      if (this.dead) return;
      this.ui.set({ textEdit: null });
      const m = editError(e);
      if (m) this.host.toast(rt(m), 'info');
      else this.failed(e);
    }
  }

  /**
   * The text dialog's Apply: its text in place of the value (one undo step), written as the document is if it's
   * JSON; else as typed (applied anyway), the document then invalid until it's fixed.
   */
  async applyText(text: string): Promise<boolean> {
    const te = this.ui.get().textEdit;
    if (!te) return false;
    const ok = await this.edit({ op: 'text', path: te.path, i: te.i, at: te.at, text }, this.editFrom);
    if (ok && !this.dead) this.closeText();
    return ok;
  }

  closeText() {
    this.ui.set({ textEdit: null });
    this.focusView();
  }

  /** A kept session of this file: its edits put back (undo goes on where it was). */
  async restoreEdits() {
    if (!this.ui.get().edit?.restore || !this.canEdit()) return;
    this.offer = 'done';
    this.setEdit({ restore: null });
    await this.edit({ op: 'restore' }, 'banner');
  }

  /** The kept session not wanted: dropped. */
  async discardRestore() {
    this.offer = 'done';
    this.setEdit({ restore: null });
    await this.src.edits?.dropSession().catch((e: unknown) => this.failed(e));
  }

  /**
   * Saves the document (save-plan.ts says where). Into the opened file when huge mode has its handle (asking for
   * write permission first). Else, in Chromium, asked: the opened file overwritten (picked again with the open
   * picker, and checked to be it before anything is written), or a new file (the save picker, another name
   * suggested); else downloaded. `as`: always a new file (Save as). In place, the file is then the document: no
   * edits, no undo.
   */
  async save(as = false): Promise<boolean> {
    // (What's typed in the Format view goes first.)
    await this.fe?.flush();
    const ed = this.src.edits;
    const e = this.ui.get().edit;
    if (!ed || !e || this.dead || e.saving || e.saveAsk) return false;
    if (!as && !e.edited) {
      this.host.toast('No changes to save', 'info');
      return false;
    }
    if (!this.src.state().done) {
      this.host.toast('The file is still being read: it can be saved once it is', 'info');
      return false;
    }
    const name = this.fileName;
    const plan = await planSave<FileSystemFileHandle>({
      as,
      name,
      handle: this.handle,
      ...pickers(),
      ...(this.meta.copy && { openPicker: false }),
      writable,
      ask: () => this.askSave(),
      pickExisting,
      pickSave: async (n) => (await pickSave(n)) ?? null,
      isOpened: (h) => this.isOpened(h),
      intact: () => this.intact(),
    });
    if (this.dead) return false;
    if ('stop' in plan) {
      const why = plan.stop;
      if (why === 'not_opened') this.host.toast(rt("That isn't {name} as it was opened: nothing was written. Pick {name} itself, or save as a new file", { name }), 'err', undefined, 10_000);
      else if (why === 'not_allowed') this.host.toast(rt('Writing to {name} wasn’t allowed: nothing was written', { name }), 'info');
      else if (why === 'changed') this.host.toast(rt('Nothing was written: {name} has changed since it was opened (picking it in the save window may have emptied it), and saving reads it as it was', { name }), 'err', undefined, 15_000);
      else if (why === 'is_opened') this.host.toast(this.handle ? rt('This is the file you opened: use Save to write into it') : rt('This is the file you opened: choose Overwrite {name}… instead', { name }), 'info', undefined, 10_000);
      if (why !== 'cancel' && why !== 'is_opened') track('huge_save', { how: why === 'changed' ? 'save_as' : 'in_place', outcome: why, size: hugeSize(this.src.state().docSize ?? this.src.size), ms: 0 });
      return false;
    }
    const { handle } = plan;
    const inPlace = plan.how === 'in_place';
    // (A Convert command or the Shape pass reads the opened file's bytes: saving over it waits for them.)
    if (inPlace && this.work?.busy) {
      this.host.toast('A command is reading this file: save once it ends (or stop it)', 'info');
      return false;
    }
    const how = plan.how;
    const began = performance.now();
    const size = this.src.state().docSize ?? this.src.size;
    this.setEdit({ saving: { written: 0, size }, ready: false });
    const run = ed.save(handle, inPlace, (written, total) => this.setEdit({ saving: { written, size: total } }));
    this.saving = run;
    const report = (outcome: Events['huge_save']['outcome']) => track('huge_save', { how, outcome, size: hugeSize(size), ms: Math.round(performance.now() - began) });
    try {
      const r = await run.done;
      if (this.dead) return true;
      report('done');
      if (how === 'download' && r.blob) this.host.saveBlob(r.blob, name);
      if (inPlace && handle) {
        // (The document reads the saved file now.)
        this.handle = handle;
        const f = await handle.getFile();
        this.file = { size: f.size, lastModified: f.lastModified };
        this.opened = f;
      }
      this.host.toast(inPlace ? rt('Saved {name}', { name }) : handle ? rt('Saved as {name}', { name: handle.name }) : rt('Downloading {name}', { name }), 'ok');
      return true;
    } catch (err) {
      if (this.dead) return false;
      const m = err instanceof Error ? err.message : '';
      report(m === 'Cancelled' ? 'stopped' : 'failed');
      if (m !== 'Cancelled' && m !== 'Save failed') reportError(err, 'huge');
      this.host.toast(rt(editError(err) ?? "Couldn't save the file"), m === 'Cancelled' ? 'info' : 'err');
      return false;
    } finally {
      this.saving = null;
      if (!this.dead) {
        this.setEdit({ saving: null });
        this.editState();
      }
    }
  }

  stopSave() {
    this.saving?.stop();
  }

  /** "Save changes to big.json": overwrite it, save a new file, or not. */
  private askSave(): Promise<SaveChoice> {
    this.answerSave('cancel');
    return new Promise((done) => {
      this.saveAnswer = done;
      this.setEdit({ saveAsk: true });
    });
  }

  /** The answer to "Save changes to big.json" (the dialog's buttons, Esc; closing says cancel). */
  answerSave(a: SaveChoice) {
    const done = this.saveAnswer;
    if (!done) return;
    this.saveAnswer = null;
    if (this.dead) return done('cancel');
    this.setEdit({ saveAsk: false });
    if (a === 'cancel') this.focusView();
    done(a);
  }

  /** Is `h` the opened file, as it was opened (or last saved): its name, size and last change? */
  private async isOpened(h: FileSystemFileHandle): Promise<boolean> {
    try {
      if (this.handle && !(await h.isSameEntry(this.handle))) return false;
      return sameFile(await h.getFile(), { name: this.meta.name, ...this.file });
    } catch {
      return false;
    }
  }

  /** The opened file still reads as it was (its handle's file the same, its first and last bytes there). */
  private async intact(): Promise<boolean> {
    if (this.handle) {
      try {
        const f = await this.handle.getFile();
        if (f.size !== this.file.size || f.lastModified !== this.file.lastModified) return false;
      } catch {
        return false;
      }
    }
    return readable(this.opened);
  }

  /** The close button: with unsaved edits, asks first. */
  askClose() {
    if (this.ui.get().edit?.edited) this.setEdit({ confirm: true });
    else this.close(true);
  }

  /** The answer to "close with unsaved edits": saved first, closed without them (dropped), or stay. */
  async answerClose(a: 'save' | 'discard' | 'cancel') {
    this.setEdit({ confirm: false });
    if (a === 'cancel') return this.focusView();
    if (a === 'save' && !(await this.save())) return;
    if (a === 'discard') await this.src.edits?.dropSession().catch(() => undefined);
    this.close(true);
  }

  /**
   * Whether the editor can take this file instead (see openInEditor): one the editor holds (up to MAX_DOCUMENT), not
   * a copy made for huge mode (a .gz file's, removed when the session closes), without unsaved edits.
   */
  get fitsEditor() {
    return this.meta.size <= MAX_DOCUMENT && !this.meta.copy && !this.ui.get().edit?.edited && !oneEngine();
  }

  /** Opens the file in the editor instead, with every tool there (it holds the document whole: several times the memory). */
  openInEditor() {
    if (this.dead || !this.fitsEditor) return;
    const f = this.meta.file;
    track('feature_used', { feature: 'huge_open_in_editor' });
    void this.host.loadFile(f instanceof File ? f : new File([f], this.meta.name), this.meta.source, false, true);
  }

  /** Huge mode's Open file: the system's picker where there is one (its handle kept for Save), else the file input. */
  async openFile() {
    if (!(await pickFile((f) => void this.host.loadFile(f, 'file', false)))) this.host.openFile();
  }

  // ── Editing the Format view's text ─────────────────────────────────────

  /** The window being edited (components/huge/HugeFormatEdit.tsx), while it is. */
  private fe: FormatEditApi | null = null;
  private feSeq = 0;
  /** Something was typed since editing began: the other views read the document again when it ends. */
  private feTyped = false;
  /** Convert's output view, its output, and what it was made of (target, document version, settings). */
  private code: CodeView | null = null;
  private convOut = '';
  private convKey = '';
  private convSeq = 0;
  /** Compare's text of the document, and which version it is of. */
  private cmpLeft: { ver: number; text: Promise<string | null> } | null = null;
  /** The text editor was left (or couldn't open): not opened again by itself (autoEdit) until asked. */
  private feOff = false;
  private typedTimer = 0;
  private typedAt = 0;

  /** Edits the Format view's text (As written) at byte `at` (default: its current line, or the selection's). */
  async formatEdit(at?: number) {
    // (Open already: the caret goes there.)
    if (this.ui.get().fe) return void (at !== undefined && this.fe?.goto(at).catch((e: unknown) => this.formatFailed(e)));
    this.feOff = false;
    if (!this.canEdit()) return;
    // A node edit on its way: the window opens once it's made, on the document it leaves (read before, it would
    // hold the bytes from before it, and its next key would go in at old offsets: REVIEW-3 D1).
    if (this.editing?.busy) {
      await this.editing.settled();
      if (this.dead || this.ui.get().fe || !this.canEdit()) return;
    }
    const pos = at ?? (this.input && this.input.currentAt >= 0 ? this.input.currentAt : this.sel?.node.at) ?? 0;
    // (Scrolled where the file as written is: the editor's rows are as tall.)
    this.ui.set({ fe: { id: ++this.feSeq, at: Math.max(0, pos), top: this.input?.scrollTop, focus: true }, feInfo: null });
  }

  /**
   * The file's text editable on the left once it's read (as the normal tool's editor is), where the file as written
   * is scrolled, the keys left where they are. Not after it was left (exitFormatEdit) until asked again.
   */
  private autoEdit() {
    const input = this.input;
    const e = this.ui.get().edit;
    if (this.dead || this.ui.get().fe || this.feOff || !this.editing || !input || !e || e.saving || e.busy || !this.src.state().done) return;
    this.ui.set({ fe: { id: ++this.feSeq, at: Math.max(0, input.currentAt), top: input.scrollTop, focus: !!this.early }, feInfo: null });
  }

  // ── The page's empty document (one engine) ─────────────────────────────

  /** What the editor had typed when this showed, and the keys since, until the text editor takes them (takeEarly). */
  private early: { text: string; caret: number; keys: EarlyKey[]; stop: () => void } | null = null;

  /**
   * Shown as the page's empty document (HugeTool): what was typed in the editor meanwhile comes here, and with it the
   * keys, which the text editor gets once it is there (keys typed in between are caught, not lost to a hidden editor).
   */
  shown(): boolean {
    if (this.dead) return false;
    if (this.early) return true;
    const typed = this.host.takeTyped(!!this.meta.blank);
    const active = document.activeElement;
    // (The keys were the editor's, or nobody's: the page's editor takes them, as it does when the page loads. A file
    // opened: only when keys were typed while it opened.)
    if (!typed && (!this.meta.blank || (active && active !== document.body && !(active instanceof HTMLElement && active.closest('.pane-ed'))))) return false;
    const keys: EarlyKey[] = typed?.keys ?? [];
    // The keys meanwhile go to a stand-in field here, focused at once (a phone's keyboard stays up: the editor's field,
    // hiding now, hands it over), until the text editor takes them; a phone's keys come as input.
    document.querySelector<HTMLElement>('.hg-proxy')?.focus({ preventScroll: true });
    const mine = (e: Event) => {
      const t = e.target as Element | null;
      return t === document.body || !!t?.closest?.('.pane-ed, .hg-in');
    };
    const onInput = (e: InputEvent) => {
      const k = e.isComposing || !mine(e) ? null : e.inputType === 'insertText' ? e.data : e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph' ? 'Enter' : e.inputType === 'deleteContentBackward' ? 'Backspace' : null;
      if (!k) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keys.push(k.length > 1 && k !== 'Enter' && k !== 'Backspace' ? { paste: k } : { init: { key: k, bubbles: true, cancelable: true }, key: k, mod: false });
    };
    const onKey = (e: KeyboardEvent) => {
      if (!mine(e) || e.isComposing || /^(Shift|Control|Alt|Meta|CapsLock|Escape|Tab|Process|Dead|Unidentified|F\d+)$/.test(e.key)) return;
      // (Paste comes as its own event, below; the tool's shortcuts stay its own.)
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keys.push({ init: { key: e.key, code: e.code, shiftKey: e.shiftKey, bubbles: true, cancelable: true }, key: e.key, mod: false });
    };
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!mine(e) || !text || text.length > PASTE_MAX) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keys.push({ paste: text });
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('beforeinput', onInput, true);
    window.addEventListener('paste', onPaste, true);
    // (Not taken after a while, the editor not opening: let go, the keys where they fall.)
    const timer = setTimeout(() => this.takeEarly(), 5000);
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('beforeinput', onInput, true);
      window.removeEventListener('paste', onPaste, true);
    };
    this.early = { text: typed?.text ?? '', caret: typed?.caret ?? 0, keys, stop };
    this.closers.push(stop);
    this.autoEdit();
    return true;
  }

  /** A paste over the whole document (HugeFormatEdit): true if the tool opens it as a document of its own (see HugeHost). */
  pasteDoc(text: string) {
    return !this.dead && this.host.pasteDoc(text);
  }

  /** The text editor is there (components/huge/HugeFormatEdit.tsx): what was typed before, and the keys caught since. */
  takeEarly(): { text: string; caret: number; keys: EarlyKey[] } | null {
    const e = this.early;
    if (!e) return null;
    this.early = null;
    e.stop();
    return e;
  }

  /** Leaves the Format view's editing: what's typed goes first; the views read the document again. */
  async exitFormatEdit(focus = true) {
    const fe = this.fe;
    if (!this.ui.get().fe) return;
    this.feOff = true;
    clearTimeout(this.typedTimer);
    await fe?.flush();
    const at = fe?.caretByte() ?? -1;
    const top = fe?.top();
    this.ui.set({ fe: null, feInfo: null, feReady: false });
    // (The file as written shows the lines the editor did, once it's shown again.)
    await new Promise((r) => requestAnimationFrame(r));
    if (this.dead) return;
    if (top !== undefined && this.input) this.input.scrollTop = top;
    if (this.feTyped) {
      this.feTyped = false;
      await this.afterEdit({}, this.sel?.path ?? null);
    }
    if (at >= 0 && this.input) {
      const k = await this.src.lineOf('raw', at);
      if (!this.dead && this.input) this.input.goto(k, at, false);
    }
    // (Back to the file as written, where the text was edited.)
    if (focus) requestAnimationFrame(() => document.querySelector<HTMLElement>('#hg-raw')?.focus({ preventScroll: true }));
  }

  /** The window component's hooks (returns how to let go of them). */
  bindFormatEdit(api: FormatEditApi) {
    this.fe = api;
    return () => {
      if (this.fe === api) this.fe = null;
    };
  }

  /** A change typed in the window was taken in (the huge_edit event once per pause: the core joins typing so). */
  formatTyped() {
    const now = performance.now();
    this.feTyped = true;
    if (now - this.typedAt > TYPING_PAUSE) track('huge_edit', { op: 'type', from: 'format' });
    this.typedAt = now;
    this.refreshSoon();
  }

  /** The views read the document again once typing pauses (each pause: what was typed shows in them). */
  private refreshSoon() {
    clearTimeout(this.typedTimer);
    this.typedTimer = window.setTimeout(() => void this.typingPaused(), TYPED_REFRESH);
  }

  private async typingPaused() {
    if (this.dead || !this.feTyped || !this.fe) return;
    await this.fe.flush();
    // (Typed again meanwhile: the next pause.)
    if (this.dead || performance.now() - this.typedAt < TYPED_REFRESH - 50) return;
    this.feTyped = false;
    await this.afterEdit({}, this.sel?.path ?? null, null, false);
  }

  formatFailed(e: unknown) {
    const m = editError(e);
    if (m) this.host.toast(rt(m), 'info');
    else this.failed(e);
  }

  /** Where the window's caret is (the view bar shows it). */
  formatInfo(info: { line: number; col: number; first: number; last: number }) {
    this.ui.set({ feInfo: info });
    // (In the status bar, as the normal editor's caret is.)
    store.set({ cursor: { line: info.line, col: info.col, sel: 0 } });
  }

  pasteTooBig(n: number) {
    this.host.toast(rt('Paste up to {max} at a time here (this is {size}): insert a bigger value from the tree, as a value or as text', { max: rt.bytes(PASTE_MAX), size: rt.bytes(n) }), 'info', undefined, 8000);
  }

  /** Undo or redo while the window is edited: what's typed goes first, then the window is read again. */
  private async formatUndo(op: 'undo' | 'redo', from: EditFrom) {
    const fe = this.fe;
    const ed = this.src.edits;
    if (!fe || !ed) return;
    await fe.flush();
    const e = this.ui.get().edit;
    if (!(op === 'undo' ? e?.canUndo : e?.canRedo)) return void (this.host.undoHugeLoad(op) || this.host.toast(op === 'undo' ? 'Nothing to undo' : 'Nothing to redo', 'info'));
    try {
      await (op === 'undo' ? ed.undo() : ed.redo());
    } catch (err) {
      return this.formatFailed(err);
    }
    // (A typing after this starts a new step.)
    this.typedAt = 0;
    this.feTyped = true;
    track('huge_edit', { op, from });
    this.editState();
    await fe.reload();
    this.refreshSoon();
  }

  // ── Keys ───────────────────────────────────────────────────────────────

  /** The open dialog's keys (edit as text: Ctrl+Enter, Ctrl+F): the engine sees keys first, then huge mode. */
  private dialogKey: ((e: KeyboardEvent) => boolean) | null = null;

  /** A dialog takes the keys it uses (true: taken); returns how to give them back. */
  takeKeys(f: (e: KeyboardEvent) => boolean) {
    this.dialogKey = f;
    return () => {
      if (this.dialogKey === f) this.dialogKey = null;
    };
  }

  private key(e: KeyboardEvent): boolean {
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    // In huge mode's dialogs, the edit box and the menu: their own keys; the tool's commands (which would act on the
    // editor hidden behind) do nothing there; typing, Esc and the rest go on to them.
    // The Format view's editing window: undo and redo are the document's (the editor's own would undo its window).
    if ((e.target as HTMLElement | null)?.closest?.('.hg-fe') && mod && !e.altKey && (k === 'z' || (k === 'y' && !e.shiftKey))) {
      if (k === 'y' || e.shiftKey) this.redo('format');
      else this.undo('format');
      return true;
    }
    const inDialog = (e.target as HTMLElement | null)?.closest?.('.hg-modal, .hg-box, .hg-menu');
    if (inDialog) {
      if (this.dialogKey?.(e)) return true;
      return mod && !e.altKey && (e.key === 'Enter' || /^[fgkos]$/.test(k));
    }
    // Alt+digit: the views as numbered in the normal tool (Alt+4 is Graph), Shape seventh. On macOS not while typing (Option+digit types).
    const t = e.target as HTMLElement | null;
    const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || !!t?.isContentEditable;
    if (e.altKey && !mod && !e.shiftKey && /^Digit[1-8]$/.test(e.code) && !(/Mac|iPhone|iPad/.test(navigator.platform) && typing)) {
      this.setView(HUGE_VIEWS[Number(e.code.slice(5)) - 1]);
      return true;
    }
    if (mod && !e.shiftKey && !e.altKey && k === 'g') {
      this.openAsk();
      return true;
    }
    // Saving the document (Shift: Save as); a source that can't edit saves the selected value, as before.
    if (mod && !e.altKey && k === 's') {
      if (this.editing) void this.save(e.shiftKey);
      else if (!e.shiftKey) void this.saveValue();
      return true;
    }
    if (this.editing && !typing && this.editKey(e, mod, k, t)) return true;
    // The editor's commands, as on the normal path: Format input (Shift+Alt+F, and Use formatted output: Ctrl+Enter,
    // the output being the document pretty), Minify input (Ctrl+Shift+Enter). Wrap (Alt+Z) is the engine's: HugeHook.wrap.
    if ((e.altKey && e.shiftKey && !mod && e.code === 'KeyF') || (mod && !e.altKey && e.key === 'Enter')) {
      // (Ctrl+Enter with the Minify output: the input minified, as Use output does there.)
      void this.reformat((mod && e.shiftKey) || (mod && this.ui.get().style === 'minify') ? 'minify' : 'format');
      return true;
    }
    return false;
  }

  /**
   * Editing's keys: undo and redo anywhere but in a text field; in the tree, table and graph: F2 edits the value
   * (Shift+F2: renames), Delete deletes, Ctrl+Enter inserts after (Shift: inside), Ctrl+D duplicates, Ctrl+E edits
   * as text, the menu key or Shift+F10 opens the edit menu.
   */
  private editKey(e: KeyboardEvent, mod: boolean, k: string, t: HTMLElement | null): boolean {
    if (mod && !e.altKey && (k === 'z' || (k === 'y' && !e.shiftKey))) {
      if (k === 'y' || e.shiftKey) this.redo('key');
      else this.undo('key');
      return true;
    }
    // The file as written, or the Format view: F2 or Enter edits the text there (the Format view's: at its line's value).
    if (t?.closest('#hg-raw, #hg-format') && !mod && !e.altKey && !e.shiftKey && (e.key === 'F2' || e.key === 'Enter')) {
      const v = t.closest('#hg-format') ? this.lines : this.input;
      void this.formatEdit(v && v.currentAt >= 0 ? v.currentAt : undefined);
      return true;
    }
    if (!t?.closest('#hg-tree, #hg-table, #hg-graph') || e.altKey) return false;
    if (e.key === 'F2' && !mod && e.shiftKey) void this.renameSel('key');
    else if (e.key === 'F2' && !mod) void this.editValue('key');
    else if (e.key === 'Delete' && !mod && !e.shiftKey) void this.removeSel('key');
    else if (e.key === 'Enter' && mod) void this.insertSel(e.shiftKey ? 'inside' : 'after', 'key');
    else if (k === 'd' && mod && !e.shiftKey) void this.duplicateSel('key');
    else if (k === 'e' && mod && !e.shiftKey) void this.openText('key');
    else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !mod)) this.openMenu(null);
    else return false;
    return true;
  }

  /** Can the document be edited (the source can)? */
  get editable() {
    return !!this.editing;
  }

  /** A right click in the tree or table: selects the value under it. */
  pickUnder(t: HTMLElement) {
    if (t.closest('#hg-tree')) this.tree?.pickAt(t);
    else if (t.closest('#hg-table')) this.table?.pickAt(t);
  }

  /** A command from the palette (or the edit menu). */
  command(id: string, from: EditFrom = 'palette') {
    if (this.dead) return;
    switch (id) {
      case 'huge-undo':
        return this.undo(from);
      case 'huge-redo':
        return this.redo(from);
      case 'huge-save':
        return void this.save(false);
      case 'huge-save-as':
        return void this.save(true);
      case 'huge-edit':
        return void this.editValue(from);
      case 'huge-text':
        return void this.openText(from);
      case 'huge-rename':
        return void this.renameSel(from);
      case 'huge-insert':
        return void this.insertSel('after', from);
      case 'huge-insert-inside':
        return void this.insertSel('inside', from);
      case 'huge-duplicate':
        return void this.duplicateSel(from);
      case 'huge-delete':
        return void this.removeSel(from);
      case 'huge-format':
        return void this.reformat('format', from);
      case 'huge-minify':
        return void this.reformat('minify', from);
      case 'huge-sort':
        return void this.reformat('sort', from);
      case 'huge-repair':
        return void this.reformat('repair', from);
    }
  }

  /** The edit menu: at (x, y), or (null) under the selected row. */
  openMenu(at: { x: number; y: number } | null) {
    if (!this.editing) return;
    const a = at ?? this.anchor('value') ?? { x: 0, y: 0 };
    this.ui.set({ menu: { x: a.x, y: 'w' in a ? a.y + 26 : a.y, keyboard: !at } });
  }

  closeMenu(focus = true) {
    this.ui.set({ menu: null });
    if (focus) this.focusView();
  }

  /** What the status bar and the UI read now (tests). */
  snapshot(): HugeUI {
    return this.ui.get();
  }
}

