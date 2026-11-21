// one interface over the Claude CLI and the Codex CLI, both read-only
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { run } from './git.mjs';
import { validate } from './schema.mjs';

const READ_ONLY = ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git blame:*)', 'Bash(git diff:*)', 'Bash(git grep:*)', 'Bash(git ls-files:*)'];

// a server started inside a Claude Code session must not pass that session to the child
function childEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE/.test(k) && !['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'].includes(k)) delete env[k];
  return env;
}

function emptyTrace() {
  return { messages: [], reads: [], commands: [] };
}

function claudeArgs(o) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', 'dontAsk'];
  if (o.system && !o.resume) args.push('--system-prompt', o.system);
  if (o.model) args.push('--model', o.model);
  if (o.effort) args.push('--effort', o.effort);
  if (o.schema) args.push('--json-schema', JSON.stringify(o.schema));
  if (o.resume) args.push('--resume', o.resume);
  if (!o.keepSession) args.push('--no-session-persistence');
  if (o.onDelta) args.push('--include-partial-messages');
  for (const d of o.addDirs ?? []) args.push('--add-dir', d);
  args.push('--tools', o.tools === 'none' ? '' : 'Read,Grep,Glob,Bash');
  if (o.tools !== 'none') args.push('--allowedTools', ...READ_ONLY);
  return args;
}

async function runClaude(o) {
  const trace = emptyTrace();
  let result = null, sessionId = o.resume ?? null;
  const onLine = (line) => {
    if (o.eventsPath) appendFileSync(o.eventsPath, line + '\n');
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'system' && m.session_id) sessionId = m.session_id;
    if (m.type === 'stream_event' && m.event?.delta?.type === 'text_delta') o.onDelta?.(m.event.delta.text);
    if (m.type === 'assistant') {
      for (const c of m.message?.content ?? []) {
        let item = null;
        if (c.type === 'text' && c.text.trim()) item = { kind: 'message', text: c.text };
        else if (c.type === 'thinking' && c.thinking?.trim()) item = { kind: 'thinking', text: c.thinking };
        else if (c.type === 'tool_use') {
          const i = c.input ?? {};
          if (c.name === 'Read') { trace.reads.push(i.file_path); item = { kind: 'read', text: i.file_path }; }
          else {
            const cmd = c.name === 'Bash' ? i.command : `${c.name.toLowerCase()} ${i.pattern ?? ''} ${i.path ?? ''}`.trim();
            trace.commands.push(cmd);
            item = { kind: 'command', text: cmd };
          }
        }
        if (item) {
          if (item.kind === 'message' || item.kind === 'thinking') trace.messages.push(item);
          o.onEvent?.(item);
        }
      }
    }
    if (m.type === 'result') result = m;
  };
  await run(o.bin, claudeArgs(o), { cwd: o.cwd, env: childEnv(), input: o.prompt, signal: o.signal, onLine, timeoutMs: o.timeoutMs, allowFail: true })
    .then(({ code, stderr }) => {
      if (!result) throw new Error(`claude exited with code ${code} and no result: ${stderr.trim().slice(-2000)}`);
    });
  if (result.is_error || result.subtype !== 'success') throw new Error(`claude: ${result.result ?? result.subtype}`);
  const u = result.usage ?? {};
  return {
    output: o.schema ? result.structured_output : null,
    text: result.result ?? '',
    sessionId: result.session_id ?? sessionId,
    usage: { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 },
    cost: result.total_cost_usd ?? null,
    trace,
  };
}

async function runCodex(o) {
  const trace = emptyTrace();
  const work = join(tmpdir(), `prreview-codex-${randomUUID()}`);
  mkdirSync(work);
  const outFile = join(work, 'result.json');
  const common = ['-c', 'approval_policy=never', '--json', '--skip-git-repo-check', '-o', outFile];
  if (o.model) common.push('-m', o.model);
  if (o.effort) common.push('-c', `model_reasoning_effort=${o.effort}`);
  if (o.schema) {
    writeFileSync(join(work, 'schema.json'), JSON.stringify(o.schema));
    common.push('--output-schema', join(work, 'schema.json'));
  }
  const args = o.resume
    ? ['exec', 'resume', o.resume, ...common, '-c', 'sandbox_mode="read-only"', '-']
    : ['exec', '-C', o.cwd, '-s', 'read-only', '--color', 'never', ...common, '-'];
  let sessionId = o.resume ?? null, failure = null;
  const usage = { input: 0, output: 0 };
  const onLine = (line) => {
    if (o.eventsPath) appendFileSync(o.eventsPath, line + '\n');
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'thread.started') sessionId = m.thread_id;
    if (m.type === 'turn.completed') {
      usage.input += m.usage?.input_tokens ?? 0;
      usage.output += (m.usage?.output_tokens ?? 0) + (m.usage?.reasoning_output_tokens ?? 0);
    }
    if (m.type === 'turn.failed' || m.type === 'error') failure = m.error?.message ?? m.message ?? JSON.stringify(m);
    if (m.type === 'item.completed') {
      const it = m.item ?? {};
      let item = null;
      if (it.type === 'agent_message') item = { kind: 'message', text: it.text };
      else if (it.type === 'reasoning') item = { kind: 'thinking', text: it.text };
      else if (it.type === 'command_execution') { trace.commands.push(it.command); item = { kind: 'command', text: it.command }; }
      if (item?.text) {
        if (item.kind !== 'command') trace.messages.push(item);
        o.onEvent?.(item);
        if (item.kind === 'message') o.onDelta?.(item.text + '\n');
      }
    }
  };
  const prompt = o.system && !o.resume ? `${o.system}\n\n${o.prompt}` : o.prompt;
  try {
    await run(o.bin, args, { cwd: o.cwd, env: process.env, input: prompt, signal: o.signal, onLine, timeoutMs: o.timeoutMs });
    if (failure) throw new Error(`codex: ${failure}`);
    const text = readFileSync(outFile, 'utf8');
    let output = null;
    if (o.schema) {
      try { output = JSON.parse(text); } catch { throw new Error('codex: the output is not JSON'); }
    }
    return { output, text, sessionId, usage, cost: null, trace };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// opts: {backend, bin, prompt, system, schema, cwd, addDirs, tools: 'read' | 'none', model, effort, timeoutMs, signal, onEvent, onDelta, resume, keepSession, eventsPath}
export async function runAgent(o) {
  if (o.eventsPath) mkdirSync(dirname(o.eventsPath), { recursive: true });
  const res = o.backend === 'codex' ? await runCodex(o) : await runClaude(o);
  if (o.schema) {
    const err = res.output == null ? 'no structured output' : validate(o.schema, res.output);
    if (err) throw new Error(`${o.backend}: the output does not match the schema: ${err}`);
  }
  return res;
}
