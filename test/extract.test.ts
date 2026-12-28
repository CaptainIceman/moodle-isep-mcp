import { it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { extractDocument } from '../src/documents/extract.js';

import { pdf } from './helpers/pdf.js';
it('keeps PDF page positions including blank pages', async () => {
  expect(await extractDocument('a.PDF', pdf('Example'))).toEqual({
    status: 'indexed',
    pages: [
      { pageNumber: 1, content: '' },
      { pageNumber: 2, content: 'Example' },
    ],
  });
});
it('flags documents without extractable text', async () => {
  expect((await extractDocument('a.pdf', pdf(''))).status).toBe('needs_ocr');
});
it('reads slide order, runs, entities and paragraphs', async () => {
  const data = zipSync({
    'ppt/presentation.xml': strToU8(
      '<p:presentation><p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="a"/></p:sldIdLst></p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<Relationships><Relationship Id="a" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="b" Type="x/slide" Target="slides/slide3.xml"/></Relationships>',
    ),
    'ppt/slides/slide1.xml': strToU8('<p:sld/>'),
    'ppt/slides/slide3.xml': strToU8(
      '<p:sld><a:p><a:r><a:t>Ár</a:t></a:r><a:r><a:t>vores &amp; grafos</a:t></a:r></a:p><a:p><a:t>AVL</a:t></a:p></p:sld>',
    ),
  });
  expect(await extractDocument('slides.pptx', data)).toEqual({
    status: 'indexed',
    pages: [
      { pageNumber: 1, content: 'Árvores & grafos\nAVL' },
      { pageNumber: 2, content: '' },
    ],
  });
});
it.each(['bad.pdf', 'bad.pptx'])('rejects unreadable %s', async (name) => {
  expect(await extractDocument(name, strToU8('bad'))).toEqual({
    status: 'error',
    reason: 'unreadable',
  });
});
