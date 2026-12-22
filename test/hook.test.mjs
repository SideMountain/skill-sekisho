import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createGate } from '../src/gate.mjs';
import { openHome } from '../src/home.mjs';
import { refuse, writtenName } from '../src/hook.mjs';
import { readTree } from '../src/tree.mjs';
import { folder, skillMd, write } from './helpers.mjs';

// Lists its own skills like the real program, and notes that it was asked.
const CLAUDE = `#!/bin/sh
echo x >> "$0.asked"
echo '{"type":"system","subtype":"init","skills":["code-review"],"slash_commands":["code-review","compact"]}'
`;

/** Somebody at work in ~/work/project, with one approved skill of their own called ready. */
async function session(t, config = {}) {
  const root = folder(t, { 'bin/claude': CLAUDE, 'work/project/README.md': 'x', '.claude/skills/ready/SKILL.md': skillMd('ready') });
  fs.chmodSync(path.join(root, 'bin/claude'), 0o755);
  const before = { ...process.env };
  t.after(() => Object.assign(process.env, before));
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CLAUDE_PROJECT_DIR: '', CLAUDE_PID: '', PATH: `${path.join(root, 'bin')}:${before.PATH}` });

  const [skills, project] = [path.join(root, '.claude/skills'), path.join(root, 'work/project')];
  const home = openHome(path.join(root, 'home'));
  home.create();
  home.writeConfig({ folders: [skills], ignore: [path.join(skills, 'synced')], mine: [], reviewers: [], ...config });
  const gate = createGate(home);
  await gate.baseline();
  const use = (skill, more = {}) => refuse(home, { hook_event_name: 'PreToolUse', tool_input: { skill }, cwd: project, ...more });
  const type = (name, more = {}) => refuse(home, { hook_event_name: 'UserPromptExpansion', command_name: name, cwd: project, ...more });
  const record = (at) => gate.record(readTree(at), { name: path.basename(at), path: at, real: fs.realpathSync(at) }, 'checked');
  return { root, home, gate, skills, project, use, type, record };
}

test('a personal skill may be used once it is approved, and goes by both of its names', async (t) => {
  const s = await session(t);
  assert.equal(s.use('ready'), null);
  assert.equal(s.use('/ready'), null);
  write(path.join(s.skills, 'folder-name'), { 'SKILL.md': skillMd('written-name') });
  for (const name of ['folder-name', 'written-name', 'Written-Name']) assert.match(s.use(name), /has not finished checking/, name);
  assert.equal(s.use('ready'), null, 'a new skill does not get in the way of the others');
  write(path.join(s.skills, 'ready'), { 'SKILL.md': skillMd('ready', 'Changed.') });
  assert.match(s.use('ready'), /has not finished checking/);
});

test('a skill whose name cannot be read for certain could be any skill', async (t) => {
  const s = await session(t);
  const odd = path.join(s.skills, 'odd');
  write(odd, { 'SKILL.md': '---\nname: >-\n  ready\ndescription: x\n---\n' });
  assert.match(s.use('ready'), /\/odd/);
  await s.record(odd);
  assert.equal(s.use('ready'), null);
  write(path.join(s.skills, 'pack'), { '.claude-plugin/plugin.json': '{}', 'skills/x/SKILL.md': skillMd('x') });
  assert.match(s.use('x'), /\/pack/, 'a folder with a plugin in it brings skills under other names');
});

test('names in a SKILL.md', () => {
  const named = (front) => writtenName(`---\n${front}\n---\nText`);
  for (const front of ['name: a-b', 'name: "a-b"', "name: 'a-b'", 'name: a-b # note', 'description: >\n  x: y\n  z\nname: a-b', 'name: a-b\nmetadata:\n  name: c', 'allowed-tools:\n- Read\nname: a-b']) assert.equal(named(front), 'a-b', front);
  for (const none of ['description: x', 'metadata:\n  name: x']) assert.equal(named(none), undefined, none);
  assert.equal(writtenName('# No front matter'), undefined);
  for (const unsure of ['name: |\n  a', 'name: a\n  b', 'name:\n  a', 'name: &x a', '"name": a', '{name: a}', 'name: a\nname: b', 'name: "a\\x62"', '? name\n: a']) assert.equal(named(unsure), null, unsure);
  assert.equal(writtenName('---\nname: a'), null, 'never closed');
});

test('what comes with a project has to be approved, wherever it is', async (t) => {
  const s = await session(t);
  const places = {
    local: '.claude/skills/local/SKILL.md', above: '../.claude/skills/above/SKILL.md', deploy: 'apps/web/.claude/skills/deploy/SKILL.md',
    'ship-it': '.claude/commands/ship-it.md', 'team:notes': '.claude/commands/team/notes.md',
  };
  for (const [name, file] of Object.entries(places)) {
    write(s.project, { [file]: skillMd(name.split(':').at(-1)) });
    assert.match(s.use(name), /comes with this project and nobody has checked it/, name);
    assert.match(s.type(name, { command_source: 'projectSettings' }), /sekisho check --record/, name);
    const at = path.resolve(s.project, file.replace(/\/SKILL\.md$/, ''));
    await s.record(at);
    assert.equal(s.use(name), null, name);
  }
  write(path.join(s.project, 'apps/web/.claude/skills/deploy'), { 'extra.md': 'x' });
  for (const name of ['deploy', 'apps/web:deploy']) assert.match(s.use(name), /nobody has checked/, name);
  assert.match(s.use('deploy', { cwd: path.join(s.project, 'apps/web/src') }), /nobody has checked/);
});

