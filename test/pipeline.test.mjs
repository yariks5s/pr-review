import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

let fx, t, id, results, review;
before(async () => {
  fx = makeFixture();
  t = await startTestServer();
  id = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr' })).body.id;
  await t.waitDone(id);
  review = await t.get(`/api/reviews/${id}`);
  results = await t.get(`/api/reviews/${id}/results`);
});
after(async () => {
  await t.close();
  fx.cleanup();
});

test('the full pipeline runs all 13 stages', () => {
  assert.equal(review.review.status, 'done', review.review.error);
  assert.deepEqual(review.run.stages.map((s) => [s.stage, s.status]), [
    'collect', 'provenance', 'files', 'units', 'story', 'history', 'risk', 'blast', 'scope', 'checklist', 'codex', 'verify', 'summary',
  ].map((s) => [s, 'done']));
  const codex = review.run.stages.find((s) => s.stage === 'codex');
  assert.equal(codex.backend, 'codex');
  const model = Object.fromEntries(review.run.stages.map((s) => [s.stage, s.model]));
  for (const stage of ['units', 'risk', 'checklist', 'verify']) assert.equal(model[stage], 'opus', stage);
  for (const stage of ['files', 'story', 'history', 'summary']) assert.equal(model[stage], 'sonnet', stage);
  assert.equal(t.calls().find((c) => c.bin === 'codex').sandbox, 'read-only');
});

test('each hunk is in exactly one change unit', () => {
  const all = review.files.flatMap((f) => f.hunks.map((h) => h.id)).sort();
  assert.deepEqual(results.units.units.flatMap((u) => u.hunks).sort(), all);
});

test('a quote that is not in its source is dropped, and an unsupported "stated" becomes "inferred"', () => {
  const [u1, u2] = results.units.units;
  assert.equal(u1.evidence.length, 1);
  assert.equal(u1.why_source, 'stated');
  assert.ok(results.units.dropped_evidence.some((d) => d.unit_id === 'U1' && d.reason === 'the quote is not in the source'));
  assert.equal(u2.evidence.length, 0);
  assert.equal(u2.why_source, 'inferred');
  assert.equal(u2.downgraded, true);
});

test('the story places each unit, and history refs must exist', () => {
  const placed = results.story.steps.flatMap((s) => s.units).sort();
  assert.deepEqual(placed, results.units.units.map((u) => u.unit_id).sort());
  assert.equal(results.story.steps.at(-1).title, 'Other changes');
  assert.equal(results.history.story[0].unverified, false);
  assert.equal(results.history.story[1].unverified, true);
});

test('risk scores are clamped and give a score per file', () => {
  assert.equal(results.risk.hunks[0].score, 100);
  assert.equal(results.risk.files['a.txt'], 100);
});

test('the checklist keeps only the code quotes that exist', () => {
  assert.equal(results.checklist.items[0].evidence.length, 1);
  assert.equal(results.checklist.items[0].dropped_evidence.length, 1);
});

test('codex findings: bad steps are dropped, commits filled, patches checked, related code checked', () => {
  const [f1, f2] = results.codex.findings;
  assert.equal(f1.walkthrough.length, 1);
  assert.equal(f1.dropped_steps, 1);
  assert.equal(f1.walkthrough[0].commit, fx.sha.c1);
  assert.equal(f1.fix_applies, true);
  assert.equal(f2.fix_applies, false);
  assert.match(f2.fix_error, /patch/);
  assert.deepEqual(results.codex.related_code.map((r) => r.file), ['b.txt']);
  assert.deepEqual(results.codex.sessions, ['stub-thread']);
});

test('verification refutes and verifies findings', () => {
  assert.deepEqual(results.verify.results.map((r) => [r.finding_id, r.verdict]), [['F1', 'verified'], ['F2', 'refuted']]);
  assert.equal(results.summary.goal, 'stub goal');
});

