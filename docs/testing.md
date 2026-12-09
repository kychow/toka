# Testing Toka

Three ways to try the whole flow, from quickest to most real. All of them use test mode: the fake
Anthropic server and made-up `mock-` keys, so nothing costs money.

## Before you start

On the computer that runs Toka (the "Toka computer"):

1. Set up `.env` as in the README, with `UPSTREAM_URL=http://localhost:9000` and a
   `TOKA_ADMIN_TOKEN` of at least 16 characters (`openssl rand -hex 16`).
2. Start everything:

   ```bash
   pnpm dev:all
   ```

3. Get Slack member IDs: in Slack, open a profile → ⋯ → **Copy member ID** (`U0...`). Put them
   in `.env` so you don't have to type them every time:

   ```bash
   FLOW_LENDER=U0YOURTEAMMATE
   FLOW_BORROWER=U0YOU
   ```

## 1. On your own: `pnpm test:flow`

Runs every step of [curl.md](curl.md) and checks each answer, in about two seconds:

```bash
pnpm test:flow --lender U0YOU
```

You're the lender. The borrower is a made-up ID (`UTOKAFLOW`) unless you pass `--borrower`. The
script presses Approve and Deny for you through the admin API, so in Slack you'll see two loan
requests: one approved, one denied.

What it checks, in order: join through the setup page (one-time link, real keys refused), own-key
requests (streaming and not), token counting, upstream errors passing through, 401/404/402, borrowing
and approval, the lender's key paying, the capacity check, fake-server rate limits, and ending the loan.

It prints ✓ per check, stops at the first ✗ with what it got, and exits non-zero. Run it as often
as you like: each run resets both people to a fresh limit and ends their earlier loans.

## 2. With a teammate: `pnpm test:pair`

The same run, except your teammate presses **Approve** in Slack. You borrow, they lend.

```bash
pnpm test:pair --lender U0YOURTEAMMATE --borrower U0YOU
```

Your teammate only needs Slack, nothing on their computer. When the script gets to step 3 it
prints:

```
👉 Teammate (U0YOURTEAMMATE): open Slack. Toka sent you a DM asking to lend 50k tokens.
   Press Approve (or Edit to change the amount, then approve).
   Waiting…
```

Once they press it, the script carries on. At the end:

- you see "lent you 50k tokens" and then "ended your loan" from Toka
- your teammate's request DM shows it was approved

Swap `--lender` and `--borrower` to switch roles. Both of you get a `mock-` key saved in Toka's test
database (`mock-lender` / `mock-borrower`), replacing any you entered before.

## 3. By hand, in Slack and Claude Code

The real experience, with no admin API. Your teammate needs to reach the Toka computer: set
`PUBLIC_URL` in `.env` to an address they can open (for example over Tailscale,
`http://toka-computer:8787`) and restart.

| Step | You (borrower) | Teammate (lender) |
| --- | --- | --- |
| 1 | `/toka join`, open the link, key `mock-you`, limit `10000`, Join | `/toka join`, open the link, key `mock-teammate`, limit `100000`, Join |
| 2 | Put the Claude Code settings from the setup page in `~/.claude/settings.json` | Skip: lending doesn't need Claude Code |
| 3 | `claude -p "say hi"` → `Paid by mock-you` | |
| 4 | `claude -p "[mock input=20000] hi"`, then `claude -p "hi"` → "you're out of tokens" | |
| 5 | `/toka borrow @teammate 50k` | Gets a DM → **Approve** |
| 6 | Gets "lent you 50k tokens"; `claude -p "hi"` → `Paid by mock-teammate` | |
| 7 | `/toka status` shows the loan | `/toka status` → **End loan** |
| 8 | Gets "ended your loan"; `claude -p "hi"` → out of tokens again | |

Remove the two `env` lines from `~/.claude/settings.json` afterwards to go back to your own Claude
subscription.

## Automated tests

`pnpm test` runs everything, including `e2e/test/flow.test.ts`, which runs the same script as
`test:flow` and `test:pair` against an in-process stack with a fake Slack API.
