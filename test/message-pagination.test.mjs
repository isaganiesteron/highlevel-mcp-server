import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
const toolStart = source.indexOf("name: 'conversations_get-messages'");
const handlerStart = source.indexOf('handler: async', toolStart) + 'handler: '.length;
const handlerEnd = source.indexOf('\n\t},', handlerStart);
const handlerCode = source.slice(handlerStart, handlerEnd).trim().replace(/,$/, '');
function handler(fetchPage) {
  const js = stripTypeScriptTypes('const handler = ' + handlerCode, { mode: 'strip' });
  return new Function('resolveClientContext', 'makeHighLevelRequest', 'createSuccessResult', 'createErrorResult', 'setTimeout', js + '; return handler;')(
    async () => ({ locationId: 'location-fixture' }), fetchPage,
    data => ({ isError: false, data }), message => ({ isError: true, message }), callback => callback());
}
const first = Array.from({ length: 100 }, (_, i) => ({ id: 'message-' + i }));
test('uses the provider lastMessageId cursor and returns112 distinct messages', async () => {
  const calls = [];
  const run = handler(async (_context, options) => {
    calls.push(options.queryParams);
    if (calls.length === 1) return { messages: { messages: first, lastMessageId: 'message-99', nextPage: true } };
    assert.equal(options.queryParams.lastMessageId, 'message-99');
    assert.equal(options.queryParams.startAfter, undefined);
    return { messages: { messages: Array.from({ length: 12 }, (_, i) => ({ id: 'message-' + (100 + i) })), nextPage: false } };
  });
  const result = await run({ conversationId: 'conversation-fixture' }, {});
  assert.equal(result.isError, false);
  assert.equal(result.data.messages.length, 112);
  assert.equal(new Set(result.data.messages.map(x => x.id)).size, 112);
  assert.equal(calls.length, 2);
});
test('refuses a repeated page instead of reporting duplicate message history', async () => {
  const run = handler(async () => ({ messages: { messages: first, lastMessageId: 'message-99', nextPage: true } }));
  const result = await run({ conversationId: 'conversation-fixture' }, {});
  assert.equal(result.isError, true);
  assert.match(result.message, /repeated a message page/);
});
test('honours explicit terminal-page metadata even when the page is full', async () => {
  let calls = 0;
  const run = handler(async () => { calls++; return { messages: { messages: first, lastMessageId: 'message-99', nextPage: false } }; });
  const result = await run({ conversationId: 'conversation-fixture' }, {});
  assert.equal(result.isError, false);
  assert.equal(result.data.messages.length, 100);
  assert.equal(calls, 1);
});

test('continues a short page when the provider explicitly says more exists', async () => {
  let calls = 0;
  const run = handler(async (_context, options) => {
    calls++;
    if (calls === 1) return { messages: { messages: [{ id: 'message-a' }], lastMessageId: 'message-a', nextPage: true } };
    assert.equal(options.queryParams.lastMessageId, 'message-a');
    return { messages: { messages: [{ id: 'message-b' }], nextPage: false } };
  });
  const result = await run({ conversationId: 'conversation-fixture' }, {});
  assert.equal(result.isError, false);
  assert.equal(result.data.messages.length, 2);
  assert.equal(calls, 2);
});

test('fails explicitly when the page budget ends before provider completion', async () => {
  let calls = 0;
  const run = handler(async () => {
    const id = 'message-' + calls++;
    return { messages: { messages: [{ id }], lastMessageId: id, nextPage: true } };
  });
  const result = await run({ conversationId: 'conversation-fixture' }, {});
  assert.equal(result.isError, true);
  assert.match(result.message, /page limit reached/);
  assert.equal(calls, 1000);
});
