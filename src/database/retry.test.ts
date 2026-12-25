import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientSupabaseError, shouldSplitSupabaseBatch, withSupabaseRetry } from './retry.js';

test('isTransientSupabaseError recognizes Cloudflare 520 and gateway errors', () => {
  assert.equal(isTransientSupabaseError({ message: 'Cloudflare Error 520' }), true);
  assert.equal(isTransientSupabaseError({ status: 503, message: 'Service unavailable' }), true);
  assert.equal(isTransientSupabaseError(new Error('fetch failed: ECONNRESET')), true);
});

test('isTransientSupabaseError does not retry permanent query or auth errors', () => {
  assert.equal(isTransientSupabaseError({ status: 401, message: 'Invalid API key' }), false);
  assert.equal(isTransientSupabaseError({ code: '42703', message: 'column does not exist' }), false);
});

test('withSupabaseRetry retries a transient result with exponential backoff', async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await withSupabaseRetry(
    async () => {
      calls++;
      return calls < 3
        ? { data: null, error: { message: 'Cloudflare Error 520' } }
        : { data: ['ok'], error: null };
    },
    { sleep: async (ms) => { delays.push(ms); } },
  );

  assert.deepEqual(result.data, ['ok']);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test('withSupabaseRetry returns the final transient Supabase error after the retry budget', async () => {
  let calls = 0;
  const result = await withSupabaseRetry(
    async () => {
      calls++;
      return { data: null, error: { message: 'Cloudflare Error 520' } };
    },
    { sleep: async () => undefined },
  );

  assert.equal(calls, 3);
  assert.equal(result.error?.message, 'Cloudflare Error 520');
});

test('withSupabaseRetry fails fast on non-transient errors', async () => {
  let calls = 0;
  const result = await withSupabaseRetry(
    async () => {
      calls++;
      return { data: null, error: { message: 'Invalid API key', status: 401 } };
    },
  );

  assert.equal(calls, 1);
  assert.equal(result.error?.message, 'Invalid API key');
});

test('shouldSplitSupabaseBatch only splits Cloudflare 520-524 gateway errors', () => {
  assert.equal(shouldSplitSupabaseBatch({ message: 'Cloudflare Error 520' }), true);
  assert.equal(shouldSplitSupabaseBatch({ message: 'upstream error' }, 522), true);
  assert.equal(shouldSplitSupabaseBatch({ message: 'Too Many Requests' }, 429), false);
  assert.equal(shouldSplitSupabaseBatch({ message: 'Invalid API key' }, 401), false);
  assert.equal(shouldSplitSupabaseBatch(new Error('fetch failed')), false);
});
