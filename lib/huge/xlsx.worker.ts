/**
 * Large-file mode's Convert to Excel (session.ts downloadConverted): the document parsed and written as a workbook
 * off the page's thread, as the normal path writes it (lib/convert/xlsx.ts). Null: it isn't JSON.
 */
import { parse } from '../json/parser';
import { records, toXlsx } from '../convert/xlsx';

self.onmessage = async (e: MessageEvent<{ text: string; lines: boolean; name: string }>) => {
  const { text, lines, name } = e.data;
  let blob: Blob | null = null;
  try {
    const res = parse(text, { lines });
    // (A sheet's name: 31 characters at most, none of []:*?/\.)
    if (res.root && !res.error) blob = await toXlsx(records(res.root), { sheetName: name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sheet1' });
  } catch {
    blob = null;
  }
  self.postMessage(blob);
};
