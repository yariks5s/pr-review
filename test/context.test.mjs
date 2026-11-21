import { test } from 'node:test';
import assert from 'node:assert/strict';
import { around, findDefinitions, functionAt } from '../src/qa.mjs';

const src = [
  '#include <x>', '',
  'static int helper(int a)', '{', '    if (a) { return 1; } // }', '    return 0;', '}', '',
  'int caller(int b)', '{', '    int c = b + 1;', '    return helper(c);', '}', '',
  'template <typename T>', 'size_t copyBelow(int x)', '{', '    return x;', '}', '',
  'int declared(int);',
].join('\n');

test('the code around a selection is its whole function, with the selected lines marked', () => {
  const lines = around(src, 12, 12).split('\n');
  assert.equal(lines[0].trim(), '7 | }'); // two lines above the definition
  assert.equal(lines.at(-1).trim(), '13 | }');
  assert.ok(lines.some((l) => l.startsWith('>    12 |     return helper(c);')));
  assert.ok(!lines.some((l) => l.startsWith('>    11')));
});

test('a callee is found by its definition, not by its calls or declarations, and shown up to its closing brace', () => {
  assert.deepEqual(findDefinitions(src, 'helper'), [3]);
  assert.deepEqual(findDefinitions(src, 'declared'), []);
  const body = functionAt(src, 3).split('\n');
  assert.equal(body.length, 5);
  assert.match(body.at(-1), /^ {6}7 \| }$/);
});

test('a call with template arguments finds its callee', async () => {
  const { calledNames } = await import('../src/qa.mjs');
  assert.deepEqual(calledNames('if (auto n = copyBelow<RollupStep>(a, b)) return helper(c) + vec.size();'), ['copyBelow', 'helper', 'size']);
  assert.deepEqual(findDefinitions(src, 'copyBelow'), [16]);
});

test('a definition with its body on the same line is a defined name, a call is not', async () => {
  const { definedNames } = await import('../src/qa.mjs');
  assert.deepEqual(definedNames('    [[nodiscard]] NameSet & getCopied() { return copied; }\n    if (x) {\n    foo(a);\n    void run() const override {'), ['getCopied', 'run']);
});
