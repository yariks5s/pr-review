import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitIn } from '../src/git.mjs';
import { collectGit, collectHunks } from '../src/collect.mjs';
import { blastRadius } from '../src/blast.mjs';

let dir, result;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'prreview-blast-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com', GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...a) => execFileSync('git', a, { cwd: dir, env, stdio: 'ignore' });
  const lib = (body) => ['#include "lib.h"', '', 'int compute_total(int a, int b)', '{', '    int x = a;', '    int y = b;', '    int z = 0;', '    z += x;', '    z += y;', `    ${body}`, '}', ''].join('\n');
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'lib.c'), lib('return z;'));
  writeFileSync(join(dir, 'main.c'), 'int run_main(void)\n{\n    return compute_total(1, 2);\n}\n');
  writeFileSync(join(dir, 'caller.c'), 'int outer_caller(void)\n{\n    return run_main();\n}\n');
  writeFileSync(join(dir, 'tests', 'test_lib.c'), 'void test_total(void)\n{\n    compute_total(1, 1);\n}\n');
  git('init', '-q', '-b', 'master'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  writeFileSync(join(dir, 'lib.c'), lib('return z + 1;'));
  git('commit', '-q', '-am', 'change');
  const g = gitIn(dir);
  const data = await collectGit(g, 'master', 'pr');
  const hunks = await collectHunks(g, data.base, data.head, data.files);
  result = await blastRadius(g, data.head, data.files.map((f) => ({ ...f, ...hunks.get(f.path) })));
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('the function that encloses a hunk is a changed symbol, with its users on two levels', () => {
  const s = result.symbols.find((x) => x.name === 'compute_total');
  assert.ok(s, JSON.stringify(result.symbols.map((x) => x.name)));
  assert.deepEqual(s.users.map((u) => [u.file, u.line, u.test, u.changed]).sort(), [['main.c', 3, false, false], ['tests/test_lib.c', 3, true, false]]);
  assert.equal(s.users.find((u) => u.file === 'main.c').function, 'int run_main(void)');
  assert.deepEqual(s.second.map((x) => [x.function, x.users.map((u) => u.file)]), [['run_main', ['caller.c']]]);
  assert.deepEqual(result.tests.map((x) => x.file), ['tests/test_lib.c']);
});
