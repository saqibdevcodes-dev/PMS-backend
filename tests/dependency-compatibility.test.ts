import { afterAll, beforeAll, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import ExcelJS from 'exceljs';

const require = createRequire(import.meta.url);
const archiveFiles = require('archiver-utils').file as {
  expand(options: { cwd: string }, patterns: string[]): string[];
};
let directory: string;
beforeAll(async () => {
  await mkdir('.runtime', { recursive: true });
  directory = await mkdtemp(resolve('.runtime/dependency-compat-'));
  await mkdir(join(directory, 'nested'));
  await writeFile(join(directory, 'keep.txt'), 'keep');
  await writeFile(join(directory, 'skip.txt'), 'skip');
  await writeFile(join(directory, 'nested/inside.txt'), 'inside');
});
afterAll(async () => {
  if (!directory) return;
  const target = resolve(directory);
  if (!target.startsWith(resolve('.runtime') + sep)) throw new Error('Unsafe fixture cleanup');
  await rm(target, { recursive: true, force: true });
});

it('preserves archive file expansion and exclusions with the patched matcher', () => {
  expect(archiveFiles.expand({ cwd: directory }, ['**/*.txt', '!skip.txt']).sort()).toEqual([
    'keep.txt',
    join('nested', 'inside.txt'),
  ]);
});

it('preserves streaming ExcelJS exports with the patched archive reader', async () => {
  const filename = join(directory, 'streamed.xlsx');
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename });
  const sheet = writer.addWorksheet('Archive compatibility');
  sheet.addRow(['replacement', 42]).commit();
  await writer.commit();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filename);
  const result = workbook.getWorksheet('Archive compatibility');
  expect(result?.getCell('A1').value).toBe('replacement');
  expect(result?.getCell('B1').value).toBe(42);
});
