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

export function folder(t, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sekisho-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return write(root, files);
}

/** A reviewer that is a small program, as anybody could set one up. It has the request in s, the receipt and the ids of the questions. */
export function reviewer(t, body = PASSES) {
  const root = folder(t, { 'reviewer.mjs': `let s = ''; for await (const c of process.stdin) s += c;\nconst receipt = /Receipt code: (\\w+)/.exec(s)[1];\nconst ids = [...s.matchAll(/^- id "([\\w-]+)"/gm)].map((m) => m[1]);\n${body}` });
  return { type: 'command', command: [process.execPath, path.join(root, 'reviewer.mjs')] };
}
export const PASSES = `console.log(JSON.stringify({ receipt, purpose: 'p', verdict: 'pass', concerns: [], answers: ids.map((id) => ({ id, level: 'fine', why: 'w' })) }));`;

/** Lets fn run while fs[name] fails for the calls that `when` picks. */
export async function failing(name, when, fn) {
  const real = fs[name];
  fs[name] = (...args) => {
    if (when(...args)) throw Object.assign(new Error(`${name} fails in this test`), { code: 'EIO' });
    return real(...args);
  };
  try {
    return await fn();
  } finally {
    fs[name] = real;
  }
}

/** A home, two agents' folders and a check that goes by a word in the text. */
export function setup(t, { config = {}, times = {}, check } = {}) {
  const root = folder(t);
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
  const gate = createGate(home, { check: check ?? byWord, times: { settle: 0, quiet: 0, error: 100, pause: 300, ...times } });
  const [claude, codex] = folders;
  return { root, home, gate, claude, codex, asked, read: (...p) => fs.readFileSync(path.join(...p), 'utf8'), has: (...p) => fs.existsSync(path.join(...p)) };
}
