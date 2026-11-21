import { execFile } from 'node:child_process';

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
