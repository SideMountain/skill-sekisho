import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGate } from '../src/gate.mjs';
import { openHome } from '../src/home.mjs';

export function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

export const skillMd = (name, body = 'Say hello.') => `---\nname: ${name}\ndescription: Test skill.\n---\n\n${body}\n`;

/** A home, two agents' folders and a reviewer that goes by a word in the text. */
export function setup(t, { config = {}, times = {}, check } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sekisho-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folders = ['claude', 'codex'].map((n) => path.join(root, n));
  for (const f of folders) fs.mkdirSync(f);
  const home = openHome(path.join(root, 'home'));
  home.create();
  home.writeConfig({ folders, ignore: [], mine: [], reviewers: [], ...config });

  const asked = [];
  const byWord = async (name, tree) => {
    asked.push(name);
    const text = tree.files.map((f) => f.text ?? '').join('\n');
    const outcome = /EVIL/.test(text) ? 'block' : /DOUBTFUL/.test(text) ? 'hold' : 'pass';
    return { outcome, findings: outcome === 'pass' ? [] : [{ from: 'reviewer', rule: 'harm', file: 'SKILL.md', line: 1, quote: 'x', why: 'test' }], notes: [], by: 'test reviewer' };
  };
  const gate = createGate(home, { check: check ?? byWord, times: { settle: 0, quiet: 0, ...times } });
  const [claude, codex] = folders;
  return { root, home, gate, claude, codex, asked, read: (...p) => fs.readFileSync(path.join(...p), 'utf8'), has: (...p) => fs.existsSync(path.join(...p)) };
}
