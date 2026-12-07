import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError } from './protocol.mjs';

export const cloudEndpoint = 'https://cloud.agentbarn.dev/api/v1';

export function createAgentBarn({ apiKey, organizationId, agentId, baseUrl = cloudEndpoint, pollInterval = 1100 }) {
  const headers = { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' };
  async function request(path, signal, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await fetch(baseUrl + path, {
        method, redirect: 'error', signal, headers: { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new BridgeError(502, 'upstream_unreachable', 'Agent Barn could not be reached.');
    }
    if (response.status === 429) throw new BridgeError(429, 'upstream_rate_limit', 'Agent Barn rate limited the request.');
    if (!response.ok) {
      throw new BridgeError(502, 'upstream_error', 'Agent Barn returned HTTP ' + response.status + '. Check the key, permissions, Agent status and trial balance.');
    }
    try {
      return await response.json();
    } catch (error) {
      if (signal.aborted) throw error;
      throw new BridgeError(502, 'upstream_error', 'Agent Barn returned an invalid response.');
    }
  }

  async function resolve(signal) {
    const context = await request('/auth/context', signal);
    if (context.api_key_access_mode?.toLowerCase() !== 'full') {
      throw new BridgeError(502, 'upstream_key_permissions', 'A Full Agent Barn Personal API Key is required.');
    }
    const ids = (context.organizations ?? []).map((org) => org.organization_id ?? org.id);
    const org = organizationId ?? (ids.length === 1 ? ids[0] : undefined);
    if (!org || !ids.includes(org)) {
      throw new BridgeError(502, 'upstream_organization', 'Set AGENTBARN_ORGANIZATION_ID to an organization visible to the key.');
    }
    const route = '/organizations/' + encodeURIComponent(org) + '/agents';
    let agent;
    if (agentId) {
      agent = await request(route + '/' + encodeURIComponent(agentId), signal);
    } else {
      const result = await request(route + '?page_size=2', signal);
      if (result.items?.length !== 1) {
        throw new BridgeError(502, 'upstream_agent', 'Set AGENTBARN_AGENT_ID to the Agent to use.');
      }
      [agent] = result.items;
    }
    if (agent.status !== 'RUNNING') throw new BridgeError(503, 'upstream_agent_stopped', 'The Agent Barn assistant is not running.');
    return { agent, path: route + '/' + encodeURIComponent(agent.id) + '/web-chat' };
  }

  async function complete(prompt, signal) {
    const { path } = await resolve(signal);
    const threadId = 'openai-' + randomUUID();
    const accepted = await request(path + '/messages', signal, { method: 'POST', body: { text: prompt, thread_id: threadId } });
    const search = '/messages?' + new URLSearchParams({ thread_id: threadId });
    while (!signal.aborted) {
      const history = await request(path + search, signal);
      if (!Array.isArray(history)) throw new BridgeError(502, 'upstream_error', 'Agent Barn returned invalid Web Chat history.');
      const newReply = [...history].reverse().find((item) => item.direction === 'OUTBOUND' && typeof item.content === 'string' && item.content.trim());
      const inbound = history.find((item) => item.id === accepted.id);
      if (history.some((item) => item.approval)) {
        throw new BridgeError(409, 'upstream_approval_required', 'The Agent requested an approval in Agent Barn Web Chat.');
      }
      if (['FAILED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(inbound?.delivery_status)) {
        throw new BridgeError(502, 'upstream_delivery_failed', 'The Agent Barn Web Chat delivery failed.');
      }
      if (newReply && inbound?.delivery_status === 'SUCCEEDED') return newReply.content;
      await delay(pollInterval, undefined, { signal });
    }
    signal.throwIfAborted();
  }

  return { complete, resolve };
}
