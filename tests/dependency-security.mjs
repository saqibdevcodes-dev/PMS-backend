import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const require = createRequire(import.meta.url);
const ExcelJS = require('exceljs');
const excelRequire = createRequire(require.resolve('exceljs/package.json'));
const unzipper = excelRequire('unzipper');
const JSZip = excelRequire('jszip');
assert.equal(excelRequire('unzipper/package.json').version, '0.12.5');
const workbook = new ExcelJS.Workbook();
workbook.addWorksheet('Security check').addRow(['customer', 1250000.25]);
const copy = new ExcelJS.Workbook();
await copy.xlsx.load(await workbook.xlsx.writeBuffer());
assert.equal(copy.worksheets[0].getCell('B1').value, 1250000.25);
const root = await mkdtemp(join(tmpdir(), 'pms-zip-check-'));
try {
  const destination = join(root, 'extract');
  await mkdir(destination);
  const zip = new JSZip();
  zip.file('safe.txt', 'valid archive member');
  zip.file('../extract-evil/escaped.txt', 'must remain contained');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  let extractionError;
  try {
    const extractor = unzipper.Extract({ path: destination });
    await Promise.all([pipeline(Readable.from([bytes]), extractor), extractor.promise()]);
  } catch (error) {
    extractionError = error;
  }
  let escaped = false;
  try {
    await access(join(root, 'extract-evil', 'escaped.txt'));
    escaped = true;
  } catch {
    // The sibling path must not exist.
  }
  assert.equal(escaped, false, 'Zip entries must not escape into a sibling directory');
  if (!extractionError)
    assert.equal(await readFile(join(destination, 'safe.txt'), 'utf8'), 'valid archive member');
  console.log('ExcelJS round-trip and sibling-directory ZIP traversal regression passed.');
} finally {
  await rm(root, { recursive: true, force: true });
}
