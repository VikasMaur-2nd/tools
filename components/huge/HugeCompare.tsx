'use client';

/*
 * Large-file mode's Compare, laid out as the normal path's: the file on the left, the modified document in a column
 * of its own (the normal tool's editor: kit.Editor, nothing imported), the differences in the viewer (the normal
 * path's CompareView, the same lazy chunk). For files up to CONVERT_MAX: the panel compares their texts.
 */
import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PRIVATE } from '@/lib/analytics';
import { useT } from '@/lib/i18n/react';
import { kit } from '@/lib/huge/kit';
import type { HugeSession } from '@/lib/huge/session';
import type { HugeStore, HugeUI } from '@/lib/huge/state';
import type { Editor } from '@/lib/engine/editor';
import { Icon } from '../icons';
import { MItem, MSep, Menu } from '../menu';

const CompareView = lazy(() => import('../CompareView'));

function useHuge<T>(store: HugeStore, select: (s: HugeUI) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.get()), () => select(store.get()));
}

/** Typing in the modified document: the panel compares again once it rests this long (ms). */
const TYPED_MS = 150;

/** The modified document's column: its editor, Paste, Open file, Clear, Close compare. */
export function CompareSide({ s }: { s: HugeSession }) {
  const name = useHuge(s.ui, (u) => u.cmpName);
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const ed = useRef<Editor | null>(null);
  useEffect(() => {
    const el = box.current!;
    let timer = 0;
    const made = new kit.Editor(el, {
      change: () => {
        clearTimeout(timer);
        timer = window.setTimeout(() => s.setCompareText(made.text), TYPED_MS);
      },
      caret() {},
      nav() {},
      escape: () => s.focusViews(),
      copyAll: () => void navigator.clipboard?.writeText(made.text).catch(() => undefined),
    });
    made.setWrap(s.ui.get().wrap);
    made.init(s.ui.get().cmpText);
    ed.current = made;
    return () => {
      clearTimeout(timer);
      // (What was typed last goes in.)
      if (ed.current === made) s.setCompareText(made.text);
      ed.current = null;
      made.destroy();
    };
  }, [s]);
  const wrap = useHuge(s.ui, (u) => u.wrap);
  useEffect(() => ed.current?.setWrap(wrap), [wrap]);
  const set = useHuge(s.ui, (u) => u.cmpSet);
  useEffect(() => {
    const e = ed.current;
    if (set && e && e.text !== s.ui.get().cmpText) e.setValue(s.ui.get().cmpText, 0, false);
  }, [s, set]);
  const put = (text: string, from: string | null) => {
    const e = ed.current;
    if (!e) return;
    e.setValue(text, 0, false);
    s.setCompareText(text, from);
  };
  return (
    <section className="pane hg-cmp" aria-label={t('Modified JSON')}>
      <div className="toolbar" role="toolbar" aria-label={t('Modified document')}>
        <span className={`fname ${PRIVATE}`} title={name ?? undefined}>
          <b className="side-tag">{t('Modified')}</b>
          {name && (
            <>
              <Icon name="file" size={14} />
              {name}
            </>
          )}
        </span>
        <span className="grow" />
        <Menu label="Modified document options">
          {(close) => (
            <>
              <MItem label="Paste" onClick={() => void s.readClipboard().then((x) => x !== null && put(x, null))} close={close} />
              <MItem label="Open file" onClick={() => file.current?.click()} close={close} />
              <MSep />
              <MItem label="Clear" onClick={() => put('', null)} close={close} />
            </>
          )}
        </Menu>
        <button type="button" className="btn icon" aria-label={t('Close compare')} data-tip={t('Close compare')} onClick={() => s.setView('format')}>
          <Icon name="x" />
        </button>
      </div>
      <div className={`ed ${PRIVATE}`} ref={box}>
        <div className="ed-gut" aria-hidden="true">
          <div className="ed-gl" />
        </div>
        <div className="ed-body">
          <div className="ed-scope" />
          <div className="ed-cur" />
          <div className="ed-hl" aria-hidden="true" />
          <textarea spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off" wrap="off" aria-label={t('Modified JSON')} placeholder={t('Paste the modified JSON to compare…')} />
        </div>
      </div>
      <input
        ref={file}
        className={PRIVATE}
        type="file"
        accept=".json,.geojson,.jsonl,.ndjson,.har,.map,.txt,application/json,text/plain"
        hidden
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (f) void s.readCompareFile(f).then((x) => x !== null && put(x, f.name));
        }}
      />
    </section>
  );
}

/** The differences: the normal path's panel, comparing the file's text with the modified document's. */
export function CompareDiff({ s }: { s: HugeSession }) {
  const ver = useHuge(s.ui, (u) => u.docVer);
  const right = useHuge(s.ui, (u) => u.cmpText);
  const [left, setLeft] = useState<string | null>(null);
  const t = useT();
  useEffect(() => {
    let live = true;
    void s.compareText().then((x) => live && setLeft(x));
    return () => {
      live = false;
    };
  }, [s, ver]);
  if (left === null) return <div className="cv-note">{t('Loading compare…')}</div>;
  return (
    <Suspense fallback={<div className="cv-note">{t('Loading compare…')}</div>}>
      <div id="hg-compare" className="hg-diff" tabIndex={-1}>
        <CompareView leftText={left} rightText={right} indent={s.indent} onJump={(l) => l !== undefined && s.compareJump(left, l)} />
      </div>
    </Suspense>
  );
}
