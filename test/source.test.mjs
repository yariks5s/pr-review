import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { matchPaths, parseSource } from '../src/source.mjs';

const key = (input, defaultRepo) => parseSource({ url: input }, defaultRepo).key;

test('a PR can be a URL, owner/repo#N, owner/repo/pull/N, or a number in the default repository', () => {
  assert.equal(key('https://github.com/ClickHouse/ClickHouse/pull/132815'), 'ClickHouse/ClickHouse#132815');
  assert.equal(key('https://github.com/ClickHouse/ClickHouse/pull/132815/files'), 'ClickHouse/ClickHouse#132815');
  assert.equal(key('  ClickHouse/ClickHouse#132815 '), 'ClickHouse/ClickHouse#132815');
  assert.equal(key('ClickHouse/ClickHouse/pull/132815'), 'ClickHouse/ClickHouse#132815');
  assert.equal(key('132815', 'ClickHouse/ClickHouse'), 'ClickHouse/ClickHouse#132815');
  assert.equal(key('#132815', 'ClickHouse/ClickHouse'), 'ClickHouse/ClickHouse#132815');
  assert.deepEqual(parseSource({ url: '7' }, 'o/r').source, { owner: 'o', repo: 'r', number: 7 });
});

test('a number with no default repository, or a URL of another site, is an error', () => {
  assert.throws(() => key('132815', null), /default_repo/);
  assert.throws(() => key('https://evil.example/a/b/pull/1', 'o/r'), /GitHub PR/);
  assert.throws(() => key('', 'o/r'), /GitHub PR/);
});

test('a local branch needs a directory, a base and a head', () => {
  assert.equal(parseSource({ dir: '/tmp/x', base: 'master', head: 'pr' }).key, `local:${resolve('/tmp/x')}:master..pr`);
  assert.throws(() => parseSource({ dir: '/tmp/x', base: 'master', head: '' }), /head/);
});

test('a short path from an AI answer resolves to the files that end with it', () => {
  const tree = ['src/Processors/QueryPlan/Optimizations/filterPushDown.cpp', 'src/Core/Names.h', 'src/A/Utils.cpp', 'src/B/Utils.cpp', 'tests/x_filterPushDown.cpp'];
  assert.deepEqual(matchPaths(tree, 'filterPushDown.cpp'), ['src/Processors/QueryPlan/Optimizations/filterPushDown.cpp']);
  assert.deepEqual(matchPaths(tree, './Optimizations/filterPushDown.cpp'), ['src/Processors/QueryPlan/Optimizations/filterPushDown.cpp']);
  assert.deepEqual(matchPaths(tree, 'src/Core/Names.h'), ['src/Core/Names.h']);
  assert.deepEqual(matchPaths(tree, 'Utils.cpp'), ['src/A/Utils.cpp', 'src/B/Utils.cpp']);
  assert.deepEqual(matchPaths(tree, 'Missing.cpp'), []);
});
