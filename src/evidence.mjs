// checks that each quote is an exact substring of its source, modulo whitespace
const norm = (s) => s.replace(/\s+/g, ' ').trim();

export function makeSources({ commits, github, readFile }) {
  const byPrefix = (ref) => {
    const m = /\b([0-9a-f]{7,40})\b/.exec(ref);
    const found = m ? commits.filter((c) => c.sha.startsWith(m[1])) : [];
    return found.length === 1 ? found[0] : null;
  };
  const threadComments = (github?.threads ?? []).flatMap((t) => t.comments);
  const texts = {
    commit: async (ref) => {
      const c = byPrefix(ref);
      return c && [`${c.subject}\n\n${c.body}`];
    },
    pr_body: async () => github && [`${github.pr.title}\n${github.pr.body}`],
    review_thread: async (ref) => {
      const anchor = ref.includes('#') ? ref.slice(ref.indexOf('#')) : null;
      const found = threadComments.filter((c) => c.url === ref || (anchor && c.url.endsWith(anchor)));
      return found.length ? found.map((c) => c.body) : null;
    },
    issue: async (ref) => {
      const n = /(\d+)\s*$/.exec(ref)?.[1];
      const issue = (github?.issues ?? []).find((i) => i.url === ref || String(i.number) === n);
      return issue && [`${issue.title}\n${issue.body ?? ''}`];
    },
    // "path:line" or "path:start-end", with 3 lines of slack
    code: async (ref) => {
      const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(ref.trim());
      if (!m) return null;
      const content = await readFile(m[1]);
      if (content == null) return null;
      const lines = content.split('\n');
      const start = Math.max(0, +m[2] - 4), end = Math.min(lines.length, +(m[3] ?? m[2]) + 3);
      return [lines.slice(start, end).join('\n')];
    },
  };
  return {
    async check(item) {
      const candidates = await texts[item.type]?.(item.ref ?? '');
      if (!candidates) return { ok: false, reason: `source not found: ${item.type} ${item.ref}` };
      const quote = norm(item.quote ?? '');
      if (!quote) return { ok: false, reason: 'empty quote' };
      return candidates.some((t) => norm(t).includes(quote)) ? { ok: true } : { ok: false, reason: 'the quote is not in the source' };
    },
    // refs without quotes: the source must exist
    async exists(r, extra) {
      if (r.type === 'commit') return !!byPrefix(r.ref);
      if (r.type === 'review_thread') return threadComments.some((c) => c.url === r.ref);
      if (r.type === 'review') return (github?.reviews ?? []).some((x) => x.url === r.ref || String(x.id) === r.ref);
      if (r.type === 'pr_body') return !!github;
      if (r.type === 'ci_run') return (extra?.ci ?? []).some((h) => h.failed.some((f) => f.url === r.ref || f.name === r.ref));
      return false;
    },
  };
}

// keeps the evidence items that pass; returns the dropped ones with the reason
export async function filterEvidence(sources, items) {
  const kept = [], dropped = [];
  for (const item of items) {
    const res = await sources.check(item);
    if (res.ok) kept.push(item);
    else dropped.push({ ...item, reason: res.reason });
  }
  return { kept, dropped };
}
