import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { formatResponse } from '../src/lib/response-formatter.ts';

const location = { id: 'location-fixture', name: 'Test Builder', timezone: 'Australia/Sydney' };
test('formats the live v2 location envelope and retains its timezone', () => {
  const result = formatResponse('/locations/location-fixture', { location, traceId: 'fixture-trace' });
  assert.match(result, /Location: Test Builder/);
  assert.match(result, /ID: location-fixture/);
  assert.match(result, /Timezone: Australia\/Sydney/);
  assert.doesNotMatch(result, /not available|fixture-trace/);
});
test('preserves bare location compatibility', () => {
  assert.equal(formatResponse('/locations/location-fixture', location),
    formatResponse('/locations/location-fixture', { location }));
});
test('handles null and undefined responses without throwing', () => {
  assert.equal(formatResponse('/locations/location-fixture', null), 'No data returned.');
  assert.equal(formatResponse('/locations/location-fixture', undefined), 'No data returned.');
});
test('does not invent a location when the response lacks identity', () => {
  assert.equal(formatResponse('/locations/location-fixture', { location: {} }), 'Location details not available.');
});
test('authenticated request logs contain no bearer, URL query or response payload', async () => {
  // Exercise the request function with a synthetic transport; no token resolver is called.
  const source = await readFile(new URL('../src/lib/highlevel-client.ts', import.meta.url), 'utf8');
  const js = stripTypeScriptTypes(source.replace(/^import .*;$/gm, ''), { mode: 'strip' });
  const { makeHighLevelRequest } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const logs = [];
  console.log = console.error = (...args) => logs.push(args.join(' '));
  let observedAuthorization;
  globalThis.fetch = async (url, options) => {
    observedAuthorization = options.headers.Authorization;
    return new Response('sensitive-response-fixture', { status: 200 });
  };
  try {
    await assert.rejects(makeHighLevelRequest({ locationId: 'location-fixture', accessToken: 'secret-bearer-fixture' },
      { method: 'GET', endpoint: '/locations/location-fixture', queryParams: { query: 'private-query-fixture' } }, {}), /invalid response format/);
    assert.equal(observedAuthorization, 'Bearer secret-bearer-fixture');
    assert.doesNotMatch(logs.join('\n'), /secret-bearer-fixture|private-query-fixture|sensitive-response-fixture/);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
});
