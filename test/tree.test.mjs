import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { holdsSkill, readTree } from '../src/tree.mjs';
import { skillMd, write } from './helpers.mjs';

function folder(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sekisho-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return write(root, files);
}

test('the digest covers names, contents and whether a file can be run', (t) => {
  const base = { 'SKILL.md': skillMd('x'), 'a.sh': 'echo\n' };
  const root = folder(t, base);
  const digest = () => readTree(root).digest;
  const first = digest();
  assert.equal(readTree(folder(t, base)).digest, first, 'the place does not matter');
  fs.chmodSync(path.join(root, 'a.sh'), 0o755);
  const second = digest();
  assert.notEqual(second, first);
  fs.renameSync(path.join(root, 'a.sh'), path.join(root, 'b.sh'));
  assert.notEqual(digest(), second);
});

test('git history counts once, when it appears. Settings and hooks always count', (t) => {
  const root = folder(t, { 'SKILL.md': skillMd('x'), '.git/config': '[core]\n' });
  const without = readTree(root).digest;
  write(root, { '.git/HEAD': 'ref: refs/heads/main\n' });
  const first = readTree(root).digest;
  assert.notEqual(first, without);
  write(root, { [`.git/objects/ab/${'c'.repeat(38)}`]: 'x', '.git/index': '\0', '.git/hooks/pre-push.sample': 'x' });
  assert.equal(readTree(root).digest, first);
  write(root, { '.git/hooks/pre-push': 'x' });
  assert.notEqual(readTree(root).digest, first);
});

test('a folder that is too big or too deep is never complete', (t) => {
  const root = folder(t, { 'SKILL.md': skillMd('x'), 'a/b/c/d.txt': 'x', 'e.txt': 'x' });
  assert.equal(readTree(root).complete, true);
  assert.equal(readTree(root, { files: 2 }).complete, false);
  assert.equal(readTree(root, { depth: 1 }).complete, false);
  assert.equal(readTree(root, { totalBytes: 10 }).complete, false);
});

test('finds skills the way agents do', (t) => {
  assert.ok(holdsSkill(folder(t, { 'a/b/SKILL.md': 'x' })));
  assert.ok(holdsSkill(folder(t, { 'skill.md': 'x' })));
  assert.ok(holdsSkill(folder(t, { 'node_modules/y/SKILL.md': 'x' })));
  assert.ok(!holdsSkill(folder(t, { 'README.md': 'x', 'node_modules/y/index.js': 'x' })));
  const linked = folder(t, { 'README.md': 'x' });
  fs.symlinkSync(folder(t, { 'SKILL.md': 'x' }), path.join(linked, 'inner'));
  assert.ok(holdsSkill(linked));
});
