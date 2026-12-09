# Driving Toka with curl

Copy-paste commands for every route, for testing by hand. To run all of them and check the answers in
one go, use `pnpm test:flow` (or `pnpm test:pair` with a teammate); see [testing.md](testing.md).

They assume test mode on one computer:

```bash
pnpm dev:mock   # fake Anthropic server on :9000
pnpm dev        # Toka on :8787, with UPSTREAM_URL=http://localhost:9000 and TOKA_ADMIN_TOKEN set in .env
```

Set these in your shell first, from the repo root. Use made-up keys only: in test mode Toka accepts
Anthropic keys starting `mock-` and refuses anything else.

```bash
TOKA=http://localhost:8787
MOCK=http://localhost:9000
TOKA_ADMIN_TOKEN=$(grep '^TOKA_ADMIN_TOKEN=' .env | cut -d= -f2-)   # or paste the value from .env
ADMIN="Authorization: Bearer $TOKA_ADMIN_TOKEN"
```

Slack IDs below (`USEAN`, `UJACKY`) are placeholders. Use real member IDs from your workspace
(profile → ⋯ → Copy member ID) if you want the Slack DMs to arrive.

## 1. Join (setup page)

Get a one-time setup link. In Slack that's `/toka join`; with the admin API (add `"rejoin":true`
for someone who has already joined, to change their settings; without it that's a 409):

```bash
curl -s -X POST $TOKA/admin/join-codes -H "$ADMIN" -H 'content-type: application/json' \
  -d '{"slackId":"USEAN"}'
# {"url":"http://localhost:8787/join/<code>"}
CODE=<code>
```

Open the form (HTML). The link works for 15 minutes:

```bash
curl -s $TOKA/join/$CODE
```

Submit it. The POST must use the same code, and burns it. Fields:

| Field | Meaning |
| --- | --- |
| `anthropic_key` | Optional. Blank: keep the current key (or join borrow-only). |
| `monthly_limit` | Tokens per month, e.g. `100000` or `2,000,000`. Needed with a key. |
| `remove_key=1` | Remove the stored Anthropic key (when changing settings). |
| `new_toka_key=1` | Issue a new Toka key; the old one stops working (when changing settings). |

```bash
# Sean lends: joins with a key and a 100k limit
curl -s -X POST $TOKA/join/$CODE --data-urlencode anthropic_key=mock-sean --data-urlencode monthly_limit=100000 \
  | grep -o 'toka_[0-9a-f]*' | head -1
```

The reply page shows the Toka key once. Save it:

```bash
SEAN_KEY=toka_...
```

Do the same for Jacky with `mock-jacky` and `monthly_limit=10000`, and save `JACKY_KEY=toka_...`.
Opening or posting the same link again shows "This link has expired". A real-looking key is refused
in test mode, and the form keeps what was typed.

## 2. Data plane: `POST /v1/messages`

Toka takes the Toka key from `x-api-key` or `Authorization: Bearer`, swaps in the payer's Anthropic
key and forwards the request. The fake server replies `Paid by <key>`, so you can see who paid.

Non-streaming, with `x-api-key`:

```bash
curl -s $TOKA/v1/messages -H "x-api-key: $JACKY_KEY" -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}'
```

Streaming, with `Authorization: Bearer` (what Claude Code sends):

