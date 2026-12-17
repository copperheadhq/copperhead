/**
 * Per-page text from a datasheet PDF (add-part-research-tools D6, D7). Pure and
 * offline: the same bytes and the same extractor version give the same text,
 * and the extractor's name and version are recorded beside every cached text so
 * a citation is re-checked against the extractor that produced it.
 *
 * `pdf-text` version 1 uses unpdf (pdf.js, no native code). Text extraction
 * loses table structure; a value that does not survive extraction cannot be
 * cited, which leaves it uncited rather than guessed.
 */
import type { ExtractorId } from './web/extract.js';

export const PDF_TEXT: ExtractorId = { name: 'pdf-text', version: 1 };

export type PdfText =
  | { ok: true; pages: string[]; title: string | null; extractor: ExtractorId }
  | { ok: false; detail: string };

/** Whether the bytes are a PDF by their header, whatever the server called them. */
export function looksLikePdf(body: Uint8Array): boolean {
  // `%PDF-` may follow a little leading junk; the spec allows it within the first 1024 bytes
  const head = Buffer.from(body.buffer, body.byteOffset, Math.min(body.byteLength, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

/** Tidy one page: NFKC, whitespace runs inside lines collapsed, blank lines dropped. */
function tidyPage(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[^\S\n]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

export async function extractPdfPages(body: Uint8Array): Promise<PdfText> {
  if (!looksLikePdf(body)) return { ok: false, detail: 'the file is not a PDF' };
  try {
    const { getDocumentProxy, extractText, getMeta } = await import('unpdf');
    // pdf.js may detach the buffer it is given, so hand it a copy
    const pdf = await getDocumentProxy(new Uint8Array(body));
    const { text } = await extractText(pdf, { mergePages: false });
    let title: string | null = null;
    try {
      const meta = await getMeta(pdf);
      const t = (meta.info as unknown as Record<string, unknown> | undefined)?.Title;
      if (typeof t === 'string' && t.trim()) title = t.trim().slice(0, 200);
    } catch {
      // metadata is optional
    }
    return { ok: true, pages: (text as string[]).map(tidyPage), title, extractor: { ...PDF_TEXT } };
  } catch (err) {
    return { ok: false, detail: `cannot read the PDF: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * The cached text format: each page starts with a `[page N]` line and pages
 * are separated by a form feed, so `read_file` shows page numbers to cite and
 * the checker splits pages without guessing.
 */
export function pagesToCacheText(pages: readonly string[]): string {
  return pages.map((t, i) => `[page ${i + 1}]\n${t}\n`).join('\f');
}

/** The pages of a cached text, page 1 first. */
export function cacheTextToPages(text: string): string[] {
  return text.split('\f').map((chunk) => chunk.replace(/^\[page \d+\]\n/, '').replace(/\n$/, ''));
}
