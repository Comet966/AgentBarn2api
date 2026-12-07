import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { createBridge } from './server.mjs';
import { createAgentBarn } from './upstream.mjs';

const model = 'agentbarn-arlo';
const tools = [{
  type: 'function',
  function: {
    name: 'lookup',
    strict: true,
    parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
  },
}];
const user = { role: 'user', content: 'Look up item 7.' };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, getReply) {
  const threads = new Map();
  const stub = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://stub');
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer upstream-token') return send(401, {});
    if (url.pathname === '/auth/context') return send(200, { organizations: [{ id: 'org' }], api_key_access_mode: 'FULL' });
    if (url.pathname === '/organizations/org/agents') return send(200, { items: [{ id: 'arlo', status: 'RUNNING' }] });
    if (url.pathname !== '/organizations/org/agents/arlo/web-chat/messages') return send(404, {});
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { thread_id, text } = JSON.parse(Buffer.concat(chunks));
      threads.set(thread_id, { text, reads: 0 });
      return send(202, { id: 'inbound', delivery_status: 'PENDING' });
    }
    const thread = threads.get(url.searchParams.get('thread_id'));
    if (!thread) return send(404, {});
    thread.reads += 1;
    const inbound = { id: 'inbound', direction: 'INBOUND', delivery_status: thread.reads === 1 ? 'PROCESSING' : 'SUCCEEDED' };
    return send(200, thread.reads === 1
      ? [inbound]
      : [inbound, { direction: 'OUTBOUND', delivery_status: 'SUCCEEDED', content: getReply(thread.text) }]);
  });
  const baseUrl = await listen(t, stub);
  const agentBarn = createAgentBarn({ apiKey: 'upstream-token', baseUrl, pollInterval: 1 });
  const base = await listen(t, createBridge({ bridgeKey: 'client-token', agentBarn }));
  const headers = { Authorization: 'Bearer client-token', 'Content-Type': 'application/json' };
  return {
    base, threads, headers,
    request: (payload) => fetch(base + '/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify({ model, messages: [user], tools, ...payload }),
    }),
  };
}

function sse(text) {
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
}

test('serves models and returns a real client tool round trip in separate upstream threads', async (t) => {
  const { base, threads, headers, request } = await fixture(t, (prompt) => prompt.includes('computed-value')
    ? '{"content":"computed-value"}'
    : '{"tool_calls":[{"name":"lookup","arguments":{"id":7}}]}');
  assert.equal((await fetch(base + '/v1/models')).status, 401);
  assert.equal((await fetch(base + '/v1/models', { headers }).then((r) => r.json())).data[0].id, model);

  const first = await request({ tool_choice: 'required' }).then((r) => r.json());
  const { message, finish_reason } = first.choices[0];
  assert.equal(finish_reason, 'tool_calls');
  assert.equal(message.content, null);
  const [call] = message.tool_calls;
  assert.equal(call.function.name, 'lookup');
  const lookup = new Map([[7, 'computed-value']]);
  const result = lookup.get(JSON.parse(call.function.arguments).id);
  const response = await request({
    messages: [user, message, { role: 'tool', tool_call_id: call.id, content: result }],
    tool_choice: 'auto', stream: true,
  });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const frames = sse(await response.text());
  assert.equal(frames.pop(), '[DONE]');
  const choices = frames.map((frame) => JSON.parse(frame).choices[0]);
  assert.equal(choices[1].delta.content, result);
  assert.equal(choices[2].finish_reason, 'stop');
  assert.equal(threads.size, 2);
  assert.ok([...threads.values()].every((thread) => thread.reads === 2));
});

test('accepts multiple calls to the same tool and streams their indexes', async (t) => {
  const { request } = await fixture(t, () =>
    '{"tool_calls":[{"name":"lookup","arguments":{"id":7}},{"name":"lookup","arguments":{"id":8}}]}');
  const response = await request({ stream: true });
  const frames = sse(await response.text());
  const choices = frames.slice(0, -1).map((frame) => JSON.parse(frame).choices[0]);
  const calls = choices[1].delta.tool_calls;
  assert.deepEqual(calls.map((call) => call.index), [0, 1]);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.equal(choices[2].finish_reason, 'tool_calls');

  const capped = await request({ parallel_tool_calls: false });
  assert.equal(capped.status, 502);
  assert.equal((await capped.json()).error.code, 'invalid_tool_response');
});

test('rejects invalid Agent arguments and unmatched tool results', async (t) => {
  const { request, threads } = await fixture(t, () => '{"tool_calls":[{"name":"lookup","arguments":{"id":"wrong"}}]}');
  const badHistory = await request({ messages: [user, { role: 'tool', content: 'unknown result', tool_call_id: 'unmatched' }] });
  assert.equal(badHistory.status, 400);
  assert.equal(threads.size, 0);
  const badReply = await request({ tool_choice: { type: 'function', function: { name: 'lookup' } } });
  assert.equal(badReply.status, 502);
  assert.equal((await badReply.json()).error.code, 'invalid_tool_response');
});
