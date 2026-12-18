import { execFile, spawn } from 'node:child_process';

// returns git(...args) -> stdout, run in `dir` with no shell
export function gitIn(dir) {
  return (...args) =>
    new Promise((resolve, reject) => {
      execFile('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim() || err.message}`));
        else resolve(stdout);
      });
    });
}

// run fn over items with at most `limit` in flight
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export class Cancelled extends Error {
  constructor() { super('cancelled'); }
}

// spawn with no shell; onLine gets each stdout line; a non-zero exit rejects unless allowFail
export function run(cmd, args, { cwd, env, input, signal, onLine, timeoutMs, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled());
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, aborted = false;
    // the chunks of a line that has no end yet: a long line is not read again with each chunk
    let rest = [];
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 5000).unref();
    };
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, timeoutMs) : null;
    const onAbort = () => { aborted = true; kill(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (!onLine) return void (stdout += chunk);
      let start = 0;
      for (let i; (i = chunk.indexOf('\n', start)) >= 0; start = i + 1) {
        const line = rest.join('') + chunk.slice(start, i);
        rest = [];
        if (line) onLine(line);
      }
      if (start < chunk.length) rest.push(chunk.slice(start));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-20000); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (onLine && rest.length) onLine(rest.join(''));
      if (aborted) return reject(new Cancelled());
      if (timedOut) return reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 60000)} min`));
      if (code !== 0 && !allowFail) return reject(new Error(`${cmd} exited with code ${code}: ${(stderr.trim() || stdout.trim()).slice(-3000)}`));
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {}); // the child can exit before it reads its input
    child.stdin.end(input ?? '');
  });
}
