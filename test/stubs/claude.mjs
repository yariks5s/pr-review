#!/usr/bin/env node
// stub of the Claude CLI: answers by the task in the prompt, logs each call to $STUB_LOG
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const prompt = readFileSync(0, 'utf8');
const bundle = arg('--add-dir');
const read = (name) => JSON.parse(readFileSync(join(bundle, name), 'utf8'));
const task = /^Task: (.*)$/m.exec(prompt)?.[1] ?? (prompt.includes('\n## Question\n') ? 'ask' : 'followup');
const sections = [...prompt.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]);
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: 'claude', task, model: arg('--model'), resume: arg('--resume'), tools: arg('--tools'), sections, prompt: task === 'ask' ? prompt : undefined }) + '\n');

const commits = read('commits.json');
const listIds = (header) => prompt.split(header)[1].split('\n\n')[0].trim().split('\n').map((l) => l.split(/\s+/)[0]);
let output = null, text = '';
if (task.startsWith('describe each changed file')) {
  output = { files: listIds(/Files \(.*\):\n/).map((path) => ({ path, summary: `stub summary of ${path}`, kind: 'logic' })) };
} else if (task.startsWith('group the hunks')) {
  const byFile = new Map();
  for (const h of read('hunks.json')) byFile.set(h.path, [...(byFile.get(h.path) ?? []), h.id]);
  output = {
    units: [...byFile].map(([path, hunks], i) => ({
      unit_id: `U${i + 1}`, title: `change ${path}`, what: `changes ${path}`, why: 'because', why_source: 'stated',
      evidence: i === 0
        ? [{ type: 'commit', ref: commits[0].sha.slice(0, 8), quote: commits[0].subject }, { type: 'commit', ref: commits[0].sha, quote: 'this text is not in the commit' }]
        : [{ type: 'pr_body', ref: 'pr', quote: 'invented' }],
      kind: 'logic', hunks, questions_for_author: [],
    })),
  };
} else if (task.startsWith('place the new hunks')) {
  // the first new hunk joins the first unit, the others make a new unit
  const first = prompt.split('The current units:\n')[1].split(/\s/)[0];
  const fresh = listIds(/New hunks \(.*\):\n/);
  const card = (unit_id, hunks) => ({ unit_id, title: `update ${unit_id}`, what: 'stub update', why: null, why_source: 'unknown', evidence: [], kind: 'logic', hunks, questions_for_author: [] });
  output = { units: [card(first, fresh.slice(0, 1)), ...(fresh.length > 1 ? [card('N1', fresh.slice(1))] : [])] };
} else if (task.startsWith('write a story')) {
  output = { steps: read('stage-units.json').units.slice(0, -1).map((u) => ({ title: u.title, explanation: 'stub', units: [u.unit_id] })) };
} else if (task.startsWith('tell how the author')) {
  output = { story: [
    { kind: 'approach', text: 'first approach', refs: [{ type: 'commit', ref: commits[0].sha }] },
    { kind: 'other', text: 'invented event', refs: [{ type: 'commit', ref: 'deadbeefdeadbeef' }] },
  ] };
} else if (task.startsWith('give each hunk a risk score')) {
  output = { hunks: listIds(/Hunks \(.*\):\n/).map((hunk_id, i) => ({ hunk_id, score: i === 0 ? 140 : 30, reasons: ['stub'] })) };
} else if (task.startsWith('check the PR against the checklist')) {
  output = { items: [{ item: 'Item one', verdict: 'pass', explanation: 'stub', evidence: [{ type: 'code', ref: 'a.txt:3', quote: 'a3-pr' }, { type: 'code', ref: 'a.txt:3', quote: 'not there' }] }] };
} else if (task.startsWith('check a bug report')) {
  output = { verdict: prompt.includes('refute me') ? 'refuted' : 'verified', reasons: 'stub' };
} else if (task.startsWith('write a short summary')) {
  output = { goal: 'stub goal', top_risks: [{ text: 'stub risk', hunks: [] }], questions_for_author: ['why?'] };
} else if (task === 'ask') {
  text = `Motivation: stated\nThe author says <q ref="${commits[0].sha.slice(0, 7)}">${commits[0].subject}</q> and <q ref="pr">invented text</q>. See \`a.txt:3\`.`;
} else {
  text = 'follow-up answer';
}

const session = arg('--resume') ?? 'stub-session';
const emit = (m) => process.stdout.write(JSON.stringify(m) + '\n');
emit({ type: 'system', subtype: 'init', session_id: session });
emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: `thinking about ${task}` }, { type: 'tool_use', name: 'Read', input: { file_path: join(bundle, 'README.md') } }] } });
if (args.includes('--include-partial-messages')) for (const part of text.match(/.{1,20}/gs) ?? []) emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
emit({ type: 'result', subtype: 'success', is_error: false, result: text, structured_output: output, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 10 }, session_id: session });
