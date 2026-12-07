# Agent Barn OpenAI bridge

Expose an existing Agent Barn Cloud assistant through `GET /v1/models` and
`POST /v1/chat/completions`. The server binds to `127.0.0.1:8765`.

## Run

Requires Node.js 22 or newer, a running Agent Barn assistant, and a Full Personal
API Key from **Account → Personal API keys**. Use a separate random secret for
clients of this bridge.

```sh
npm ci
umask 077
cp -n .env.example .env
chmod 600 .env
```

Set `AGENTBARN_API_KEY` and `BRIDGE_API_KEY` in `.env`, then run `npm start`.
If the key can see more than one organization or the organization has more than
one assistant, provide the corresponding `AGENTBARN_ORGANIZATION_ID` and
`AGENTBARN_AGENT_ID` in `.env`. The upstream is Agent Barn Cloud at
`https://cloud.agentbarn.dev/api/v1`.

In an OpenAI-compatible client, set:

| Field | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:8765/v1` |
| API key | Your `BRIDGE_API_KEY` |
| Model | `agentbarn-arlo`, or the value of `AGENTBARN_MODEL_ID` |

The base URL is reachable by clients running on the same machine. A client
running inside Docker or on another host uses a different network namespace.

## Tool calls

Send the request below to `POST /v1/chat/completions` with
`Authorization: Bearer <BRIDGE_API_KEY>` and `Content-Type: application/json`.

```json
{
  "model": "agentbarn-arlo",
  "messages": [{"role": "user", "content": "Look up invoice 42 and tell me its status."}],
  "tools": [{
    "type": "function",
    "function": {
      "name": "lookup_invoice",
      "description": "Return the status of an invoice by ID.",
      "parameters": {
        "type": "object",
        "properties": {"id": {"type": "integer"}},
        "required": ["id"],
        "additionalProperties": false
      }
    }
  }],
  "tool_choice": "required"
}
```

1. Read `choices[0].message.tool_calls` when `finish_reason` is `tool_calls`.
2. Run the registered function in your client after applying its normal
   authorization checks. Parse `function.arguments` as JSON.
3. Send a second completion request, including the original history, the
   returned assistant message, and one `role: "tool"` message per call. Match
   each result to its `tool_call_id` and encode its content as text. Use
   `tool_choice: "auto"` to allow follow-up calls, or `"none"` to finish.

The adapter supports `auto`, `none`, `required`, forced function names, and
`parallel_tool_calls: false`. It checks returned tool names and arguments
against the declared JSON Schema, and returns an HTTP 502 for malformed
tool output. Client function code executes in the client. With plain chat,
the assistant can still use the tools configured in its Agent Barn account.

## Compatibility

Agent Barn Web Chat accepts text. The bridge encodes the tool protocol in that
text, validates the assistant's response, and repackages it into OpenAI
Chat Completions format. Each completion uses a fresh upstream thread and
replays the supplied conversation, so include all relevant history. Calls
consume the assistant's existing Agent Barn usage allowance.

SSE clients receive compatible chunks and `[DONE]` after the upstream reply
is complete. Token-by-token streaming, per-request token usage, multimodal
input, model switching, and per-request generation settings are unavailable
through this adapter. Requests are limited to `n=1` and Agent Barn's
20,000-character message limit after encoding.

Run `npm test` to verify the HTTP contract and full tool loop with a local
Agent Barn stub. A Cloud smoke test additionally verified a forced function
call, execution of a local lookup, and an SSE reply using the exact result.

## Connect New API

Build the image with `docker build -t agentbarn2api .`. On a Docker-hosted
New API installation, place the bridge on the same private Docker network.
Mount the configured environment file read-only at
`/run/secrets/agentbarn-bridge.env`, readable by the container's `node` user
(UID 1000). The container listens on port 8765 on its private network. Keep the
port unpublished on the host.

In New API, add an OpenAI channel with the following values:

| Field | Value |
| --- | --- |
| Base URL | `http://agentbarn2api:8765` when the container is named `agentbarn2api` |
| Upstream key | `BRIDGE_API_KEY` |
| Model | `agentbarn-arlo`, or the configured `AGENTBARN_MODEL_ID` |
| Groups | The intended New API group, for example `vip` |

Send client requests to New API's `/v1/chat/completions` with a New API token
that belongs to the channel's group. The client executes the function and
sends the tool result back through the same New API endpoint.
