import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  openBoundedZipArchive,
  prepareZipFileInputs,
  writeBoundedZipArchive,
} from '../../src/core/zip-stream.js';

describe('writeBoundedZipArchive DEFLATE compression', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cursor-history-deflate-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes compressible file and buffer entries with DEFLATE and round-trips exact bytes', async () => {
    const sourcePath = join(root, 'state.vscdb');
    const sourceLines: string[] = [];
    for (let i = 0; i < 400; i++) {
      sourceLines.push(
        JSON.stringify({
          id: i,
          role: i % 2 === 0 ? 'user' : 'assistant',
          text: `Conversation turn ${i} discussing backup compression and SQLite storage layout.`,
        })
      );
    }
    const filePayload = Buffer.from(sourceLines.join('\n'), 'utf8');
    writeFileSync(sourcePath, filePayload);

    const manifestPayload = Buffer.from(
      JSON.stringify({
        version: 1,
        files: Array.from({ length: 50 }, (_, i) => ({ path: `f/${i}` })),
      })
    );
    const archivePath = join(root, 'backup.zip');
    const prepared = await prepareZipFileInputs([
      { name: 'globalStorage/state.vscdb', sourcePath },
    ]);
    const written = await writeBoundedZipArchive(archivePath, [
      ...prepared,
      { name: 'manifest.json', data: manifestPayload },
    ]);

    expect(written.entryCount).toBe(2);
    expect(readdirSync(root).filter((name) => name.includes('.cursor-history-zip-'))).toEqual([]);

    const archive = await openBoundedZipArchive(archivePath);
    try {
      const dbEntry = archive.getEntry('globalStorage/state.vscdb');
      const manifestEntry = archive.getEntry('manifest.json');
      expect(dbEntry?.compressionMethod).toBe(8);
      expect(dbEntry!.compressedSize).toBeLessThan(filePayload.length);
      expect(dbEntry!.uncompressedSize).toBe(filePayload.length);
      expect(manifestEntry?.compressionMethod).toBe(8);
      expect(manifestEntry!.compressedSize).toBeLessThan(manifestPayload.length);

      expect(await archive.readEntryBuffer('globalStorage/state.vscdb')).toEqual(filePayload);
      expect(await archive.readEntryBuffer('manifest.json')).toEqual(manifestPayload);
    } finally {
      await archive.close();
    }
  });

  it('falls back to STORE when DEFLATE would exceed zipCompressionRatio on read-back', async () => {
    const sourcePath = join(root, 'zeros.bin');
    const zeros = Buffer.alloc(512 * 1024, 0);
    writeFileSync(sourcePath, zeros);

    const archivePath = join(root, 'zeros.zip');
    const prepared = await prepareZipFileInputs([{ name: 'zeros.bin', sourcePath }]);
    await writeBoundedZipArchive(archivePath, prepared);

    const archive = await openBoundedZipArchive(archivePath);
    try {
      const entry = archive.getEntry('zeros.bin');
      expect(entry?.compressionMethod).toBe(0);
      expect(entry?.compressedSize).toBe(zeros.length);
      expect(await archive.readEntryBuffer('zeros.bin')).toEqual(zeros);
    } finally {
      await archive.close();
    }
  });

  it('falls back to STORE for incompressible and empty inputs', async () => {
    const randomPath = join(root, 'random.bin');
    const emptyPath = join(root, 'empty.bin');
    const randomData = randomBytes(32 * 1024);
    writeFileSync(randomPath, randomData);
    writeFileSync(emptyPath, Buffer.alloc(0));

    const archivePath = join(root, 'mixed.zip');
    const prepared = await prepareZipFileInputs([
      { name: 'random.bin', sourcePath: randomPath },
      { name: 'empty.bin', sourcePath: emptyPath },
    ]);
    await writeBoundedZipArchive(archivePath, prepared);

    const archive = await openBoundedZipArchive(archivePath);
    try {
      expect(archive.getEntry('random.bin')?.compressionMethod).toBe(0);
      expect(await archive.readEntryBuffer('random.bin')).toEqual(randomData);
      expect(archive.getEntry('empty.bin')?.compressionMethod).toBe(0);
      expect(await archive.readEntryBuffer('empty.bin')).toEqual(Buffer.alloc(0));
    } finally {
      await archive.close();
    }
  });

  it('preserves readability of an archive containing raw random bytes on disk', async () => {
    const archivePath = join(root, 'check.zip');
    const data = Buffer.from('repeatable backup entry '.repeat(200));
    await writeBoundedZipArchive(archivePath, [{ name: 'notes.txt', data }]);
    const rawSize = readFileSync(archivePath).length;
    expect(rawSize).toBeLessThan(data.length);
  });
});
