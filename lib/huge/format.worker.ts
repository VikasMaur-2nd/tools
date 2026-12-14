/**
 * Large-file mode's Format input and Minify input (session.ts reformat): the document's text re-indented off the
 * page's thread, as the normal path's reindent does (strict JSON only: null otherwise).
 */
import '../json/requote';
import { reindent } from '../json/format';

self.onmessage = (e: MessageEvent<{ text: string; indent: string }>) => {
  const { text, indent } = e.data;
  let out: string | null = null;
  try {
    out = reindent(text, indent);
  } catch {
    out = null;
  }
  self.postMessage(out);
};
