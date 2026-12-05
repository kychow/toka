# Toka: user flow

Toka lets someone who has run out of AI tokens borrow some from a teammate, from Slack. The lender approves each loan, and the borrower never sees the lender's API key.

This doc covers what people see and do. [technical.md](technical.md) covers how it works.

In the examples, Sean lends and Jacky borrows.

## Commands

Everything starts with `/toka`.

| Command | What it does |
| --- | --- |
| `/toka` | Lists these commands |
| `/toka join` | Sends you a private setup link. Run it again to change your settings. |
| `/toka borrow @sean 50k` | Asks Sean to lend you 50k tokens for 3 days |
| `/toka borrow @sean 50k 1w` | Same, for a week. Durations can be hours (`12h`), days (`3d`) or weeks (`1w`), up to 30 days. |
| `/toka status` | Your monthly limit, what's left, and your loans, with buttons to manage them |

Amounts can be written as `50k`, `2m` or `50000`.

Toka's replies to commands are only visible to you. Anything Toka needs to tell you later comes as a direct message.

## Joining

Everyone joins once. You only need an Anthropic API key to lend or to use your own tokens. Someone who only borrows can join without one.

1. Jacky types `/toka join`.
2. Toka replies, visible only to Jacky:
   > Here's your private setup link. It works once, for the next 15 minutes: http://toka-computer:8787/join/...
3. Jacky opens the link. It only opens on the Tailscale network, so if it doesn't load, Jacky checks that Tailscale is connected.
4. Jacky fills in the setup page and sees his Toka key (below).
5. Toka sends Jacky a direct message:
   > You've joined Toka. You can borrow tokens with `/toka borrow`.

### The setup page

**Page 1: Join Toka**

```
Join Toka, Jacky

Anthropic API key (optional)
[ sk-ant-...                                           ]
Needed to lend tokens or to use your own. Create one at console.anthropic.com
under API keys. Leave this blank if you only want to borrow.

Monthly token limit
[ 2,000,000 ]
Toka stops using your key once this many tokens have been used this month,
including tokens you lend. Resets on the 1st.

[ Join ]
```

- The limit field only matters if a key is filled in.
- When Jacky presses Join, Toka checks the key with Anthropic, which costs nothing. If the key doesn't work, the page says so and keeps what Jacky typed.

**Page 2: You're in**

```
You're in

Your Toka key:  toka_8f3k...        [ Copy ]
This is the only time you'll see it. If you lose it, run /toka join and ask for a new one.

Use Toka in Claude Code
Add this to ~/.claude/settings.json, then restart Claude Code:

  {
    "env": {
      "ANTHROPIC_BASE_URL": "http://toka-computer:8787",
      "ANTHROPIC_AUTH_TOKEN": "toka_8f3k..."
    }
  }

Only lending? Skip this step. These settings make Claude Code use Toka instead
of your Claude subscription.

Check it works:  claude -p "say hi"
```

**If the link has expired or was already used**

> This link has expired. Run `/toka join` in Slack for a new one.

**Changing your settings**

If Jacky has already joined, `/toka join` opens the same page with his current settings. He can:
- replace or remove his Anthropic key
- change his monthly limit
- tick "Give me a new Toka key", which stops the old one working

If he leaves the key field blank, his current key stays.

**Test mode**

While Toka uses its fake Anthropic server, every page shows a banner:

> Test mode: replies are fake and cost nothing. Use a made-up key like `mock-jacky`, not a real one.

Real keys (`sk-ant-...`) are rejected in test mode.

## Borrowing

1. Jacky types `/toka borrow @sean 50k`.
2. Toka replies, visible only to Jacky:
   > Asked @sean to lend you 50k tokens for 3 days. I'll message you when they decide.
3. Sean gets a direct message:
   > **@jacky wants to borrow 50k tokens for 3 days.**
   > You have 1.2M tokens left this month.
   > `[ Approve ]  [ Edit ]  [ Deny ]`
   - **Edit** opens a form to change the amount and duration before approving.
   - Once Sean decides, the buttons are replaced with the outcome, so they can't be pressed twice.
4. Jacky gets a direct message:
   - Approved: "@sean lent you 50k tokens until Mon Dec 7 at 3:00 PM. Toka uses them once your own limit runs out. Nothing to set up."
   - Denied: "@sean declined your request for 50k tokens."

### When a request can't go ahead

| Situation | Who is told | Message |
| --- | --- | --- |
| Jacky hasn't joined | Jacky | Run `/toka join` first. |
| Sean hasn't joined, or has no Anthropic key | Jacky | @sean can't lend yet: they haven't added an Anthropic key to Toka. |
| Jacky asks himself | Jacky | You can't borrow from yourself. |
| Sean has less left than Jacky asked for | Sean, on pressing Approve | You only have 30k left this month. Use Edit to lend less. |
| Amount or duration over the maximum | Jacky | Loans can be at most 50M tokens and 30 days. |
| Command typed wrong | The person who typed it | What was wrong, plus an example |

## Using Claude Code

Once the settings are in, Jacky uses Claude Code as normal. For each request, Toka:
1. uses Jacky's own key while his monthly limit lasts
2. then uses a loan, starting with the one that expires first
3. stops when there's nothing left

When nothing is left, Claude Code shows:

> Toka: you're out of tokens. Your limit resets on Jan 1. To keep going, ask a teammate with `/toka borrow` in Slack.

Jacky borrows in Slack, and his next message in Claude Code works. He doesn't need to restart anything.

### What counts as a token

Claude Code resends the whole conversation with every message. Most of that is cached, which costs about 1/20 of normal input. Toka counts cached text at 1/20 of a token, so a 50k loan lasts a reasonable session. Everything else counts in full.

## Checking and managing loans

`/toka status` shows something like:

```
Your tokens this month
  Limit         2,000,000
  Used            640,000
  Lent out         50,000
  Left          1,310,000      Resets Jan 1

You lent
  @jacky   50k, 12k left, until Mon Dec 7   [ End loan ]  [ Extend ]

You borrowed
  @maya    20k, 20k left, until Wed Dec 9   [ Give back ]  [ Ask to extend ]
```

- **End loan** (lender) and **Give back** (borrower) stop the loan straight away. Unused tokens go back to the lender, and the other person gets a message.
- **Extend** (lender) and **Ask to extend** (borrower) replace the loan with a fresh one of the same size and duration, starting now. Asking sends the lender the usual approve message.
- The same view is on the Toka app's Home tab in Slack.

## Not in the prototype

- Messages when a loan is about to run out or expire. `/toka status` shows this instead.
- Usage per request or per session
- Weekly summaries, vacation auto-approve, other AI providers, billing
