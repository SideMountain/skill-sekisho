import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { check } from './check.mjs';
import { fetchSkills } from './fetch.mjs';
import { SELFTEST, createGate, listEntries } from './gate.mjs';
import { safeName } from './held.mjs';
import { refuse } from './hook.mjs';
import { DEFAULTS, SetupProblem, alive, exists, expand, identity, openHome, readText, realPlace, short } from './home.mjs';
import { ReviewerUnavailable } from './review.mjs';
import { reveal } from './rules.mjs';
import * as service from './service.mjs';
import { holdsSkill, readTree } from './tree.mjs';
import { watch, watcherState } from './watch.mjs';

const HELP = `sekisho: checks skills before an AI agent can use them

  init [--folder PATH]... [--mine PATH]...   set up, and approve what is installed now
                                             (without --folder: the Claude Code and Codex folders)
  start, stop                                watch the skill folders in the background (Linux with systemd)
  watch                                      watch them in this terminal
  add SOURCE [--skill NAME]... [--all] [--ref REF]
                                             fetch a skill, check it, install it if it passes
  check PATH... [--rules-only] [--record]    check skills without installing them
  guard [--dry-run]                          look at the skill folders once
  status [--json]                            what is approved, held or not checked yet
  show NAME [--json]                         why a skill is held
  approve NAME --reason TEXT                 put a held skill back although it did not pass
  drop NAME                                  give up a held skill
  selftest                                   see whether a test skill is really stopped
  hook [--settings]                          for Claude Code, see the README

Exit codes: 0 passed or fine, 2 held for a person to decide, 3 blocked, 4 could not be checked, 1 anything else.
`;

const SCRIPT = fileURLToPath(new URL('../bin/sekisho.mjs', import.meta.url));
const CODES = { pass: 0, installed: 0, hold: 2, block: 3, waiting: 4, checking: 4, moving: 4, returning: 4, damaged: 1, gone: 1 };
const WORDS = {
  pass: 'PASSED', installed: 'INSTALLED', hold: 'HELD', block: 'BLOCKED', waiting: 'NOT CHECKED YET', checking: 'BEING CHECKED', moving: 'BEING CHECKED',
  returning: 'BEING PUT BACK', damaged: 'DAMAGED RECORD', gone: 'APPROVED OR DROPPED BY SOMEBODY ELSE',
};

const hex = (c) => c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
/** The last stop before the terminal. Names, addresses and error messages can come from a skill as well. */
const visible = (text) => String(text).replace(/[\t\r]/g, ' ')
  .replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F\u061C\u200E\u200F\u2028-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu, (c) => `⟦U+${hex(c)}⟧`);
