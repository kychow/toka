# @tokenshare/mock-llm

A fake Anthropic API for tests and local runs. It never calls Anthropic and needs no real key.

```bash
pnpm dev:mock                 # from the repo root; listens on PORT or 9000
```

```ts
import { startMockLlm } from '@tokenshare/mock-llm';
const mock = await startMockLlm();   // random port; startMockLlm({ port: 9000 }) for a fixed one
// mock.url = 'http://127.0.0.1:<port>'
await mock.close();
```

It listens on `127.0.0.1` only.

## API endpoints

| Endpoint | Behaviour |
| --- | --- |
| `POST /v1/messages` | Anthropic Messages API, streaming (`"stream": true`, SSE) and non-streaming. The query string is ignored. Needs `x-api-key`, else 401. |
| `GET /v1/models` | 200 with a model list for any `x-api-key` starting `mock-`, else 401. |
| anything else | 404 `not_found_error`. |

Every reply carries a `request-id` header. The reply text is always `Paid by <x-api-key>`, and `model` echoes the request.

Streaming sends `message_start` (usage with `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens` and `output_tokens: 1`), `content_block_start`, `ping`, two `content_block_delta` text chunks, `content_block_stop`, `message_delta` (cumulative usage: the same input and cache counts as `message_start`, plus the final `output_tokens`) and `message_stop`, about 15 ms apart.

## Tags

A tag in the **latest user message** sets the reported usage. Tags in older messages are ignored, because Claude Code resends them. The content can be a string or an array of content blocks; only `text` blocks are read.

```
[mock input=4000 output=500 cache_write=0 cache_read=40000]
[mock error=429]
```

- Numbers left out are 0. With no tag, usage is 100 input and 100 output.
- `error=<status>` returns that status with an Anthropic error body. 429 adds `retry-after: 1`. Statuses outside 400–599 are ignored.
- Request bodies over 32 MB get 413 `request_too_large`.

| Status | `error.type` |
| --- | --- |
| 400 | `invalid_request_error` |
| 401 | `authentication_error` |
| 402 | `billing_error` |
| 403 | `permission_error` |
| 404 | `not_found_error` |
| 413 | `request_too_large` |
| 429 | `rate_limit_error` |
| 500 | `api_error` |
| 529 | `overloaded_error` |
| other 5xx / 4xx | `api_error` / `invalid_request_error` |

```bash
curl -s localhost:9000/v1/messages -H 'x-api-key: mock-alice' -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-5","max_tokens":100,"messages":[{"role":"user","content":"hi [mock input=4000 output=500]"}]}'

curl -sN localhost:9000/v1/messages -H 'x-api-key: mock-alice' -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-5","max_tokens":100,"stream":true,"messages":[{"role":"user","content":"[mock error=529]"}]}'
```

## Admin API

Admin routes need no key.

### `GET /admin/rate-limits`, `PUT /admin/rate-limits`, `POST /admin/rate-limits`

Limits are per minute, over a sliding 60-second window. `PUT` and `POST` both **replace** the whole config, **clear the usage counters**, and return the config. Every field is optional; a missing field means no limit.

```json
{
  "global": { "requests": 50, "inputTokens": 20000, "outputTokens": 4000 },
  "keys": { "mock-alice": { "requests": 2 } }
}
```

- `global` counts all requests; `keys.<api key>` counts only that key's. Both apply.
- Input tokens are `input + cache_write` from the tag (cache reads don't count, like Anthropic). Output tokens are the tag's `output`.
- A request is refused if it would push requests or input tokens over a limit, or if output tokens already reached the limit. Refused requests aren't counted.
- Refusal: 429 `rate_limit_error` with `retry-after` and the headers below. `retry-after` is the number of seconds until enough of the window's entries expire for this request to fit, taking the latest such time across the scopes that refused.
- A request whose input tokens alone exceed an input token limit gets 413 `request_too_large` with no `retry-after`, because waiting won't help.
- While any limit is set, every `/v1/messages` reply carries, for each limited kind, `anthropic-ratelimit-{requests,input-tokens,output-tokens}-{limit,remaining,reset}`. `reset` is an RFC 3339 time. When both scopes limit a kind, the one with less remaining is shown.
- Invalid bodies get 400.

```bash
curl -s -X PUT localhost:9000/admin/rate-limits -H 'content-type: application/json' \
  -d '{"global":{"requests":2},"keys":{"mock-bob":{"outputTokens":1000}}}'
curl -s localhost:9000/admin/rate-limits
```

### `POST /admin/reset`

Clears limits, usage counters and the request log. Returns `{"ok":true}`.

```bash
curl -s -X POST localhost:9000/admin/reset
```

### `GET /admin/requests`

The last 200 API requests, oldest first. Message content is never kept.

```json
{
  "requests": [
    { "at": "2026-12-05T06:00:00.000Z", "method": "POST", "path": "/v1/messages",
      "apiKey": "mock-alice", "model": "claude-sonnet-4-5", "stream": true, "status": 200 }
  ]
}
```

`apiKey` and `model` are `null` when the request had none. `at` is when the request arrived.

```bash
curl -s localhost:9000/admin/requests
```
