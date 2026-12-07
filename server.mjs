import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeError, translateReply, translateRequest } from './protocol.mjs';
import { createAgentBarn } from './upstream.mjs';

const bodyLimit = 256 * 1024;
const hash = (value) => createHash('sha256').update(value).digest();

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > bodyLimit) {
      req.resume();
      throw new BridgeError(413, 'request_too_large', 'Request body exceeds 256 KiB.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BridgeError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function answer(res, { content, toolCalls }, metadata, stream, includeUsage) {
  const finish = toolCalls.length ? 'tool_calls' : 'stop';
  if (!stream) {
    const message = { role: 'assistant', content };
    if (toolCalls.length) message.tool_calls = toolCalls;
    json(res, 200, { object: 'chat.completion', ...metadata, choices: [{ index: 0, message, finish_reason: finish }] });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  const emit = (delta, finishReason = null) => {
    const chunk = {
      object: 'chat.completion.chunk', ...metadata,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (includeUsage) chunk.usage = null;
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  };
  emit({ role: 'assistant' });
  if (toolCalls.length) emit({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) });
  else emit({ content });
  emit({}, finish);
  res.end('data: [DONE]\n\n');
}

export function createBridge({ bridgeKey, agentBarn, model = 'agentbarn-arlo', timeoutMs = 105000, maxConcurrent = 4 }) {
  if (!bridgeKey) throw new Error('BRIDGE_API_KEY is required.');
  const keyHash = hash(bridgeKey);
  let active = 0;
  return createServer(async (req, res) => {
    const path = req.url?.split('?')[0];
    if (req.method === 'GET' && path === '/healthz') {
      json(res, 200, { status: 'ok' });
      return;
    }

    const provided = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!provided || !timingSafeEqual(hash(provided), keyHash)) {
      json(res, 401, { error: { message: 'Invalid bridge API key.', type: 'invalid_request_error', code: 'invalid_api_key' } });
      return;
    }
    if (req.method === 'GET' && path === '/v1/models') {
      json(res, 200, { object: 'list', data: [{ id: model, object: 'model', created: 0, owned_by: 'agentbarn-bridge' }] });
      return;
    }
    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      json(res, 404, { error: { message: 'Endpoint not found.', type: 'invalid_request_error', code: 'not_found' } });
      return;
    }
    if (active >= maxConcurrent) {
      json(res, 429, { error: { message: 'Bridge is busy.', type: 'rate_limit_error', code: 'bridge_busy' } });
      return;
    }

    active += 1;
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([disconnected.signal, deadline]);
    try {
      const body = await readBody(req);
      const plan = translateRequest(body, model);
      const text = await agentBarn.complete(plan.prompt, signal);
      const result = translateReply(text, plan);
      answer(res, result, {
        id: 'chatcmpl-' + randomUUID().replaceAll('-', ''),
        created: Math.floor(Date.now() / 1000),
        model,
      }, body.stream === true, body.stream_options?.include_usage === true);
    } catch (error) {
      if (res.destroyed) return;
      const failure = deadline.aborted
        ? new BridgeError(504, 'upstream_timeout', 'Timed out waiting for the Agent Barn assistant.')
        : error instanceof BridgeError
          ? error
          : new BridgeError(500, 'internal_error', 'Unexpected bridge error.');
      const type = failure.status === 429 ? 'rate_limit_error' : failure.status >= 500 ? 'server_error' : 'invalid_request_error';
      json(res, failure.status, { error: { message: failure.message, type, code: failure.code } });
    } finally {
      active -= 1;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {
    AGENTBARN_API_KEY: apiKey, BRIDGE_API_KEY: bridgeKey,
    AGENTBARN_ORGANIZATION_ID: organizationId, AGENTBARN_AGENT_ID: agentId,
    AGENTBARN_MODEL_ID: model, HOST = '127.0.0.1', PORT = '8765',
  } = process.env;
  if (!apiKey || !bridgeKey || apiKey === bridgeKey) {
    throw new Error('Set distinct AGENTBARN_API_KEY and BRIDGE_API_KEY values.');
  }
  const port = Number(PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
  const server = createBridge({ bridgeKey, model, agentBarn: createAgentBarn({ apiKey, organizationId, agentId }) });
  server.listen(port, HOST, () => console.log('Agent Barn bridge listening on ' + HOST + ':' + port));
}
