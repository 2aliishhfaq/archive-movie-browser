import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogOriginLoader } from './archive-movie-proxy.js';

test('coalesces simultaneous requests for the same catalogue URL into one origin fetch', async () => {
  let calls = 0;
  const loader = createCatalogOriginLoader(async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 15));
    return new Response(JSON.stringify({ movies: [{ id: 1 }], total: 1 }), {
      status: 200,
      headers: { 'X-Cache': 'HIT' }
    });
  });

  const [first, second, third] = await Promise.all([
    loader('https://reelboxe.vercel.app/api/movies?limit=18'),
    loader('https://reelboxe.vercel.app/api/movies?limit=18'),
    loader('https://reelboxe.vercel.app/api/movies?limit=18')
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
  assert.equal(first.originCache, 'HIT');
  assert.deepEqual(JSON.parse(first.body), { movies: [{ id: 1 }], total: 1 });
});

test('does not coalesce different catalogue query URLs', async () => {
  let calls = 0;
  const loader = createCatalogOriginLoader(async url => {
    calls += 1;
    return new Response(JSON.stringify({ url }), { status: 200 });
  });

  const [first, second] = await Promise.all([
    loader('https://reelboxe.vercel.app/api/movies?limit=18&offset=0'),
    loader('https://reelboxe.vercel.app/api/movies?limit=18&offset=18')
  ]);

  assert.equal(calls, 2);
  assert.notEqual(first.body, second.body);
});

test('retries a later request after an origin failure instead of retaining a failed promise', async () => {
  let calls = 0;
  const loader = createCatalogOriginLoader(async () => {
    calls += 1;
    return calls === 1
      ? new Response('upstream unavailable', { status: 503 })
      : new Response(JSON.stringify({ movies: [], total: 0 }), { status: 200 });
  });

  assert.equal(await loader('https://reelboxe.vercel.app/api/movies?limit=18'), null);
  const recovered = await loader('https://reelboxe.vercel.app/api/movies?limit=18');
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(recovered.body), { movies: [], total: 0 });
});
