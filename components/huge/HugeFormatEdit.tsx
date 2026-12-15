'use client';

/*
 * The file's text edited (the left pane): a window of the document's lines (lib/huge/text-window.ts) in the normal
 * tool's editor (kit.Editor: the engine's own class, nothing imported), its keys, selection, clipboard and screen
 * reader as they are there, with its window options: lines numbered as the document's (`lineBase`), the whole
 * file's height around them (`linesAbove`, `linesBelow`: its scroll bar is the file's) and the big-document editor
 * always (`alwaysBig`). Read again where it's scrolled to (near its edge, or anywhere else), the caret and selection
 * kept by byte; the document's error marked where it is in the window. What's typed goes to the core once the frame
 * is painted.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PRIVATE } from '@/lib/analytics';
import { useT } from '@/lib/i18n/react';
import { kit } from '@/lib/huge/kit';
import { PASTE_MAX, TextWindow } from '@/lib/huge/text-window';
import type { EarlyKey, HugeSession } from '@/lib/huge/session';
import type { HugeStore, HugeUI } from '@/lib/huge/state';
import { LH, type Editor } from '@/lib/engine/editor';

function useHuge<T>(store: HugeStore, select: (s: HugeUI) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.get()), () => select(store.get()));
}

/** Lines from a window's edge at which it moves. */
const MARGIN = 100;
/** The caret rests this long (ms) before the value there is selected in the views. */
const PICK_MS = 250;
/** The editor's padding above its first row (editor.ts PAD_T; the lines view's PAD). */
const PAD = 10;

export default function FormatEditView({ s }: { s: HugeSession }) {
  const fe = useHuge(s.ui, (u) => u.fe);
  if (!fe) return null;
  return <FormatEdit key={fe.id} s={s} at={fe.at} top={fe.top} focus={!!fe.focus} />;
}