test('a second run uses the cache and calls no agent', async () => {
  const before = t.calls().length;
  await t.api('POST', `/api/reviews/${id}/run`, { pipeline: 'full' });
  await t.until(async () => (await t.get(`/api/reviews/${id}`)).run.id !== review.run.id);
  await t.waitDone(id);
  const again = await t.get(`/api/reviews/${id}`);
  assert.deepEqual(again.run.stages.filter((s) => s.status !== 'cached').map((s) => s.stage), ['collect']);
  assert.equal(t.calls().length, before);
});

for (const [mode, error] of [['quota', /Quota exceeded/], ['timeout', /timed out/], ['badschema', /does not match the schema/]]) {
  test(`a codex failure (${mode}) fails the stage, skips verify and uses no other backend`, async () => {
    process.env.STUB_CODEX_MODE = mode;
    const before = t.calls().length;
    try {
      const last = (await t.get(`/api/reviews/${id}`)).run.id;
      await t.api('POST', `/api/reviews/${id}/run`, { pipeline: 'bugs', force: true });
      await t.until(async () => (await t.get(`/api/reviews/${id}`)).run.id !== last);
      await t.waitDone(id);
    } finally {
      delete process.env.STUB_CODEX_MODE;
    }
    const { run, review: r } = await t.get(`/api/reviews/${id}`);
    const codex = run.stages.find((s) => s.stage === 'codex');
    assert.equal(codex.status, 'failed');
    assert.match(codex.error, error);
    assert.equal(run.stages.find((s) => s.stage === 'verify').status, 'skipped');
    assert.match(r.error, /codex/);
    const calls = t.calls().slice(before);
    assert.equal(calls.filter((c) => c.bin === 'codex').length, 1);
    assert.ok(!calls.some((c) => c.bin === 'claude' && /detailed first review|check a bug report/.test(c.task)));
  });
}

test('a stage run keeps its trace and events', async () => {
  const stage = review.run.stages.find((s) => s.stage === 'units');
  const detail = await t.get(`/api/stage-runs/${stage.id}`);
  assert.ok(detail.trace.reads.some((p) => p.endsWith('README.md')));
  assert.ok(detail.trace.messages.some((m) => m.kind === 'thinking'));
  assert.ok(detail.events.length >= 3);
});

