// synthetic repository with a known history, see the graph in provenance.test.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

export function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-fx-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com',
    GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (name, content) => writeFileSync(join(dir, name), content.join('\n') + '\n');
  const sha = {};
  const commit = (key, message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    sha[key] = git('rev-parse', 'HEAD');
  };

  git('init', '-q', '-b', 'master');
  const a = lines('a', 10), b = lines('b', 3), c = lines('c', 5);
  write('a.txt', a); write('b.txt', b); write('c.txt', c); write('d.txt', lines('d', 2));
  commit('f0', 'base');

  git('checkout', '-q', '-b', 'pr');
  a[2] = 'a3-pr';
  write('a.txt', a); write('new.txt', lines('n', 2));
  commit('c1', 'pr: change a3, add new.txt');

  a.splice(6, 1); // a7
  b[1] = 'b2-pr'; b.push('b4');
  write('a.txt', a); write('b.txt', b);
  commit('c2', 'pr: delete a7, change b2, append b4');

  write('c.txt', [...c, 'x1', 'x2']);
  commit('c3', 'pr: add block to c');
  write('c.txt', c);
  commit('c4', 'pr: remove block from c');

  git('checkout', '-q', 'master');
  const ma = lines('a', 9); ma[0] = 'a1-master'; // also deletes a10
  write('a.txt', ma); write('b.txt', ['b1', 'b2-master', 'b3']); write('d.txt', ['d1-master', 'd2']);
  commit('m1', 'master: change a1, delete a10, change b2, change d1');

  git('checkout', '-q', 'pr');
  try { git('merge', '-q', '--no-edit', 'master'); } catch { /* conflict in b.txt */ }
  write('b.txt', ['b1', 'b2-resolved', 'b3', 'b4']);
  commit('merge', 'Merge branch master into pr');

  git('mv', 'c.txt', 'moved.txt');
  c[1] = 'c2-pr';
  write('moved.txt', c);
  write('a.txt', ['a1-master', 'a2', 'a3-pr', 'a4', 'a5', 'a6', 'a8']); // deletes a9
  commit('c5', 'pr: move c to moved, change c2, delete a9');

  // a new commit on pr: {name: lines}
  const push = (files, message) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
    commit(message, message);
    return sha[message];
  };
  return { dir, sha, push, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