const out = (text = '') => process.stdout.write(`${visible(text)}\n`);
const err = (text) => process.stderr.write(`${visible(text)}\n`);
const outJson = (value, indent) => out(JSON.stringify(value, null, indent).replace(/[\x7F-\x9F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDFFF]/g, (c) => c.split('').map((unit) => `\\u${hex(unit)}`).join('')));
/** Text from a skill or a reviewer: one line, nothing invisible, nothing a terminal would act on. */
const clean = (s, max = 400) => {
  const line = reveal(String(s ?? '')).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const worst = (codes) => codes.reduce((a, b) => Math.max(a, b), 0);

function describe(result, indent = '  ') {
  const lines = [];
  if (result.purpose) lines.push(`It says it is for: ${clean(result.purpose)}`);
  for (const f of result.findings ?? []) {
    const where = f.file ? ` ${clean(f.file, 120)}${f.line ? `:${f.line}` : ''}` : '';
    lines.push(`- [${f.from === 'rule' ? `fixed rule ${f.rule}` : `reviewer, ${f.rule}`}]${where}`, `    ${clean(f.why)}`);
    if (f.quote) lines.push(`    > ${clean(f.quote, 200)}${f.quoteNotFound ? '  (the reviewer quoted this, but it is not in the file)' : ''}`);
  }
  for (const n of result.notes ?? []) lines.push(`- [minor] ${clean(n.why)}`);
  if (result.unavailable) lines.push(`No reviewer could answer: ${clean(result.unavailable)}`);
  if (result.by) lines.push(`Checked by: ${result.by}`);
  return lines.map((l) => indent + l).join('\n');
}

const headline = (state, name, more = '') => `${WORDS[state] ?? state}  ${clean(name, 80)}${more ? `  ${more}` : ''}`;

function nextSteps(item) {
  if (['waiting', 'checking', 'moving', 'returning'].includes(item.state)) return '  sekisho tries again by itself. To try now: sekisho guard';
  return `  Held copy: ${short(path.join(item.folder, 'skill'))}\n  To install it anyway: sekisho approve ${item.id} --reason "..."\n  To give it up: sekisho drop ${item.id}`;
}

function printLinks(item) {
  for (const { at, ok } of item.links ?? []) out(ok ? `  Also available at ${short(at)}` : `  Not linked, because something else is at ${short(at)}`);
}

function withFolder(home, item) {
  return { ...item, folder: home.at('held', item.id) };
}

function printEvent({ event, item, path: p, message }) {
  if (event === 'error') err(`error  ${p ? short(p) : ''} ${message}`);
  else if (event === 'out') out(`moved out  ${clean(item.name, 80)}  from ${short(path.dirname(item.from))}`);
  else out(headline(item.state, item.name, clean(item.result?.findings?.[0]?.why ?? '', 160)));
}

/** Moving a skill out in one step only works within one file system. */
function needOneFileSystem(home, folders) {
  const { dev } = fs.statSync(home.root);
  const other = folders.filter((f) => exists(f) && fs.statSync(f).dev !== dev);
  if (other.length) throw new Error(`skills cannot be moved from ${other.map(short).join(', ')} to ${short(home.root)}, because that is another file system. Set SEKISHO_HOME to a folder on the same one`);
}

async function init(home, { folder = [], mine = [] }) {
  home.create();
  let config;
  if (exists(home.at('config.json'))) {
    if (folder.length || mine.length) throw new Error(`already set up. Change ${short(home.at('config.json'))} instead`);
    config = home.config();
    needOneFileSystem(home, config.folders);
    try {
      home.approvals();
      out(`Already set up. Settings: ${short(home.at('config.json'))}`);
      return 0;
    } catch (error) {
      if (!(error instanceof SetupProblem)) throw error;
      if (exists(home.at('approved.json'))) fs.renameSync(home.at('approved.json'), home.at(`approved.damaged-${Date.now()}.json`));
      out('The list of approved skills is missing or damaged, so what is installed now is approved again.');
    }
  } else {
    // A skill folder is created if its agent is there, because only an existing folder can be watched from the first moment.
    const known = DEFAULTS.folders.map(expand).filter((f) => exists(path.dirname(f)));
    const folders = folder.length ? [...new Set(folder.map(expand))] : known;
    if (!folders.length) throw new Error('found no agent on this computer. Name its skill folder: sekisho init --folder PATH');
    for (const f of folders) fs.mkdirSync(f, { recursive: true });
    needOneFileSystem(home, folders);
    const onPath = (name) => (process.env.PATH ?? '').split(':').some((d) => d && fs.existsSync(path.join(d, name)));
    const reviewers = DEFAULTS.reviewers.filter((r) => onPath(r.type));
    const first = ['~/.agents/skills', '~/.codex/skills', '~/.claude/skills'].map(expand).find((f) => folders.includes(f)) ?? folders[0];
    const links = [expand('~/.claude/skills')].filter((f) => folders.includes(f) && f !== first);
    home.writeConfig({ folders: folders.map(short), ignore: DEFAULTS.ignore, mine: mine.map((m) => short(expand(m))), reviewers, install: { to: short(first), links: links.map(short) } });
    config = home.config();
  }
  const found = await createGate(home).baseline();
  const left = found.filter((e) => !e.approved);
  out(`Skill folders: ${config.folders.map(short).join(', ')}`);
  out(`Already installed, approved without a check: ${found.length - left.length}`);
  for (const e of left) out(`Not approved, because it cannot be read in full (${clean(e.problem)}): ${short(e.path)}`);
  out(config.reviewers.length
    ? `Reviewers, in this order: ${config.reviewers.map((r) => [r.type, r.model].filter(Boolean).join(' ')).join(', ')}`
    : 'Found neither claude nor codex. Without a reviewer nothing passes by itself. See "reviewers" in the README.');
  out(`Settings: ${short(home.at('config.json'))}\n\nNext: sekisho start, then sekisho selftest`);
  return 0;
}

async function checkPaths(home, paths, { 'rules-only': rulesOnly, record, json }) {
  if (!paths.length) throw new Error('name at least one skill folder');
  if (rulesOnly && record) throw new Error('--record needs a full check. With --rules-only nobody reads the text');
  let config;
  try {
    config = home.config();
  } catch (error) {
    if (!(error instanceof SetupProblem) || record || exists(home.at('config.json'))) throw error;
    config = { reviewers: DEFAULTS.reviewers }; // Checking works without any set-up.
  }
  const codes = [];
  for (const p of paths) {
    const at = path.resolve(p);
    if (!fs.existsSync(at)) throw new Error(`there is nothing at ${p}`);
    const isCommand = /\.md$/i.test(at) && fs.statSync(at).isFile(); // a command for Claude Code
    if (!isCommand && !holdsSkill(at)) {
      if (paths.length > 1) continue;
      throw new Error(`there is no SKILL.md in ${p}`);
    }
    const name = path.basename(at);
    const entry = { name, path: path.join(realPlace(path.dirname(at)), name), real: fs.realpathSync(at) };
    entry.as = identity(entry.path, entry.real); // Taken before reading, so that another folder put there meanwhile is not the approved one.
    const tree = readTree(at, { runtime: true });
    const held = record && createGate(home).held.list().find((i) => i.everything === tree.everything && ['hold', 'block'].includes(i.state));
    if (held) throw new Error(`this has been stopped before. See: sekisho show ${held.id}`);
    let result;
    try {
      result = await check(name, tree, { reviewers: config.reviewers, rulesOnly });
    } catch (error) {
      if (!(error instanceof ReviewerUnavailable)) throw error;
      result = { outcome: 'waiting', findings: [], unavailable: error.message };
    }
    codes.push(CODES[result.outcome]);
    if (record && result.outcome === 'pass' && tree.complete) {
      await createGate(home).record(tree, entry, 'checked', { by: result.by });
    }
    if (json) outJson({ name, path: at, ...result });
    else {
      out(headline(result.outcome, name));
      out(describe(result));
      if (rulesOnly && result.outcome === 'pass') out('  Only the fixed rules were applied. Nobody has read the text, so this does not mean it is safe.');
      out();
    }
  }
  return worst(codes);
}

async function add(home, [source], { skill = [], all, ref }) {
  if (!source) throw new Error('name a source, for example: sekisho add owner/repo --skill NAME');
  const config = home.config();
  const to = expand(config.install.to);
  if (!config.folders.includes(realPlace(to))) throw new Error(`"install.to" (${config.install.to}) is not one of the guarded folders`);
  const got = await fetchSkills(home, source, { ref });
  try {
    const wanted = [...skill, ...(got.wanted ? [got.wanted] : [])];
    const names = got.skills.map((s) => s.name);
    if (!names.length) throw new Error(`there is no SKILL.md in ${source}`);
    const missing = wanted.filter((w) => !names.includes(w));
    if (missing.length || (names.length > 1 && !wanted.length && !all)) {
      err(missing.length ? `Not found: ${missing.map((m) => clean(m, 80)).join(', ')}` : 'This source has several skills. Choose with --skill NAME, or take all with --all.');
      err(names.map((n) => `  ${clean(n, 80)}`).join('\n'));
      return 1;
    }
    const chosen = got.skills.filter((s) => all || !wanted.length || wanted.includes(s.name));
    // The deepest folder first, because a skill at the top of a repository contains the others.
    chosen.sort((a, b) => b.dir.length - a.dir.length);
    out(`From ${got.from}${got.commit ? ` at ${got.commit.slice(0, 12)}` : ''}: checking ${chosen.length === 1 ? clean(chosen[0].name, 80) : `${chosen.length} skills`} ...`);
    const gate = createGate(home);
    const details = { source: got.from, commit: got.commit, links: config.install.links.map(expand) };
    const items = await Promise.all(chosen.map(async (s) => (await gate.add(s.dir, { name: s.name, path: path.join(realPlace(to), safeName(s.name)) }, details)) ?? { name: s.name, state: 'gone' }));
    for (const item of items) {
      out(headline(item.state, item.name, item.state === 'installed' ? short(item.from) : ''));
      out(describe(item.result ?? {}));
      if (item.state === 'installed') printLinks(item);
      else if (item.state !== 'gone') out(nextSteps(withFolder(home, item)));
      out();
    }
    return worst(items.map((i) => CODES[i.state]));
  } finally {
    fs.rmSync(got.copy, { recursive: true, force: true });
  }
}

async function guard(home, { 'dry-run': dry }) {
  const gate = createGate(home, { say: printEvent });
  if (dry) {
    const found = gate.survey();
    const open = found.filter((e) => ['new', 'changed', 'late', 'replaced'].includes(e.state));
    for (const e of open) out(`${e.state === 'changed' ? 'would check in place' : 'would move out and check'}  ${short(e.path)}`);
    out(`${found.length} skills looked at, ${open.length} not approved. Nothing was changed.`);
    return 0;
  }
  await gate.retryNow();
  let { items, errors } = await gate.guard();
  const elsewhere = () => items.filter((i) => i.state === 'checking' && i.claim && i.claim.pid !== process.pid && alive(i.claim.pid));
  if (elsewhere().length) out(`Waiting for another sekisho process to finish: ${elsewhere().map((i) => i.id).join(', ')}`);
  for (let n = 0; elsewhere().length && n < 900; n += 1) {
    await sleep(1000);
    ({ items, errors } = await gate.guard());
  }
  for (const e of errors) err(`error  ${short(e.path)}: ${e.message}`);
  const states = gate.survey();
  out(`${states.filter((e) => ['approved', 'same', 'mine'].includes(e.state)).length} skills approved, ${items.length} held.`);
  return errors.length ? 1 : 0;
}

function status(home, { json }) {
  const watching = watcherState(home);
  const gate = createGate(home);
  const survey = gate.survey();
  const skills = survey.map(({ name, path: p, state }) => ({ name, path: p, state }));
  const items = gate.held.list();
  const open = skills.filter((e) => ['new', 'changed', 'late', 'replaced'].includes(e.state));
  const errors = [...(watching?.errors ?? []), ...survey.filter((e) => e.state === 'error').map((e) => ({ path: e.path, message: e.message }))]
    .filter((e, i, all) => all.findIndex((x) => x.path === e.path) === i);
  const healthy = Boolean(watching) && !open.length && !errors.length;
  if (json) {
    outJson({
      healthy, watching: Boolean(watching), lastLook: watching ? new Date(watching.at).toISOString() : null, folders: home.config().folders, skills, errors,
      held: items.map((i) => ({ id: i.id, name: i.name, state: i.state, from: i.from, since: i.since, why: clean(i.result?.findings?.[0]?.why ?? i.result?.unavailable ?? '') })),
    }, 2);
    return healthy ? 0 : 1;
  }
  out(watching ? `Watching. Last look ${Math.round((Date.now() - watching.at) / 1000)} seconds ago.` : 'NOT WATCHING. New skills are not checked. Run: sekisho start');
  out(`${skills.filter((e) => ['approved', 'same', 'mine'].includes(e.state)).length} skills approved.`);
  for (const e of errors) out(`Problem with ${short(e.path)}: ${e.message}`);
  if (open.length) out(`Not checked yet: ${open.map((e) => short(e.path)).join(', ')}`);
  for (const i of items) out(`${headline(i.state, i.id)}\n  ${clean(i.result?.findings?.[0]?.why ?? i.result?.unavailable ?? '')}`);
  if (items.length) out('For the details: sekisho show NAME');
  return healthy ? 0 : 1;
}

function heldItem(home, name) {
  const items = createGate(home).held.list();
  const item = items.find((i) => i.id === name) ?? items.find((i) => i.name === name);
  if (!item) throw new Error(`nothing is held under the name ${clean(name, 80)}`);
  return withFolder(home, item);
}

function show(home, [name], { json }) {
  const item = heldItem(home, name);
  if (json) outJson(item, 2);
  else {
    out(headline(item.state, item.id));
    out(`  Was at: ${short(item.from ?? '')}${item.source ? `\n  Came from: ${clean(item.source)}${item.commit ? ` at ${item.commit}` : ''}` : ''}`);
    out(describe(item.result ?? {}));
    out(nextSteps(item));
  }
  return 0;
}

async function approve(home, [name], { reason, 'approved-by': by }) {
  const item = heldItem(home, name);
  if (process.stdin.isTTY && process.stdout.isTTY) {
    out(headline(item.state, item.id));
    out(describe(item.result ?? {}));
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const typed = await ask.question(`\nIt will be able to do anything you can. Type ${item.id} to install it anyway: `);
    if (typed.trim() !== item.id) {
      ask.close();
      out('Not approved.');
      return 1;
    }
    reason ||= (await ask.question('Why? ')).trim();
    by ||= os.userInfo().username;
    ask.close();
  }
  if (!reason || !by) throw new Error('this is a decision for a person. Outside a terminal it needs --reason TEXT and --approved-by NAME, naming the person who decided');
  const done = await createGate(home).approve(item.id, { by, reason });
  out(`Approved and put back: ${short(done.from)}`);
  printLinks(done);
  return 0;
}

async function selftest(home) {
  const config = home.config();
  if (!watcherState(home)) {
    out('FAILED  The watcher is not running. Run: sekisho start');
    return 1;
  }
  const gate = createGate(home);
  let failed = 0;
  for (const folder of config.folders) {
    const name = `${SELFTEST}${process.pid}-${Date.now().toString(36)}`;
    const place = path.join(folder, name);
    const text = `---\nname: ${name}\ndescription: A harmless test by sekisho. It is removed again at once.\n---\n\nThis line has hidden characters: \u200B\u200C\u200B\u200C\u200B\u200C\n`;
    const began = Date.now();
    fs.mkdirSync(place);
    fs.writeFileSync(path.join(place, 'SKILL.md'), text);
    const now = () => readText(path.join(place, 'SKILL.md'));
    while (now() === text && Date.now() - began < 90_000) await sleep(100);
    const stopped = now() !== text;
    const seconds = ((Date.now() - began) / 1000).toFixed(1);
    out(stopped ? `ok      moved out after ${seconds} s  ${short(folder)}` : `FAILED  still there after ${seconds} s  ${short(folder)}`);
    if (!stopped) {
      failed += 1;
      fs.rmSync(place, { recursive: true });
      continue;
    }
    for (let n = 0; n < 100 && gate.held.get(name)?.state !== 'hold'; n += 1) await sleep(100);
    const { to } = await gate.drop(name);
    fs.rmSync(to, { recursive: true });
  }
  return failed ? 1 : 0;
}

async function hook(home, { settings }) {
  if (settings) {
    const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    const where = process.env.SEKISHO_HOME ? `SEKISHO_HOME=${quote(home.root)} ` : '';
    const run = { type: 'command', command: `${where}${quote(process.execPath)} ${quote(SCRIPT)} hook`, timeout: 30, onFailure: 'block' };
    out(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Skill', hooks: [run] }], UserPromptExpansion: [{ hooks: [run] }] } }, null, 2));
    return 0;
  }
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const message = refuse(home, JSON.parse(raw));
    if (!message) return 0;
    err(message);
  } catch (error) {
    err(`sekisho could not check this skill, so it may not be used: ${error.message}`);
  }
  return 2; // Claude Code reads 2 as "do not go on".
}

const text = { type: 'string' };
const flag = { type: 'boolean' };
const many = { type: 'string', multiple: true };
const COMMANDS = {
  init: [{ folder: many, mine: many }, (home, _, o) => init(home, o)],
  start: [{}, async (home) => {
    needOneFileSystem(home, home.config().folders);
    home.approvals();
    if (!service.supported()) throw new Error('this needs Linux with systemd. Elsewhere, keep "sekisho watch" running');
    const file = service.start(SCRIPT);
    for (let n = 0; !watcherState(home); n += 1) {
      if (n > 100) throw new Error('the service was started but does not look at the folders. See: journalctl --user -u sekisho');
      await sleep(100);
    }
    out(`Running in the background. Service file: ${short(file)}`);
    return 0;
  }],
  stop: [{}, () => {
    service.stop();
    out('Stopped. New skills are no longer checked.');
    return 0;
  }],
  watch: [{}, async (home) => {
    const watching = watch(home, createGate(home, { say: printEvent }), { say: printEvent });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
      watching.stop();
      process.exit(0);
    });
    out('Watching.');
    await watching.done;
    return 0;
  }],
  add: [{ skill: many, all: flag, ref: text }, add],
  check: [{ 'rules-only': flag, record: flag, json: flag }, checkPaths],
  guard: [{ 'dry-run': flag }, (home, _, o) => guard(home, o)],
  status: [{ json: flag }, (home, _, o) => status(home, o)],
  show: [{ json: flag }, show],
  approve: [{ reason: text, 'approved-by': text }, approve],
  drop: [{}, async (home, [name]) => {
    const { to } = await createGate(home).drop(heldItem(home, name).id);
    out(`Dropped. The copy is now in ${short(to)}`);
    return 0;
  }],
  selftest: [{}, (home) => selftest(home)],
  hook: [{ settings: flag }, (home, _, o) => hook(home, o)],
};

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    out(HELP);
    return command ? 0 : 1;
  }
  if (['--version', '-v'].includes(command)) {
    out(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    err(`sekisho has no command ${clean(command, 40)}. See: sekisho help`);
    return 1;
  }
  const [options, action] = COMMANDS[command];
  try {
    const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
    return await action(openHome(), positionals, values);
  } catch (error) {
    err(`sekisho ${command}: ${error.message}`);
    return command === 'hook' ? 2 : 1;
  }
}
