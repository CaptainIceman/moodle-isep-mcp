import { extname } from 'node:path';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

export const maxBytes = 32 * 1024 * 1024;
const maxPages = 1500;
const maxChars = 5_000_000;
type Page = { pageNumber: number; content: string };
type Result =
  | { status: 'indexed' | 'needs_ocr'; pages: Page[] }
  | { status: 'error'; reason: 'unsupported' | 'limit' | 'unreadable' };
class Limit extends Error {}

export async function extractDocument(name: string, data: Uint8Array): Promise<Result> {
  const pages: Page[] = [];
  let chars = 0;
  function add(text: string) {
    const content = text.trim();
    chars += content.length;
    if (chars > maxChars || pages.length >= maxPages) throw new Limit();
    pages.push({ pageNumber: pages.length + 1, content });
  }
  try {
    if (data.length > maxBytes) throw new Limit();
    switch (extname(name).toLowerCase()) {
      case '.pdf':
        await pdf(data, add);
        break;
      case '.pptx':
        powerpoint(data, add);
        break;
      default:
        return { status: 'error', reason: 'unsupported' };
    }
    if (!pages.length) throw new Error();
    return { status: chars ? 'indexed' : 'needs_ocr', pages };
  } catch (e) {
    return { status: 'error', reason: e instanceof Limit ? 'limit' : 'unreadable' };
  }
}

async function pdf(data: Uint8Array, add: (text: string) => void) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: new Uint8Array(data),
    isEvalSupported: false,
    verbosity: 0,
    stopAtErrors: true,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > maxPages) throw new Limit();
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      let text = '';
      for (const item of items) {
        if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
      }
      add(text);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}

function powerpoint(data: Uint8Array, add: (text: string) => void) {
  let bytes = 0;
  const files = unzipSync(data, {
    filter(entry) {
      if (
        !/^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/.test(
          entry.name,
        )
      )
        return false;
      bytes += entry.originalSize;
      if (bytes > maxBytes) throw new Limit();
      return true;
    },
  });
  function parse(path: string, setup: (p: SaxesParser) => void) {
    const file = files[path];
    if (!file) throw new Error();
    const parser = new SaxesParser();
    parser.on('doctype', () => {
      throw new Error();
    });
    setup(parser);
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(file)).close();
  }
  const targets = new Map<string, string>();
  parse('ppt/_rels/presentation.xml.rels', (p) =>
    p.on('opentag', ({ attributes: a }) => {
      if (a.Id && a.Target && a.Type?.endsWith('/slide') && a.TargetMode !== 'External') {
        const path = a.Target.replace(/^\/ppt\//, '');
        if (/^slides\/slide\d+\.xml$/.test(path)) targets.set(a.Id, 'ppt/' + path);
      }
    }),
  );
  const order: string[] = [];
  parse('ppt/presentation.xml', (p) =>
    p.on('opentag', ({ name, attributes }) => {
      if (name.split(':').pop() !== 'sldId') return;
      const id = Object.entries(attributes).find(([key]) => key.endsWith(':id'))?.[1];
      const path = id && targets.get(id);
      if (!path) throw new Error();
      if (order.length >= maxPages) throw new Limit();
      order.push(path);
    }),
  );
  for (const path of order) {
    let text = '',
      inside = false;
    parse(path, (p) => {
      p.on('opentag', (tag) => {
        const local = tag.name.split(':').pop();
        if (local === 't') inside = true;
        if (local === 'br') text += '\n';
      });
      function append(s: string) {
        if (inside) text += s;
      }
      p.on('text', append);
      p.on('cdata', append);
      p.on('closetag', (tag) => {
        const local = tag.name.split(':').pop();
        if (local === 't') inside = false;
        if (local === 'p') text += '\n';
      });
    });
    add(text);
  }
}
