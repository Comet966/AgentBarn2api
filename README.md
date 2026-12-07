# AgentBarn2api

将正在运行的 Agent Barn Cloud 助手接入 OpenAI 兼容客户端或 New API。支持文本对话、SSE 响应，以及完整的 `tools` → `tool_calls` → `role: tool` 函数调用流程。

AgentBarn2api is an OpenAI Chat Completions adapter for an existing Agent Barn Cloud assistant. It supports text chat, SSE responses, and client-side function calling.

## 快速开始

需要 Node.js 22+、一个正在运行的 Agent Barn Cloud 助手，以及在 Agent Barn **Account → Personal API keys** 创建的 **Full** 权限个人 API Key。

```sh
git clone https://github.com/Comet966/AgentBarn2api.git
cd AgentBarn2api
npm ci
umask 077
cp -n .env.example .env
chmod 600 .env
```

在 `.env` 中填写 `AGENTBARN_API_KEY` 和 `BRIDGE_API_KEY`。后者是给适配器客户端使用的独立随机密钥，可以用 `openssl rand -hex 32` 在本机生成。然后运行 `npm start`。

| 配置项 | 用途 |
| --- | --- |
| `AGENTBARN_API_KEY` | Agent Barn 的 Full Personal API Key，只由适配器持有 |
| `BRIDGE_API_KEY` | 客户端或 New API 访问适配器时使用的独立密钥 |
| `AGENTBARN_ORGANIZATION_ID` | 个人 Key 可访问多个组织时，用它指定目标组织 |
| `AGENTBARN_AGENT_ID` | 目标组织有多个助手时，用它指定要调用的助手 |
| `AGENTBARN_MODEL_ID` | 对外公开的模型别名，默认 `agentbarn-arlo` |
| `HOST` / `PORT` | 监听地址和端口，本机运行默认 `127.0.0.1:8765` |

客户端的 Base URL 填 `http://127.0.0.1:8765/v1`，模型填 `agentbarn-arlo`，API Key 填你设置的 `BRIDGE_API_KEY`。可先访问 `/healthz` 查看进程是否在运行，再用带 Bearer 凭据的 `GET /v1/models` 检查模型名。上游账户与助手状态会在实际对话时校验。

## 接入 New API

如果 New API 运行在 Docker 中，把适配器接入它所在的**私有 Docker 网络**，不需要向宿主机发布端口。先构建镜像：

```sh
docker build -t agentbarn2api .
```

把配置文件放在仓库之外，让容器用户 UID 1000 能读取该文件，再按下面的示例启动。将网络名和配置文件路径替换为自己的值。

```sh
docker run -d --name agentbarn2api \
  --network YOUR_NEW_API_NETWORK --restart unless-stopped \
  --mount type=bind,source=/path/to/agentbarn-bridge.env,target=/run/secrets/agentbarn-bridge.env,readonly \
  agentbarn2api
```

在 New API 中创建 **OpenAI** 渠道：

| 字段 | 值 |
| --- | --- |
| API 地址 | `http://agentbarn2api:8765`，末尾不加 `/v1` |
| API 密钥 | 适配器的 `BRIDGE_API_KEY` |
| 模型 | `agentbarn-arlo`，或你配置的模型别名 |
| 分组 | 需要访问的指定分组，例如 `vip` |
| 模型定价 | 按你的站点策略设置该模型别名的定价 |

客户端改用自己 New API 实例的 `/v1` 和具有该分组权限的 **New API 令牌**。工具调用可以通过标准 OpenAI 渠道转发。适配器继续使用 Agent Barn 账号的推理额度，New API 的定价由站点单独管理。

## 完整的工具调用示例

下面的 Node.js 示例先请求助手调用一个函数，再在本机执行函数，最后把结果传回助手。它可以通过适配器直连，也可以通过 New API 执行。将代码保存为 `tool-demo.mjs`。运行前，在本机环境中提供 `CLIENT_API_KEY`。通过 New API 测试时，还要设置 `CLIENT_BASE_URL` 为该实例的 `/v1` 地址。

```js
const base = (process.env.CLIENT_BASE_URL ?? 'http://127.0.0.1:8765/v1')
  .replace(/\/$/, '');
const key = process.env.CLIENT_API_KEY;
if (!key) throw new Error('Set CLIENT_API_KEY first.');

const tools = [{
  type: 'function',
  function: {
    name: 'lookup_status',
    description: 'Look up the current status for an item ID.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'integer', enum: [42] } },
      required: ['id'],
      additionalProperties: false,
    },
  },
}];

async function complete(messages, toolChoice) {
  const response = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.CLIENT_MODEL ?? 'agentbarn-arlo',
      messages,
      tools,
      tool_choice: toolChoice,
      parallel_tool_calls: false,
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? 'HTTP ' + response.status);
  return result.choices[0];
}

const history = [
  { role: 'user', content: 'Use lookup_status for item 42, then report its status.' },
];
const first = await complete(history, {
  type: 'function',
  function: { name: 'lookup_status' },
});
const calls = first.message.tool_calls;
if (first.finish_reason !== 'tool_calls' || calls?.length !== 1) {
  throw new Error('Expected one tool call.');
}
const [call] = calls;
const { id } = JSON.parse(call.function.arguments);
if (call.function.name !== 'lookup_status' || id !== 42) {
  throw new Error('Unexpected function or arguments.');
}

const status = new Map([[42, 'ready-for-pickup']]).get(id);
const final = await complete([
  ...history,
  first.message,
  {
    role: 'tool',
    tool_call_id: call.id,
    content: JSON.stringify({ status }),
  },
], 'none');
console.log(final.message.content);
```

```sh
node tool-demo.mjs
```

函数由客户端执行。适配器校验助手返回的函数名和 JSON Schema 参数，真实工具的权限校验和副作用仍由客户端负责。

## 兼容范围

- `GET /healthz`、`GET /v1/models`、`POST /v1/chat/completions`
- 支持 `tool_choice` 的 `auto`、`none`、`required` 和指定函数模式，支持限制单轮只调用一个工具
- `stream: true` 返回 OpenAI 格式 SSE。适配器在收到完整的 Agent Barn 回复后才发送内容块和 `[DONE]`
- 每次 completion 使用独立的上游线程，并重放客户端提交的历史。请在请求中包含相关历史，编码后上限为 20,000 字符
- 工具请求通过 Agent Barn Web Chat 的文本协议传递。上游返回不合规时，适配器会返回 `502 invalid_tool_response`。仅支持文本输入和 `n=1`，目前没有逐 token 转发、精确的单次 token 用量、运行时切换底层模型或透传生成参数

`npm test` 覆盖鉴权、模型列表、两轮工具调用、SSE 以及非法工具参数。另已通过真实 Agent Barn Cloud 和 New API 网关分别验证两轮调用。

## 凭据与项目文档

请在部署环境里保存凭据，不要把 `.env`、Token、Cookie 或服务日志提交到 Git。公开提交中只使用占位配置。Agent Barn 的个人 API Key 继承账号权限，请使用独立的部署密钥并控制其访问范围。

- [Agent Barn Product API 文档](https://www.agentbarn.dev/guides/develop/api#web-chat-product-api-routes)
- [OpenAI 函数调用文档](https://developers.openai.com/api/docs/guides/function-calling)
