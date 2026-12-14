/**
 * Large-file mode's Convert to a language or a format (session.ts runConvert): the document's text parsed and
 * converted off the page's thread, with the normal path's converters (lib/convert; CSV and Excel's preview:
 * lib/convert/xlsx.ts). `error`: the normal path's message when there's no output.
 */
import { parse, tooDeep } from '../json/parser';
import { convert, type ConvertOptions } from '../convert';
import { records, toCsv } from '../convert/xlsx';

export interface ConvertJob {
  text: string;
  target: string;
  opts: Omit<ConvertOptions, 'report' | 'lines'>;
  /** JSON Lines (or several top-level values): read as a list of them. */
  lines: boolean;
}

export interface Converted {
  out: string;
  error: string | null;
  /** Flatten and unflatten's note. */
  note?: string;
}

self.onmessage = async (e: MessageEvent<ConvertJob>) => {
  const { text, target, opts, lines } = e.data;
  let r: Converted = { out: '', error: null };
  try {
    const res = parse(text, { lines });
    if (!res.root || res.error) r.error = 'Paste or open valid JSON on the left to convert it.';
    else if (target === 'csv' || target === 'xlsx') r.out = toCsv(records(res.root));
    else {
      let rep: { note?: string; error?: string } | undefined;
      r.out = await convert(res.root, target, { ...opts, lines: res.multi, report: (x) => (rep = x) });
      r.error = rep?.error || null;
      r.note = rep?.note;
    }
  } catch (err) {
    r = { out: '', error: tooDeep(err) ? 'Nesting is too deep to convert' : 'The result is too large' };
  }
  self.postMessage(r);
};
