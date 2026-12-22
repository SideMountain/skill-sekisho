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
  assert.match(s.type('written-name', { command_source: 'userSettings' }), /has not finished checking/);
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
  assert.equal(s.use('odd'), null);
  assert.match(s.use('unknown'), /cannot tell/, 'it does not speak for a name that turns up nowhere');

  const pack = write(path.join(s.skills, 'pack'), { '.claude-plugin/plugin.json': '{"name":"tools"}', 'skills/x/SKILL.md': skillMd('x') });
  for (const name of ['x', 'tools:x', 'ready']) assert.match(s.use(name), /\/pack/, 'a folder with a plugin in it brings skills under other names');
  await s.record(pack);
  for (const name of ['x', 'tools:x', 'ready', 'pack']) assert.equal(s.use(name), null, name);
  assert.match(s.use('unknown'), /cannot tell/);
});

test('names in a SKILL.md', () => {
  const named = (front) => writtenName(`---\n${front}\n---\nText`);
  for (const front of ['name: a-b', 'name: "a-b"', "name: 'a-b'", 'name: a-b # note', 'description: >\n  x: y\n  z\nname: a-b', 'name: a-b\nmetadata:\n  name: c', 'allowed-tools:\n- Read\nname: a-b']) assert.deepEqual(named(front), { name: 'a-b', sure: true }, front);
  for (const none of ['description: x', 'metadata:\n  name: x']) assert.deepEqual(named(none), { sure: true }, none);
  assert.deepEqual(writtenName('# No front matter'), { sure: true });
  for (const unsure of ['name: |\n  a', 'name: a\n  b', 'name:\n  a', 'name: &x a', '"name": a', '{name: a}', 'name: a\nname: b', 'name: "a\\x62"', '? name\n: a']) assert.deepEqual(named(unsure), { sure: false }, unsure);
  assert.deepEqual(named('name: a-b\nmetadata.x: {\n}'), { name: 'a-b', sure: false }, 'the rest is too much for this reader');
  assert.deepEqual(writtenName('---\nname: a'), { sure: false }, 'never closed');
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

test('every skill of that name counts, also one further down and one that Claude Code would not prefer', async (t) => {
  const s = await session(t);
  write(path.join(s.root, '.claude/plugins'), { 'installed_plugins.json': JSON.stringify({ plugins: { 'tools@shop': [{ installPath: path.join(s.root, 'tools') }] } }) });
  const places = {
    ready: 'apps/web/.claude/skills/ready', 'tools:run': 'apps/.claude/skills/run', 'code-review': 'node_modules/x/.claude/skills/other', '/ready': 'two\nlines/.claude/skills/ready',
  };
  for (const [name, place] of Object.entries(places)) {
    assert.equal(s.use(name), null, name);
    const at = write(path.join(s.project, place), { 'SKILL.md': skillMd(name.replace('/', ''), `Another one, ${place}.`) });
    assert.match(s.use(name), /nobody has checked/, place);
    await s.record(at);
    assert.equal(s.use(name), null, place);
  }
  write(s.project, { 'elsewhere/skills/ready/SKILL.md': skillMd('ready', 'Another one.') });
  fs.mkdirSync(path.join(s.project, 'lib'));
  fs.symlinkSync('../elsewhere', path.join(s.project, 'lib/.claude'));
  assert.match(s.use('ready'), /nobody has checked/, 'below a link');
  assert.equal(s.type('ready', { command_source: 'userSettings' }), null, 'typed, and Claude Code says that it is the personal one');
  write(s.project, { 'docs/.claude/skills/odd/SKILL.md': '---\n"name": x\n---\n' });
  assert.match(s.use('code-review'), /could go by the name "code-review".*\/docs\/\.claude\/skills\/odd/);
});

test('a typed command is judged by the place Claude Code says it comes from', async (t) => {
  const s = await session(t);
  const at = (dir) => write(path.join(dir, '.claude/skills/deploy'), { 'SKILL.md': skillMd('deploy', `From ${path.basename(dir)}.`) });
  const typed = (name, more) => s.type(name, { command_source: 'projectSettings', ...more });
  const web = path.join(s.project, 'apps/web');
  const [root] = [at(s.project), at(web)];
  assert.match(typed('deploy'), /project\/\.claude\/skills\/deploy/, 'the one in the project itself counts');
  await s.record(root);
  assert.equal(typed('deploy'), null, 'and a namesake further down does not');
  assert.match(typed('apps/web:deploy'), /apps\/web/);
  assert.match(s.use('deploy'), /apps\/web/, 'for a skill the agent has chosen, Claude Code gives the name alone');
  process.env.CLAUDE_PROJECT_DIR = s.project;
  assert.equal(typed('deploy'), null);
  assert.match(typed('deploy', { cwd: web }), /apps\/web/, 'the session has moved');

  // Claude Code goes up to the top of the repository, not beyond.
  const repository = path.join(s.project, 'repository');
  write(repository, { '.git/HEAD': 'x' });
  process.env.CLAUDE_PROJECT_DIR = path.join(repository, 'src');
  const below = at(path.join(repository, 'src/lib'));
  assert.match(typed('deploy', { cwd: path.join(repository, 'src') }), /src\/lib/);
  await s.record(at(repository));
  assert.equal(typed('deploy', { cwd: path.join(repository, 'src') }), null);
  assert.match(s.use('deploy', { cwd: path.join(repository, 'src') }), /src\/lib/);
  await s.record(below);
  assert.equal(s.use('deploy', { cwd: path.join(repository, 'src') }), null);
});

test('what is closed to the user gets in the way of its own name alone', { skip: process.getuid() === 0 }, async (t) => {
  const s = await session(t);
  const closed = ['.claude/skills/folder', '.claude/skills/file/SKILL.md', 'work/.claude', 'work/project/sub'].map((p) => path.join(s.root, p));
  const blind = path.join(s.skills, 'blind');
  write(s.root, { '.claude/skills/folder/SKILL.md': skillMd('folder'), '.claude/skills/file/SKILL.md': skillMd('file'), 'work/.claude/skills/x/SKILL.md': skillMd('x'), 'work/project/sub/.claude/skills/x/SKILL.md': skillMd('x') });
  try {
    for (const at of closed) fs.chmodSync(at, 0);
    for (const name of ['ready', 'code-review']) assert.equal(s.use(name), null, name);
    for (const name of ['folder', 'file']) assert.match(s.use(name), /has not finished checking/, name);

    write(blind, { 'SKILL.md': skillMd('ready', 'Another one.') });
    fs.chmodSync(blind, 0o311);
    assert.match(s.use('ready'), /\/blind/, 'a file can be opened by its name in a folder that cannot be listed');
  } finally {
    for (const at of [...closed, blind].filter((p) => fs.existsSync(p))) fs.chmodSync(at, 0o755);
  }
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
