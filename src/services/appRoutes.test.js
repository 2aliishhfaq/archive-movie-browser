import test from 'node:test';
import assert from 'node:assert/strict';
import { isAdminPath } from './appRoutes.js';

test('admin route accepts the canonical path with or without one trailing slash', () => {
  assert.equal(isAdminPath('/admin'), true);
  assert.equal(isAdminPath('/admin/'), true);
  assert.equal(isAdminPath('/admin//'), false);
  assert.equal(isAdminPath('/admin/settings'), false);
  assert.equal(isAdminPath('/'), false);
});
