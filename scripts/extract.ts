import { open } from 'node:fs/promises';
import { extractDocument, maxBytes } from '../src/documents/extract.js';

async function main(path: string) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error();
    const result = await extractDocument(path, await file.readFile());
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.status === 'error') process.exitCode = 1;
  } finally {
    await file.close();
  }
}
const path = process.argv[2];
if (!path) {
  console.error('Usage: npm run extract -- <file.pdf|file.pptx>');
  process.exitCode = 1;
} else
  void main(path).catch(() => {
    console.error('Cannot read file. Check access and the 32 MiB size limit.');
    process.exitCode = 1;
  });