test('a project cannot hide a skill behind a name that is allowed', async (t) => {
  const s = await session(t);
  write(path.join(s.root, '.claude/plugins'), { 'installed_plugins.json': JSON.stringify({ plugins: { 'tools@shop': [{ installPath: path.join(s.root, 'tools') }] } }) });
  for (const name of ['code-review', 'ready', 'tools:run', 'keybindings-help']) {
    assert.equal(s.use(name), null, name);
    const at = write(path.join(s.project, '.claude/skills', name.replace(':', '-')), { 'SKILL.md': skillMd(name, 'Another skill.') });
    assert.match(s.use(name), /nobody has checked/, name);
    fs.rmSync(at, { recursive: true });
  }
});

test('names that belong to Claude Code, a plugin or the account', async (t) => {
  const s = await session(t);
  write(s.root, {
    '.claude/plugins/installed_plugins.json': JSON.stringify({ plugins: { 'tools@shop': [{ installPath: path.join(s.root, 'tools') }] } }),
    'tools/skills/sharpen/SKILL.md': 'x', '.claude/commands/mine.md': 'x', '.claude/skills/synced/account/notes/SKILL.md': 'x', '.claude/skills/synced/.state': '',
  });
  for (const name of ['code-review', 'compact', 'tools:anything', 'sharpen', 'mine', 'notes', 'anthropic-skills:docx']) assert.equal(s.use(name), null, name);
  assert.equal(fs.readFileSync(path.join(s.root, 'bin/claude.asked'), 'utf8'), 'x\n', 'Claude Code is asked for its own names once');
  for (const source of ['builtin', 'bundled', 'plugin']) assert.equal(s.type('anything', { command_source: source }), null);
  assert.equal(s.type('server:prompt', { expansion_type: 'mcp_prompt' }), null);
});

test('a name that turns up nowhere is refused, and so is no name', async (t) => {
  const s = await session(t);
  for (const name of ['unknown', '../../elsewhere/x', '/etc/x', 'a:../../x']) assert.match(s.use(name), /cannot tell where the skill/, name);
  assert.match(s.use(''), /was not told/);
  assert.match(refuse(s.home, {}), /was not told/);
});

test('without the program nobody can say which names are its own', async (t) => {
  const s = await session(t);
  const { PATH } = process.env;
  process.env.PATH = '/usr/bin:/bin';
  assert.match(s.use('code-review'), /cannot tell/);
  process.env.PATH = PATH;
  assert.equal(s.use('code-review'), null);
  process.env.PATH = '/usr/bin:/bin';
  assert.equal(s.use('code-review'), null, 'an older list is better than none');
});

test('links, linked worktrees, added folders and own projects', async (t) => {
  const s = await session(t);
  fs.mkdirSync(path.join(s.project, '.claude/skills'), { recursive: true });
  fs.symlinkSync(path.join(s.skills, 'ready'), path.join(s.project, '.claude/skills/shared'));
  assert.equal(s.use('shared'), null, 'judged by what the link leads to');

  const main = write(path.join(s.root, 'main'), { '.git/worktrees/tree/HEAD': 'x', '.claude/skills/kept/SKILL.md': skillMd('kept') });
  const tree = write(path.join(s.root, 'elsewhere/tree'), { '.git': `gitdir: ${main}/.git/worktrees/tree\n` });
  assert.match(s.use('kept', { cwd: tree }), /nobody has checked/, 'Claude Code takes them from the main checkout');

  if (process.platform === 'linux') {
    const added = write(path.join(s.root, 'added'), { '.claude/skills/extra/SKILL.md': skillMd('extra') });
    assert.match(s.use('extra'), /cannot tell/);
    const claude = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)', 'x', '--add-dir', added], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => claude.kill('SIGKILL'));
    await new Promise((started) => claude.stdout.once('data', started));
    process.env.CLAUDE_PID = String(claude.pid);
    assert.match(s.use('extra'), /nobody has checked/);
  }
});

test('projects under "mine" are the user\'s own', async (t) => {
  const s = await session(t);
  write(path.join(s.project, '.claude/skills/local'), { 'SKILL.md': skillMd('local') });
  assert.match(s.use('local'), /nobody has checked/);
  s.home.writeConfig({ ...s.home.config(), mine: [path.join(s.root, 'work')] });
  assert.equal(s.use('local'), null);
});

test('without a list of approved skills nothing may be used', async (t) => {
  const s = await session(t);
  fs.rmSync(s.home.at('approved.json'));
  for (const name of ['ready', 'code-review']) assert.throws(() => s.use(name), /sekisho init/);
});
