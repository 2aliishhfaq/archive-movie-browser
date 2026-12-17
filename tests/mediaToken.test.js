import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { createSignedMediaUrl, getArchiveFileIdentity, getArchiveItemIdentifier, safeArchiveVideoLink } from '../server/mediaToken.js';

const SECRET = 'test-only-media-hmac-secret-that-is-long-enough';

test('accepts Archive.org download URLs and valid direct storage item URLs', () => {
  const archive = getArchiveFileIdentity('https://archive.org/download/item-123/folder/movie%20one.ia.mp4?download=1');
  assert.equal(archive.identifier, 'item-123');
  assert.equal(archive.fileName, 'folder/movie one.ia.mp4');
  assert.equal(archive.url, 'https://archive.org/download/item-123/folder/movie%20one.ia.mp4');

  const datanode = getArchiveFileIdentity('https://ia903203.us.archive.org/12/items/item-123/movie.ia.mp4');
  assert.equal(datanode.identifier, 'item-123');
  assert.equal(datanode.fileName, 'movie.ia.mp4');
});

test('rejects non-Archive hosts, credentials, traversal and non-video files', () => {
  for (const value of [
    'https://archive.org.evil.test/download/item/movie.mp4',
    'http://archive.org/download/item/movie.mp4',
    'https://user@archive.org/download/item/movie.mp4',
    'https://archive.org/download/item/%2e%2e/secret.mp4',
    'https://archive.org/download/item/movie.mkv',
    'https://archive.org/details/item',
  ]) assert.equal(getArchiveFileIdentity(value), null, value);
  assert.equal(safeArchiveVideoLink('https://not-archive.example/video.mp4'), null);
});

test('creates a short-lived HMAC-signed Worker URL with immutable media mode', () => {
  const result = createSignedMediaUrl({
    id: '123',
    archiveUrl: 'https://ia803.us.archive.org/2/items/item-123/movie.ia.mp4',
    displayName: 'Example Movie',
    mode: 'stream',
    secret: SECRET,
    now: 1_800_000_000_000,
  });
  const url = new URL(result.url);
  assert.equal(url.pathname, '/stream');
  const token = url.searchParams.get('t');
  const signature = url.searchParams.get('s');
  const expected = createHmac('sha256', SECRET).update(token).digest('base64url');
  assert.equal(signature, expected);
  const encrypted = Buffer.from(token, 'base64url');
  assert.equal(encrypted.subarray(12).toString('utf8').includes('archive.org'), false);
  const iv = encrypted.subarray(0, 12);
  const authTag = encrypted.subarray(-16);
  const ciphertext = encrypted.subarray(12, -16);
  const decipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(SECRET).digest(), iv);
  decipher.setAuthTag(authTag);
  const payload = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  assert.equal(payload.id, '123');
  assert.equal(payload.mode, 'stream');
  assert.equal(payload.url, 'https://ia803.us.archive.org/2/items/item-123/movie.ia.mp4');
  assert.equal(payload.exp, 1_800_086_400);
});

test('download and stream tokens are distinct and secrets are never included in their URL', () => {
  const input = {
    id: '42', archiveUrl: 'https://archive.org/download/item-42/movie.mp4',
    displayName: 'Movie', secret: SECRET, now: 1_800_000_000_000,
  };
  const stream = createSignedMediaUrl({ ...input, mode: 'stream' });
  const download = createSignedMediaUrl({ ...input, mode: 'download' });
  assert.notEqual(new URL(stream.url).searchParams.get('t'), new URL(download.url).searchParams.get('t'));
  assert.equal(stream.url.includes(SECRET), false);
  assert.equal(download.url.includes(SECRET), false);
  assert.equal(Buffer.from(new URL(stream.url).searchParams.get('t'), 'base64url').toString('utf8').includes('archive.org'), false);
  assert.throws(() => createSignedMediaUrl({ ...input, id: 'not-a-published-id', mode: 'stream' }), /movie id/);
  assert.throws(() => createSignedMediaUrl({ ...input, mode: 'stream', secret: 'short' }), /MEDIA_HMAC_SECRET/);
});

test('extracts published Archive item identifiers from details URLs without requiring a filename', () => {
  assert.equal(getArchiveItemIdentifier('https://archive.org/details/item-123'), 'item-123');
  assert.equal(getArchiveItemIdentifier('https://ia803.us.archive.org/12/items/item-123/movie.mp4'), 'item-123');
  assert.equal(getArchiveItemIdentifier('https://archive.org.evil.test/details/item-123'), null);
});
