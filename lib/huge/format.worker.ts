/**
 * Large-file mode's Format input, Minify input, Sort keys and Repair (session.ts reformat): the document's text
 * written again off the page's thread, as the normal path does: strict JSON re-indented straight from its text,
 * else parsed (fixable issues fixed, `repair`: more of them) and written from its tree. `out` null: it couldn't be
 * read as JSON; `fixed`: the issues fixed.
 */
import '../json/requote';
import { formatDoc, reindent } from '../json/format';
import { parse } from '../json/parser';

export interface FormatJob {
  text: string;
  indent: string;
  sortKeys?: boolean;
  repair?: boolean;
}

self.onmessage = (e: MessageEvent<FormatJob>) => {
  const { text, indent, sortKeys = false, repair = false } = e.data;
  let out: string | null = null;
  let fixed = 0;
  try {
    out = sortKeys || repair ? null : reindent(text, indent);
    if (out === null) {
      const res = parse(text, { repair });
      if (res.root && !res.error) {
        out = formatDoc(text, res, indent, sortKeys);
        fixed = res.issues.length;
      }
    }
  } catch {
    out = null;
  }
  self.postMessage({ out, fixed });
};
