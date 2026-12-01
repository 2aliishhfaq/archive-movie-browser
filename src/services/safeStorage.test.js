import test from 'node:test';
import assert from 'node:assert/strict';
import { readLocalStorage, writeLocalStorage, removeLocalStorage } from './safeStorage.js';

function withWindow(value, run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value });
  try { run(); }
  finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  }
}

test('safe storage reads, writes and removes normally', () => {
  const values = new Map();
  withWindow({ localStorage: {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  } }, () => {
    assert.equal(readLocalStorage('installed'), null);
    assert.equal(writeLocalStorage('installed', 1), true);
    assert.equal(readLocalStorage('installed'), '1');
    assert.equal(removeLocalStorage('installed'), true);
    assert.equal(readLocalStorage('installed'), null);
  });
});

test('denied localStorage getter never throws into the app', () => {
  const blocked = {};
  Object.defineProperty(blocked, 'localStorage', { get() { throw new Error('storage denied'); } });
  withWindow(blocked, () => {
    assert.equal(readLocalStorage('key'), null);
    assert.equal(writeLocalStorage('key', 'value'), false);
    assert.equal(removeLocalStorage('key'), false);
  });
});

test('storage methods that throw are treated as unavailable', () => {
  withWindow({ localStorage: {
    getItem() { throw new Error('read denied'); },
    setItem() { throw new Error('write denied'); },
    removeItem() { throw new Error('remove denied'); },
  } }, () => {
    assert.equal(readLocalStorage('key'), null);
    assert.equal(writeLocalStorage('key', 'value'), false);
    assert.equal(removeLocalStorage('key'), false);
  });
});
