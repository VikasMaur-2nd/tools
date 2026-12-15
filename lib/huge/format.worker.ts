/**
 * Large-file mode's Format input, Minify input, Sort keys and Repair (session.ts reformat): the document's text
 * written again off the page's thread, as the normal path does: strict JSON re-indented straight from its text,
 * else parsed (fixable issues fixed, `repair`: more of them) and written from its tree. `out` null: it couldn't be
 * read as JSON; `fixed`: the issues fixed. `escape`: then written as one JSON string (the Format view's String
 * output); `lines`: JSON Lines, read as a list of its values (as the normal path's output has them).
 */
import '../json/requote';
import { formatDoc, reindent } from '../json/format';
import { parse } from '../json/parser';
import { compressedSizes, type Codec } from '../engine/sizes';
import { unescapeText } from '../engine/rules';

export interface FormatJob {
  text: string;
  indent: string;
  sortKeys?: boolean;
  repair?: boolean;
  escape?: boolean;
  lines?: boolean;
  /** JSON written as a string (or its escapes without the quotes): the JSON inside, strict, written with `indent`. */
  unescape?: boolean;
  /** Only measured: the minified output's UTF-8 bytes and its compressed sizes (the status bar's), not sent back. */
  measure?: boolean;
}

export type Measured = { min: number } & Partial<Record<Codec, number>>;

self.onmessage = async (e: MessageEvent<FormatJob>) => {
  const { text, indent, sortKeys = false, repair = false, escape = false, lines = false, measure = false, unescape = false } = e.data;
  let out: string | null = null;
  let fixed = 0;
  if (unescape) {
    let inner: string | null = null;
    try {
      const v: unknown = JSON.parse(text);
      inner = typeof v === 'string' ? v : null;
    } catch {
      inner = unescapeText(text);
    }
    // (Strict, so prose in a string isn't read loosely into something else.)
    const res = inner === null ? null : parse(inner);
    return self.postMessage({ out: inner !== null && res?.root && !res.error && !res.issues.length ? formatDoc(inner, res, indent, false) : null, fixed: 0 });
  }
  try {
    out = sortKeys || repair || lines ? null : reindent(text, indent);
    if (out === null) {
      const res = parse(text, { repair, lines });
      if (res.root && !res.error) {
        out = formatDoc(text, res, indent, sortKeys);
        fixed = res.issues.length;
      }
    }
    if (escape && out !== null) out = JSON.stringify(out);
  } catch {
    out = null;
  }
  if (measure) {
    const blob = out === null ? null : new Blob([out]);
    // (Compressed up to 32 MB minified, as the normal path's: beyond, the number costs more than it's worth.)
    const sizes: Measured | null = blob ? { min: blob.size, ...(blob.size <= 32_000_000 ? await compressedSizes(blob, () => true).catch(() => ({})) : {}) } : null;
    return self.postMessage({ out: null, fixed, sizes });
  }
  self.postMessage({ out, fixed });
};
