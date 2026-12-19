import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/community.js';

test('Vercel community entrypoint returns an explicit unsupported response instead of an unhandled 500', () => {
  const result = { headers: {} };
  const res = {
    setHeader(name, value) { result.headers[name] = value; },
    status(code) { result.status = code; return this; },
    json(body) { result.body = body; return this; },
  };
  handler({}, res);
  assert.equal(result.status, 501);
  assert.match(result.body.error, /not enabled on this ReelBox deployment/i);
  assert.equal(result.headers['Cache-Control'], 'no-store');
});