test('a question about selected code gets an answer with checked quotes, and a follow-up resumes the session', async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${id}/threads`, { ranges: [{ path: 'a.txt', side: 'additions', start: 3, end: 3 }], question: 'Why?' });
  const answer = async (n) => t.until(async () => {
    const th = (await t.get(`/api/reviews/${id}`)).threads.find((x) => x.id === thread.id);
    const m = th.messages.filter((x) => x.role === 'assistant')[n];
    return m && m.status !== 'running' && m;
  });
  const first = await answer(0);
  assert.equal(first.status, 'done', first.text);
  assert.match(first.text, /^Motivation: stated/);
  assert.deepEqual(first.checks.map((c) => c.ok), [true, false]);
  // the time of the answer, and what the agent read and ran for it
  assert.ok(first.stats.seconds >= 0, JSON.stringify(first.stats));
  assert.deepEqual([first.stats.reads, first.stats.commands], [1, 0]);

  await t.api('POST', `/api/threads/${thread.id}`, { question: 'And then?' });
  const second = await answer(1);
  assert.equal(second.text, 'follow-up answer');
  const asks = t.calls().filter((c) => c.bin === 'claude' && (c.task === 'ask' || c.task === 'followup'));
  assert.deepEqual(asks.map((c) => c.model), ['opus', 'opus']);
  assert.equal(asks.at(-1).resume, 'stub-session');
});

test('a question comes with a context pack, so the agent needs no tools for the usual facts', () => {
  const ask = t.calls().find((c) => c.bin === 'claude' && c.task === 'ask');
  for (const s of ['PR', 'Changed files', 'Change units', 'Bugs found by the Codex review', 'Code around the selection', 'Diff of the hunks here', 'Intent cards', 'Risk', 'Who wrote these lines', 'Bugs that touch these lines', 'Question']) {
    assert.ok(ask.sections.some((x) => x.startsWith(s)), `section ${s}: ${ask.sections.join(' | ')}`);
  }
  assert.match(ask.prompt, /^> {5}3 \| a3-pr$/m);
  assert.match(ask.prompt, /^@@ -1,9 \+1,7 @@/m);
  assert.match(ask.prompt, /a real bug/);
  assert.ok(ask.prompt.indexOf('## Changed files') < ask.prompt.indexOf('## Selection'), 'the overview that all questions share comes first');
});

const selection = [{ path: 'a.txt', side: 'additions', start: 3, end: 3 }];

test('a quick question gets an instant answer from the analysis, with no AI call', async () => {
  const before = t.calls().length;
  const { body: th } = await t.api('POST', `/api/reviews/${id}/threads`, { ranges: selection, question: 'Why did the author make this change?' });
  const a = th.messages.find((m) => m.role === 'assistant');
  assert.equal(a.status, 'done');
  assert.equal(a.source, 'analysis');
  assert.match(a.text, /^Motivation: stated/);
  assert.match(a.text, /U1/);
  assert.match(a.text, new RegExp(fx.sha.c1.slice(0, 10)));
  assert.ok(a.checks.length > 0 && a.checks.every((c) => c.ok));
  assert.equal(t.calls().length, before);

  // "Ask the AI" starts a session with the context pack and the instant answer
  await t.api('POST', `/api/threads/${th.id}`, { question: 'Why did the author make this change?' });
  const deeper = await t.until(async () => {
    const x = (await t.get(`/api/reviews/${id}`)).threads.find((y) => y.id === th.id).messages.filter((m) => m.role === 'assistant')[1];
    return x?.status === 'done' && x;
  });
  assert.equal(deeper.source, 'agent');
  const call = t.calls().at(-1);
  assert.equal(call.task, 'ask');
  assert.equal(call.resume, null);
  assert.ok(call.sections.includes('Earlier in this thread'), call.sections.join(' | '));
});

test('the other quick questions are instant too', async () => {
  const before = t.calls().length;
  const answer = async (question) => (await t.api('POST', `/api/reviews/${id}/threads`, { ranges: selection, question })).body.messages.find((m) => m.role === 'assistant');
  const brk = await answer('What can this break?');
  assert.match(brk.text, /risk 100\/100/);
  assert.match(brk.text, /F1.*a real bug/);
  const callers = await answer('Who calls this?');
  assert.match(callers.text, /no users/i);
  const tested = await answer('Is this tested?');
  assert.match(tested.text, /no test/i);
  const explain = await answer('Explain this code.');
  assert.match(explain.text, /stub summary of a\.txt/);
  assert.match(explain.text, /changes a\.txt/);
  for (const a of [brk, callers, tested, explain]) assert.equal(a.source, 'analysis');
  assert.equal(t.calls().length, before);
});

test('a question about a whole file gets the file, its diff and its analysis', async () => {
  const { body: th } = await t.api('POST', `/api/reviews/${id}/threads`, { file: 'a.txt', question: 'What does this file do?' });
  assert.equal(th.kind, 'file');
  await t.until(async () => (await t.get(`/api/reviews/${id}`)).threads.find((x) => x.id === th.id).messages.some((m) => m.role === 'assistant' && m.status === 'done'));
  const call = t.calls().filter((c) => c.bin === 'claude' && c.task === 'ask').at(-1);
  for (const s of ['File a.txt', 'Diff of the file', 'The file at the PR head', 'Intent cards', 'Risk', 'Bugs in this file', 'Question']) {
    assert.ok(call.sections.some((x) => x.startsWith(s)), `section ${s}: ${call.sections.join(' | ')}`);
  }
  assert.match(call.prompt, /a3-pr/);
});

test('a question about the whole PR gets the story, the risk and the whole diff', async () => {
  const { body: th } = await t.api('POST', `/api/reviews/${id}/threads`, { scope: 'pr', question: 'What is the riskiest part?' });
  assert.equal(th.kind, 'pr');
  await t.until(async () => (await t.get(`/api/reviews/${id}`)).threads.find((x) => x.id === th.id).messages.some((m) => m.role === 'assistant' && m.status === 'done'));
  const call = t.calls().filter((c) => c.bin === 'claude' && c.task === 'ask').at(-1);
  for (const s of ['The whole PR', 'Story', 'How the PR was built', 'The riskiest hunks', 'Diff of the PR', 'Changed files', 'Question']) {
    assert.ok(call.sections.some((x) => x.startsWith(s)), `section ${s}: ${call.sections.join(' | ')}`);
  }
  assert.match(call.prompt, /moved\.txt/);
  assert.equal((await t.api('POST', `/api/reviews/${id}/threads`, { question: 'no anchor' })).status, 400);
});

test('the analysis can be shared as an HTML report, a Markdown summary and JSON, with all text escaped', async () => {
  await t.api('POST', `/api/reviews/${id}/threads`, { scope: 'pr', question: 'Is <script>alert(1)</script> safe?' });
  await t.until(async () => (await t.get(`/api/reviews/${id}`)).threads.every((x) => x.messages.every((m) => m.status !== 'running')));
  const res = await fetch(`${t.url}/api/reviews/${id}/report.html?download=1`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="prreview-.*\.html"/);
  const html = await res.text();
  for (const part of ['a real bug', 'stub goal', 'change a.txt', 'stub summary of a.txt', 'Item one', 'a3-pr', '@@ -1,9 +1,7 @@', 'Questions and answers']) assert.ok(html.includes(part), part);
  assert.ok(!html.includes('<script>alert(1)'), 'question text is escaped');
  assert.ok(html.includes('&lt;script&gt;alert(1)'));
  assert.ok(!/<script\b/i.test(html), 'the report has no scripts');
  const lean = await (await fetch(`${t.url}/api/reviews/${id}/report.html?threads=0&diff=0`)).text();
  assert.ok(!lean.includes('Questions and answers') && !lean.includes('@@ -1,9 +1,7 @@'));
  const md = await (await fetch(`${t.url}/api/reviews/${id}/report.md`)).text();
  assert.match(md, /^## prreview analysis/);
  assert.match(md, /\*\*F1\*\*.*a real bug/);
  assert.match(md, /`a\.txt:3`/);
  const data = await (await fetch(`${t.url}/api/reviews/${id}/report.json`)).json();
  assert.equal(data.results.codex.findings[0].title, 'a real bug');
  assert.equal(data.review.head, review.review.head);
});

test('"Ask Codex" resumes the Codex session of the finding', async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${id}/threads`, { finding: 'F1', question: 'Is it real?' });
  const m = await t.until(async () => {
    const th = (await t.get(`/api/reviews/${id}`)).threads.find((x) => x.id === thread.id);
    const a = th.messages.find((x) => x.role === 'assistant');
    return a?.status !== 'running' && a;
  });
  assert.equal(m.text, 'codex follow-up answer');
  const call = t.calls().filter((c) => c.bin === 'codex').at(-1);
  assert.equal(call.resume, true);
  // the session found all bugs, so the question names its bug
  assert.match(call.prompt, /^This question is about one of the bugs that you found: "a real bug" \(\w+, at a\.txt:\d+(-\d+)?\)\./);
  assert.match(call.prompt, /Question: Is it real\?/);
});

test('the viewed state and drafts are stored; a local review cannot export', async () => {
  const hash = review.files[0].hunks[0].hash;
  await t.api('POST', `/api/reviews/${id}/viewed`, { hash, viewed: true });
  const { status } = await t.api('POST', `/api/reviews/${id}/drafts`, { path: 'a.txt', side: 'additions', start: 3, end: 3, text: 'Rename this.' });
  assert.equal(status, 200);
  const now = await t.get(`/api/reviews/${id}`);
  assert.deepEqual(now.viewed, [hash]);
  assert.equal(now.drafts[0].body, 'Rename this.');
  const res = await t.api('POST', `/api/reviews/${id}/export`);
  assert.equal(res.status, 400);
  assert.match(res.body.error, /local review/);
});
