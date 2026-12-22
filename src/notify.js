// Chris — trade alerts. Each buy or sell is posted as a comment on one GitHub issue that tags the
// repo owner, so GitHub sends the email and phone notification. No extra accounts or keys.
// A failed alert is retried on the next check and never stops trading.

const TITLE = 'Chris trade alerts';

export function notifier({ repo, token, fetchImpl = fetch, log = console.log }) {
  const owner = repo.split('/')[0];
  const queue = [];
  let issue = null;

  async function gh(path, body) {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`GitHub ${path} → ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  async function ensureIssue() {
    if (issue) return issue;
    const open = await gh('/issues?state=open&per_page=100');
    // Anyone can open an issue on a public repo, so only reuse the one Chris made.
    const mine = open.find((i) => i.title === TITLE && i.user?.login === 'github-actions[bot]' && !i.pull_request);
    issue = mine?.number ?? (await gh('/issues', {
      title: TITLE,
      body: `@${owner} trade alerts are on. I'll post here each time I open or close a position. Paper trading only.\n\nKeep this issue open. If you close it, I'll start a new one.`,
    })).number;
    return issue;
  }

  async function flush() {
    try {
      const n = await ensureIssue();
      while (queue.length) {
        await gh(`/issues/${n}/comments`, { body: `${queue[0]}\n\n@${owner}` });
        queue.shift();
      }
      return true;
    } catch (e) {
      log(`Alert not sent yet, will retry: ${e.message}`);
      return false;
    }
  }

  return { flush, send: (msgs = []) => { queue.push(...msgs); return flush(); }, pending: () => queue.length };
}
