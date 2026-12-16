#!/usr/bin/env node
// stub of the Codex CLI; $STUB_CODEX_MODE selects ok | quota | timeout | badschema
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const prompt = readFileSync(0, 'utf8');
const mode = process.env.STUB_CODEX_MODE ?? 'ok';
const resume = args[1] === 'resume';
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: 'codex', mode, resume, sandbox: arg('-s'), prompt: resume ? prompt : undefined }) + '\n');
const emit = (m) => process.stdout.write(JSON.stringify(m) + '\n');

if (mode === 'quota') {
  process.stderr.write('ERROR: Quota exceeded. Check your plan and billing details.\n');
  process.exit(1);
}
if (mode === 'timeout') await new Promise((r) => setTimeout(r, 30000));

emit({ type: 'thread.started', thread_id: resume ? args[2] : 'stub-thread' });
emit({ type: 'item.completed', item: { type: 'reasoning', text: 'reading the diff' } });
emit({ type: 'item.completed', item: { type: 'command_execution', command: "/bin/bash -lc 'cat a.txt'" } });
let result;
if (resume) {
  result = 'codex follow-up answer';
} else if (mode === 'badschema') {
  result = JSON.stringify({ findings: 'x' });
} else {
  const patch = '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n-a1-master\n+a1-fixed\n a2\n a3-pr\n';
  result = JSON.stringify({
    findings: [
      {
        id: 'F1', title: 'a real bug', summary: 's', severity: 'major', confidence: 'high', trigger: 't',
        walkthrough: [{ file: 'a.txt', lines: [3, 3], commit: null, explanation: 'e' }, { file: 'nope.txt', lines: [1, 1], commit: null, explanation: 'e' }],
        fix: { explanation: 'e', patch, test: null },
      },
      {
        id: 'F2', title: 'please refute me', summary: 's', severity: 'minor', confidence: 'low', trigger: 't',
        walkthrough: [{ file: 'moved.txt', lines: [2, 2], commit: null, explanation: 'e' }],
        fix: { explanation: 'e', patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-no such line\n+x\n', test: null },
      },
    ],
    related_code: [
      { file: 'b.txt', lines: [1, 2], symbol: null, relation: 'caller', why_relevant: 'r' },
      { file: 'zzz.txt', lines: [1, 1], symbol: null, relation: 'caller', why_relevant: 'r' },
    ],
  });
}
writeFileSync(arg('-o'), result);
emit({ type: 'item.completed', item: { type: 'agent_message', text: result } });
emit({ type: 'turn.completed', usage: { input_tokens: 1000, output_tokens: 50, reasoning_output_tokens: 5 } });