```bash
curl -sN $TOKA/v1/messages -H "Authorization: Bearer $JACKY_KEY" -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

Choose the usage the fake server reports with a tag in the latest user message. Counted tokens are
input + output + cache_write + cache_read / 20:

```bash
curl -s $TOKA/v1/messages -H "x-api-key: $JACKY_KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"[mock input=4000 output=500 cache_read=40000]"}]}'
# counts 4000 + 500 + 2000 = 6500
```

Upstream errors pass through unchanged and count nothing:

```bash
curl -si $TOKA/v1/messages -H "x-api-key: $JACKY_KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"[mock error=429]"}]}'
# HTTP/1.1 429, retry-after: 1, {"type":"error","error":{"type":"rate_limit_error",...}}
```

Wrong or missing Toka key, 401:

```bash
curl -si $TOKA/v1/messages -H 'x-api-key: toka_not_a_real_key' -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}'
# {"type":"error","error":{"type":"authentication_error","message":"Toka: invalid Toka key. ..."}}
```

Out of tokens, 402. Use up Jacky's 10k limit, then send anything:

```bash
curl -s $TOKA/v1/messages -H "x-api-key: $JACKY_KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"[mock input=10000]"}]}'
curl -si $TOKA/v1/messages -H "x-api-key: $JACKY_KEY" -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}'
# HTTP/1.1 402, x-should-retry: false
# {"type":"error","error":{"type":"billing_error","message":"Toka: you're out of tokens. Your limit resets on Jan 1. ..."}}
```

Any other path gets a 404 in Anthropic's error format (Claude Code falls back without `count_tokens`):

```bash
curl -si -X POST $TOKA/v1/messages/count_tokens -H "x-api-key: $JACKY_KEY" -d '{}'
curl -si $TOKA/v1/models -H "x-api-key: $JACKY_KEY"
# 404 {"type":"error","error":{"type":"not_found_error",...}}
```

## 3. Control plane: the admin API

Only in test mode, and only when `TOKA_ADMIN_TOKEN` is set. Otherwise every `/admin` path is a 404.
A missing or wrong token gets 401. Loans go through the same workflow as Slack: the same checks, and
the same DMs to the lender and borrower. Responses never contain keys or key hashes.

| Route | Does |
| --- | --- |
| `POST /admin/join-codes {"slackId"}` | One-time setup link, like `/toka join` |
| `GET /admin/status/<slackId>` | Limit, used, lent out, left, reset time, live loans, like `/toka status` |
| `GET /admin/usage?slackId=&limit=` | Latest usage rows where the person asked or paid (default 50, max 500) |
| `POST /admin/loans {"lender","borrower","tokens","duration"?}` | Pending loan, like `/toka borrow`; the lender gets the Approve DM |
| `POST /admin/loans/<id>/approve` | Approve as the lender, like the Approve button |
| `POST /admin/loans/<id>/deny` | Deny as the lender |
| `POST /admin/loans/<id>/end` | End the loan as the lender |

Errors are `{"error":"..."}` with the same text Slack would show: 400 for bad input, 404 for an
unknown loan, 409 when the action can't go ahead (already decided, lender doesn't have enough left).

Status:

```bash
curl -s $TOKA/admin/status/UJACKY -H "$ADMIN"
# {"slackId":"UJACKY","joined":true,"limit":10000,"used":10000,"lentOut":0,"left":0,
#  "resetsAt":"2027-01-01T00:00:00.000Z","lent":[],"borrowed":[]}
```

Usage:

```bash
curl -s "$TOKA/admin/usage?slackId=UJACKY&limit=10" -H "$ADMIN"
# {"slackId":"UJACKY","usage":[{"at":"...","requester":"UJACKY","payer":"UJACKY","loanId":null,
#  "model":"claude-haiku-5-5","input":10000,"output":0,"cacheWrite":0,"cacheRead":0,"counted":10000}, ...]}
```

Borrow, then approve, deny or end. `tokens` takes `50k`, `2m` or `50000`; `duration` takes `12h`,
`3d` or `1w` and defaults to 3 days:

```bash
curl -s -X POST $TOKA/admin/loans -H "$ADMIN" -H 'content-type: application/json' \
  -d '{"lender":"USEAN","borrower":"UJACKY","tokens":"50k"}'
# {"loan":{"id":"g_...","lender":"USEAN","borrower":"UJACKY","tokens":50000,"durationSec":259200,
#  "createdAt":"...","expiresAt":"...","status":"pending"}}
LOAN=g_...

curl -s -X POST $TOKA/admin/loans/$LOAN/approve -H "$ADMIN"   # status "active"; Jacky's next request is paid by mock-sean
curl -s -X POST $TOKA/admin/loans/$LOAN/deny -H "$ADMIN"      # only while pending
curl -s -X POST $TOKA/admin/loans/$LOAN/end -H "$ADMIN"       # status "revoked"
```

Asking for more than the lender has left is refused at approval, like the button. Sean's limit is
100k, so 200k never fits:

```bash
curl -s -X POST $TOKA/admin/loans -H "$ADMIN" -H 'content-type: application/json' \
  -d '{"lender":"USEAN","borrower":"UJACKY","tokens":"200k"}'
curl -s -X POST $TOKA/admin/loans/<id>/approve -H "$ADMIN"
# 409 {"error":"You only have <N> left this month. Use Edit to lend less."}
# <N> is what Sean has left at that point: 100k minus his own usage and what he has lent out
```

## 4. Fake server admin

These go straight to the fake server, not through Toka. See
[services/mock-llm/README.md](../services/mock-llm/README.md) for the details.

```bash
# Set rate limits: replaces the whole config and clears the counters
curl -s -X PUT $MOCK/admin/rate-limits -H 'content-type: application/json' \
  -d '{"global":{"requests":50,"inputTokens":20000},"keys":{"mock-sean":{"requests":2}}}'

curl -s $MOCK/admin/rate-limits     # current limits
curl -s $MOCK/admin/requests        # last 200 requests: which key paid, model, status (no content)
curl -s -X POST $MOCK/admin/reset   # clear limits, counters and the request log
```

Over a limit, the fake server returns 429 `rate_limit_error` with `retry-after`, and Toka passes it
through to the caller without counting anything.
