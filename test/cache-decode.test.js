import { afterAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import sharp from 'sharp';
import { discardCachedPage, readCachedPage, writeCachedPage } from '../src/state/pageCache.js';

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'komado-decode-'));
  vi.stubEnv('KOMADO_HOME', root);
  return root;
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('discards only the rejected page bytes before and after the write settles', async () => {
  const valid = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } }).png().toBuffer();
  const broken = Buffer.from(valid);
  const offset = broken.indexOf('IDAT');
  expect(offset).toBeGreaterThan(0);
  broken[offset + 4] ^= 0xff; // corrupt compressed data, leaving the PNG header and IEND intact
  await expect(sharp(broken).raw().toBuffer()).rejects.toThrow();
  const settle = () => new Promise(resolve => setImmediate(resolve));

  writeCachedPage('queued', broken);
  await discardCachedPage('queued', broken);
  await settle();
  expect(await readCachedPage('queued')).toBeNull();

  writeCachedPage('saved', Buffer.from(broken));
  await settle();
  const rejected = await readCachedPage('saved');
  expect(rejected).toEqual(broken);
  await discardCachedPage('saved', rejected);
  expect(await readCachedPage('saved')).toBeNull();

  writeCachedPage('saved', valid);
  await settle();
  await discardCachedPage('saved', rejected);
  expect(await readCachedPage('saved')).toEqual(valid);
});