function FormatEdit({ s, at, top, focus }: { s: HugeSession; at: number; top?: number; focus: boolean }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready'>('loading');
  const edRef = useRef<Editor | null>(null);
  const wrap = useHuge(s.ui, (u) => u.wrap);
  // (An empty document says what it's for, as the editor does.)
  const empty = useHuge(s.ui, (u) => u.size === 0);
  // (Wrap turned on or off: the editor keeps its top line.)
  useEffect(() => edRef.current?.setWrap(wrap), [wrap]);

  useEffect(() => {
    let live = true;
    const el = box.current!;
    let ed: Editor | null = null;
    let moving = false;
    let frame = 0;
    const E = kit.Editor;
    const tw = new TextWindow(s.src, {
      sent: () => s.formatTyped(),
      failed: (e) => {
        s.formatFailed(e);
        settle(move(true));
      },
    });
    const end = () => s.src.state().docSize ?? s.src.size;
    // (A read that fails once this is let go, the document closed meanwhile: nothing to say. Before: said.)
    const settle = (p: Promise<unknown>) =>
      void p.catch((e: unknown) => {
        if (live) s.formatFailed(e);
      });
    /** The window's place in the file: its lines numbered as the file's, the file's other lines' height around it. */
    const place = (e: Editor) => {
      e.lineBase = e.linesAbove = tw.line;
      e.linesBelow = Math.max(0, s.src.lineCount('raw') - tw.line - tw.lines);
    };
    // The file's height: its lines above the window and below it a row each, the window's as they're shown (wrapped,
    // a line can be many rows).
    /** Where the file's line `n` starts in the editor's height (px). */
    const yOfAbs = (e: Editor, n: number) => (n < tw.line ? PAD + n * LH : n < tw.line + tw.lines ? e.lineTop(n - tw.line) : PAD + tw.line * LH + e.windowHeight() + (n - tw.line - tw.lines) * LH);
    /** The file's line at the top of the view. */
    const topAbs = () => {
      if (!ed) return 0;
      const y = ed.sc.top;
      const a = PAD + tw.line * LH;
      if (y < a) return Math.max(0, Math.floor((y - PAD) / LH));
      const b = a + ed.windowHeight();
      return y < b ? tw.line + ed.topLine() : tw.line + tw.lines + Math.floor((y - b) / LH);
    };
    // What's typed goes once the frame is painted: the keystroke is drawn first.
    const changed = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setTimeout(() => ed && live && tw.edited(ed.text, ed.caret));
      });
    };
    /**
     * The caret's byte while it's outside the window (scrolled away from, the window read again elsewhere; -1: in
     * it). The next key goes back to it first, as any editor's does; a click places it anew.
     */
    let lost = -1;
    let shown = '';
    let later = 0;
    // (The view bar's "Ln, Col" after the key is painted: a store update re-renders React before it otherwise.)
    const infoSoon = () => {
      if (later) return;
      later = requestAnimationFrame(() => {
        later = 0;
        setTimeout(info);
      });
    };
    const info = () => {
      if (!ed) return;
      const { line, col } = ed.lineCol(ed.caret);
      const key = `${tw.line}:${tw.lines}:${line}:${col}`;
      if (key === shown) return;
      shown = key;
      s.formatInfo({ line: tw.line + line, col, first: tw.line + 1, last: tw.line + tw.lines });
    };
    // The document's error, marked where it is in the window (each state: only when it moved).
    let marked = -2;
    const mark = () => {
      const { status: st, docSize } = s.src.state();
      // (Empty: nothing wrong yet, as in a new editor.)
      const p = ed && st && st.kind !== 'valid' && (docSize ?? s.src.size) > 0 ? tw.offsetOf(st.at) : -1;
      if (p === marked || !ed) return;
      marked = p;
      ed.setDiagnostics(p >= 0 ? [{ p, cls: 'me' }] : []);
    };
    // The value at the caret, selected in the views once it rests (as a click in the normal editor shows it there).
    let picking = 0;
    const pickSoon = () => {
      clearTimeout(picking);
      picking = window.setTimeout(() => {
        if (!ed || !live || moving || lost >= 0 || !el.contains(document.activeElement)) return;
        const b = tw.byteOf(ed.caret);
        if (b >= 0) s.caretAt(b);
      }, PICK_MS);
    };
    /** The view's top line when the window was last read for it: read again only once it's scrolled elsewhere. */
    let readFor = -1;
    const near = () => {
      if (!ed) return false;
      const top = topAbs();
      if (top === readFor) return false;
      const rows = Math.ceil(ed.sc.height / LH);
      return (top < tw.line + MARGIN && tw.line > 0) || (top + rows > tw.line + tw.lines - MARGIN && tw.end < end());
    };
    // Keys and pastes while the window is read again (or goes back to the caret) are held, then act on the new
    // window in order: typed into the old one, they'd be lost with it.
    type Held = EarlyKey;
    let held: Held[] | null = null;
    const replay = (h: Held) => {
      const ta = el.querySelector('textarea');
      if (!ed || !ta) return;
      if ('paste' in h) return ed.paste(h.paste);
      const { init, key, mod } = h;
      const k = new KeyboardEvent('keydown', init);
      ta.dispatchEvent(k);
      if (k.defaultPrevented || mod) return;
      // (A character typed as the browser types it, so the editor's own typing applies: a closing bracket typed over.)
      if ([...key].length === 1 && document.activeElement === ta && document.execCommand('insertText', false, key)) return;
      const [a, b] = ed.selection;
      const text = ed.text;
      if ([...key].length === 1) ed.replace(a, b, key, a + key.length);
      else if (key === 'Backspace' && (a < b || a > 0)) ed.replace(a < b ? a : a - ((text.charCodeAt(a - 1) & 0xfc00) === 0xdc00 ? 2 : 1), b, '');
      else if (key === 'Delete' && (a < b || b < text.length)) ed.replace(a, a < b ? b : b + ((text.charCodeAt(b) & 0xfc00) === 0xd800 ? 2 : 1), '');
    };
    /** `work` with keys held meanwhile (held from now: before its first await), replayed once it's done. */
    const hold = async (work: () => Promise<unknown>) => {
      if (held) return void (await work());
      held = [];
      try {
        await work();
      } finally {
        const items = held;
        held = null;
        if (ed && live) for (const h of items) replay(h);
      }
    };
    /** The window read again around the view (`again`: from its own first line, after undo or a failure). */
    const move = (again = false) => {
      if (!ed || moving) return Promise.resolve();
      moving = true;
      return hold(async () => {
        try {
          if (ed) tw.edited(ed.text, ed.caret);
          await tw.flush();
          const e = ed;
          if (!e) return;
          const [a, b] = e.selection;
          const ba = lost >= 0 ? lost : tw.byteOf(a);
          const bb = lost >= 0 ? lost : tw.byteOf(b);
          tw.broken = false;
          const top = topAbs();
          // (How far into its line the view is: a wrapped line's rows.)
          const into = e.sc.top - yOfAbs(e, top);
          const r = again ? await tw.load(tw.line, 0) : await tw.load(top);
          if (!live || ed !== e) return;
          // (The text there can't be held now, after an undo that made the file one long line again, say: the file
          // as written instead; the editor's window would be stale.)
          if (r !== true) return s.editRefused(r);
          readFor = top;
          // (Where it's scrolled stays: the same line at the top.)
          place(e);
          e.init(tw.view);
          e.takeOver();
          marked = -2;
          e.sc.top = yOfAbs(e, top) + into;
          e.render(true);
          const oa = tw.offsetOf(ba);
          const ob = tw.offsetOf(bb);
          // (The keys stay where they are: read again after an edit made in the tree, they're the tree's.)
          const had = document.activeElement;
          if (oa >= 0) e.select(oa, ob >= 0 ? ob : oa, false);
          lost = oa >= 0 ? -1 : ba;
          if (had instanceof HTMLElement && had !== document.activeElement && !el.contains(had)) had.focus({ preventScroll: true });
          mark();
          info();
        } finally {
          moving = false;
        }
      });
    };
    /** Byte `byte` in view, the caret there (the window read for it when it's outside). */
    const goto = async (byte: number, focus = true) => {
      if (!ed) return;
      // (Where the keys are now: selecting in the editor can take them.)
      const had = document.activeElement;
      let off = tw.offsetOf(byte);
      if (off < 0) {
        let ok = false;
        await hold(async () => {
          if (!ed) return;
          tw.edited(ed.text, ed.caret);
          await tw.flush();
          const line = await s.src.lineOf('raw', byte);
          const r = await tw.load(line);
          if (!live || !ed) return;
          if (r !== true) return s.editRefused(r);
          place(ed);
          ed.init(tw.view);
          ed.takeOver();
          marked = -2;
          readFor = -1;
          off = tw.offsetOf(byte);
          ok = true;
          // (The caret placed before the held keys act; the keys stay where they were.)
          lost = -1;
          ed.select(Math.max(0, off), Math.max(0, off), true);
          if (!focus && had instanceof HTMLElement && had !== document.activeElement) had.focus({ preventScroll: true });
        });
        if (!ok || !ed) return;
      }
      lost = -1;
      if (ed.caret !== Math.max(0, off) || ed.selection[0] !== ed.selection[1]) ed.select(Math.max(0, off), Math.max(0, off), true);
      if (focus) ed.focus();
      else if (had instanceof HTMLElement && had !== document.activeElement) had.focus({ preventScroll: true });
      mark();
      info();
    };
    // A key while the caret is outside the window: the window goes back to it, then the key acts there.
    const onKey = (e: KeyboardEvent) => {
      if ((lost < 0 && !held) || !ed || e.isComposing || /^(Shift|Control|Alt|Meta|CapsLock|Escape|Tab|Process|Dead|Unidentified|F\d+)$/.test(e.key)) return;
      const mod = e.ctrlKey || e.metaKey || e.altKey;
      // (Copy, cut, select all, paste: the window's own; paste is answered below.)
      if (mod && !e.altKey && /^Key[ACVX]$/.test(e.code)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const k = { init: { key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, bubbles: true, cancelable: true }, key: e.key, mod };
      if (!held) settle(hold(() => goto(lost)));
      held!.push(k);
    };
    const onPasteBack = (e: ClipboardEvent) => {
      if ((lost < 0 && !held) || !ed || e.defaultPrevented) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text || text.length > PASTE_MAX) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!held) settle(hold(() => goto(lost)));
      held!.push({ paste: text });
    };
    const onDown = () => (lost = -1);
    const onScroll = () => {
      if (!moving && near()) settle(move());
    };
    // A paste is bounded: past it, said why (the window's editor would hold it, and the core's history keep it).
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      const n = text.length;
      // (Over the whole document, or into an empty one: a JWT opens decoded, as the editor does.)
      const whole = !!ed && (end() === 0 || (tw.line === 0 && tw.end >= end() && ed.selection[0] === 0 && ed.selection[1] === ed.text.length));
      if (whole && n <= PASTE_MAX && s.pasteDoc(text)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (n <= PASTE_MAX) return;
      e.preventDefault();
      e.stopPropagation();
      s.pasteTooBig(n);
    };
    const unbind = s.bindFormatEdit({
      // (What was typed since the last paint too: a save or undo right after a key has it.)
      flush: () => {
        if (ed && live) tw.edited(ed.text, ed.caret);
        return tw.flush();
      },
      caretByte: () => (lost >= 0 ? lost : ed ? tw.byteOf(ed.caret) : -1),
      reload: () => move(true),
      goto,
      // (As the file as written has it: a row a line.)
      top: () => (ed ? PAD + topAbs() * LH : (top ?? 0)),
      whole: () => (ed && live && lost < 0 && tw.line === 0 && tw.end >= end() && tw.lines >= s.src.lineCount('raw') ? ed.text : null),
    });
    const stopState = s.src.onState(mark);
    settle((async () => {
      const line = await s.src.lineOf('raw', at);
      const r = await tw.load(line);
      if (!live) return;
      if (r !== true) return s.editRefused(r);
      const made = new E(el, {
        change: changed,
        caret: () => {
          infoSoon();
          pickSoon();
          if (!moving && near()) settle(move());
        },
        nav() {},
        // (Esc: the keys to the views, as from the normal editor's.)
        escape: () => s.focusViews(),
        copyAll: () => void navigator.clipboard?.writeText(made.text).catch(() => undefined),
      });
      place(made);
      made.alwaysBig = true;
      made.setWrap(s.ui.get().wrap);
      made.init(tw.view);
      made.takeOver();
      ed = made;
      edRef.current = made;
      // (Scrolled as the file as written was, when that's given; then to the caret, if it's out of view. Opened by
      // itself, once the file is read: the keys stay where they are.)
      if (top !== undefined) {
        const n = Math.max(0, Math.floor((top - PAD) / LH));
        made.sc.top = yOfAbs(made, n) + Math.max(0, top - PAD - n * LH);
      }
      const off = Math.max(0, tw.offsetOf(at));
      const had = document.activeElement;
      // (Seen now, before React says so: a hidden editor can't take the keys.)
      el.parentElement?.classList.remove('hg-fe-wait');
      made.select(off, off, true);
      if (focus) made.focus();
      else if (had instanceof HTMLElement && had !== document.activeElement) had.focus({ preventScroll: true });
      // (The page's empty document, just shown: what was typed in the editor before, then the keys since.)
      const early = s.takeEarly();
      if (early) {
        made.focus();
        if (early.text) made.replace(0, 0, early.text, Math.min(early.caret, early.text.length));
        for (const k of early.keys) replay(k);
      }
      el.addEventListener('scroll', onScroll, { passive: true });
      el.addEventListener('paste', onPaste, true);
      el.addEventListener('paste', onPasteBack, true);
      el.addEventListener('keydown', onKey, true);
      el.addEventListener('pointerdown', onDown, true);
      setState('ready');
      s.formatReady(true);
      mark();
      info();
    })());
    return () => {
      // (The newest key, typed since the last frame, still goes: the window sends what's left once let go.)
      if (ed && live) tw.edited(ed.text, ed.caret);
      live = false;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(later);
      clearTimeout(picking);
      unbind();
      stopState();
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('paste', onPaste, true);
      el.removeEventListener('paste', onPasteBack, true);
      el.removeEventListener('keydown', onKey, true);
      el.removeEventListener('pointerdown', onDown, true);
      tw.destroy();
      ed?.destroy();
      ed = null;
      edRef.current = null;
      s.formatReady(false);
    };
  }, [s, at, top, focus]);

  return (
    // (Laid out but unseen till its window is drawn: the file as written shows meanwhile, under it.)
    <div className={`hg-fe${state === 'ready' ? '' : ' hg-fe-wait'}`}>
      <div className={`ed ${PRIVATE}`} ref={box}>
        <div className="ed-gut" aria-hidden="true">
          <div className="ed-gl" />
        </div>
        <div className="ed-body">
          <div className="ed-scope" />
          <div className="ed-cur" />
          <div className="ed-hl" aria-hidden="true" />
          <textarea spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off" wrap="off" aria-label={t('The file as it is written, editable')} placeholder={empty ? t("Looks like someone's got a JSON…") : undefined} />
        </div>
      </div>
    </div>
  );
}
