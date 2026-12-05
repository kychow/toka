export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const formatTokens = (n: number) => n.toLocaleString('en-US');

const STYLE = `
body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; color: #1d1c1d; }
.banner { background: #fff4ce; border: 1px solid #e8c547; padding: .75rem 1rem; border-radius: 6px; margin-bottom: 1.5rem; }
.error { background: #fde7e9; border: 1px solid #e01e5a; padding: .75rem 1rem; border-radius: 6px; }
label { display: block; font-weight: 600; margin-top: 1.25rem; }
input[type=text], input[type=password] { width: 100%; padding: .5rem; font-size: 1rem; box-sizing: border-box; }
.check { font-weight: normal; }
.hint { color: #616061; font-size: .9rem; margin: .25rem 0; }
button { margin-top: 1.5rem; padding: .5rem 1.25rem; font-size: 1rem; }
pre, code { background: #f6f6f6; border-radius: 4px; }
pre { padding: .75rem; overflow-x: auto; }
.key { font-family: ui-monospace, monospace; word-break: break-all; }
`;

export type PageOptions = { testMode: boolean };

function layout(title: string, body: string, opts: PageOptions) {
  const banner = opts.testMode
    ? '<div class="banner">Test mode: replies are fake and cost nothing. Use a made-up key like <code>mock-jacky</code>, not a real one.</div>'
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body>${banner}${body}</body></html>`;
}

export function expiredPage(opts: PageOptions) {
  return layout('Link expired', '<h1>Link expired</h1><p>This link has expired. Run <code>/toka join</code> in Slack for a new one.</p>', opts);
}

export function tooLargePage(opts: PageOptions) {
  return layout('Too large', '<h1>Too large</h1><p>That form was too large. Go back and try again.</p>', opts);
}

export function failedPage(opts: PageOptions) {
  return layout('Something went wrong', '<h1>Something went wrong</h1><p>Something went wrong. Run <code>/toka join</code> in Slack for a new link.</p>', opts);
}

export function notFoundPage(opts: PageOptions) {
  return layout('Not found', '<h1>Not found</h1>', opts);
}

export type JoinFormState = {
  action: string;
  name?: string;
  hasSavedKey: boolean;
  alreadyJoined: boolean;
  keyValue?: string;
  limitValue: string;
  removeKey?: boolean;
  newTokaKey?: boolean;
  error?: string;
};

export function joinPage(s: JoinFormState, opts: PageOptions) {
  const heading = s.name ? `Join Toka, ${s.name}` : 'Join Toka';
  const error = s.error ? `<p class="error" role="alert">${escapeHtml(s.error)}</p>` : '';
  const savedKeyHint = s.hasSavedKey ? '<p class="hint">You have a key saved. Leave this blank to keep it.</p>' : '';
  const removeKey = s.hasSavedKey
    ? `<label class="check"><input type="checkbox" name="remove_key" value="1"${s.removeKey ? ' checked' : ''}> Remove my key</label>`
    : '';
  const newTokaKey = s.alreadyJoined
    ? `<label class="check"><input type="checkbox" name="new_toka_key" value="1"${s.newTokaKey ? ' checked' : ''}> Give me a new Toka key (the old one stops working)</label>`
    : '';
  const body = `<h1>${escapeHtml(heading)}</h1>
${error}
<form method="post" action="${escapeHtml(s.action)}">
<label for="anthropic_key">Anthropic API key (optional)</label>
<input type="password" id="anthropic_key" name="anthropic_key" autocomplete="off" spellcheck="false" placeholder="sk-ant-..." value="${escapeHtml(s.keyValue ?? '')}">
${savedKeyHint}
<p class="hint">Needed to lend tokens or to use your own. Create one at console.anthropic.com under API keys. Leave this blank if you only want to borrow.</p>
${removeKey}
<label for="monthly_limit">Monthly token limit</label>
<input type="text" id="monthly_limit" name="monthly_limit" inputmode="numeric" value="${escapeHtml(s.limitValue)}">
<p class="hint">Toka stops using your key once this many tokens have been used this month, including tokens you lend. Resets on the 1st.</p>
${newTokaKey}
<button type="submit">${s.alreadyJoined ? 'Save' : 'Join'}</button>
</form>`;
  return layout(heading, body, opts);
}

export function keyPage(tokaKey: string, publicUrl: string, opts: PageOptions) {
  const snippet = JSON.stringify({ env: { ANTHROPIC_BASE_URL: publicUrl, ANTHROPIC_AUTH_TOKEN: tokaKey } }, null, 2);
  const body = `<h1>You're in</h1>
<p>Your Toka key: <span class="key" id="toka-key">${escapeHtml(tokaKey)}</span>
<button type="button" id="copy">Copy</button></p>
<p class="hint">This is the only time you'll see it. If you lose it, run <code>/toka join</code> and ask for a new one.</p>
<h2>Use Toka in Claude Code</h2>
<p>Add this to <code>~/.claude/settings.json</code>, then restart Claude Code:</p>
<pre id="snippet">${escapeHtml(snippet)}</pre>
<p class="hint">Only lending? Skip this step. These settings make Claude Code use Toka instead of your Claude subscription.</p>
<p>Check it works: <code>claude -p "say hi"</code></p>
<script>
document.getElementById('copy').addEventListener('click', function () {
  navigator.clipboard.writeText(document.getElementById('toka-key').textContent);
  this.textContent = 'Copied';
});
</script>`;
  return layout("You're in", body, opts);
}

export function savedPage(s: { hasKey: boolean; monthlyLimit: number }, opts: PageOptions) {
  const key = s.hasKey ? 'saved' : 'none (you can only borrow)';
  const body = `<h1>Settings saved</h1>
<p>Anthropic key: ${escapeHtml(key)}<br>Monthly token limit: ${escapeHtml(formatTokens(s.monthlyLimit))}</p>
<p>Your Toka key hasn't changed.</p>`;
  return layout('Settings saved', body, opts);
}
