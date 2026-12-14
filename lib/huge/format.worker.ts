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

export interface FormatJob {
  text: string;
  indent: string;
  sortKeys?: boolean;
  repair?: boolean;
  escape?: boolean;
  lines?: boolean;
}

self.onmessage = (e: MessageEvent<FormatJob>) => {
  const { text, indent, sortKeys = false, repair = false, escape = false, lines = false } = e.data;
  let out: string | null = null;
  let fixed = 0;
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
  self.postMessage({ out, fixed });
};
