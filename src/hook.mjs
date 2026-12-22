// A second look for Claude Code, at the moment a skill is about to be used.
// It covers what the watcher cannot: the seconds before a new skill is moved out, a watcher
// that is not running, and skills that come with a project.
//
// Claude Code tells a hook only the name. So the hook looks in every place Claude Code loads from, and each skill
// that could be meant has to be approved. A name that turns up nowhere is refused, unless it belongs to Claude Code
// itself, to a plugin or to the user's claude.ai account.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isIgnored, look, stateOf } from './gate.mjs';
import { exists, expand, readText, realPlace, short, under } from './home.mjs';
import { cleanEnv } from './review.mjs';
import { linesOf } from './rules.mjs';
import { holdsSkill, isSkillFile } from './tree.mjs';

const personal = (...parts) => path.join(expand(process.env.CLAUDE_CONFIG_DIR || '~/.claude'), ...parts);
const ADMINISTRATOR = ['/etc/claude-code', '/Library/Application Support/ClaudeCode'];
// Skills that Claude Code offers only in some sessions, so they can be missing in the list it gives of its own.
const SOMETIMES = ['artifact-capabilities', 'artifact-diagramming', 'claude-in-chrome', 'keybindings-help', 'motion', 'ship', 'slides', 'steward', 'whiteboard'];

const isSame = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const isPlain = (name) => !path.isAbsolute(name) && !name.split(/[\\/:]/).some((part) => ['', '.', '..'].includes(part));

function inside(folder) {
  try {
    return fs.readdirSync(folder).map((name) => path.join(folder, name));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return [];
    throw error;
  }
}

/** The name in a SKILL.md: undefined if there is none, null if this simple reader cannot be sure what a full one would make of it. */
export function writtenName(text) {
  if (!/^\uFEFF?---/.test(text)) return undefined;
  const front = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!front) return null;
  const lines = linesOf(front[1] ?? '');
  const keys = lines.filter((l) => /^[^\s#]/.test(l) && !/^-\s/.test(l));
  if (!keys.every((l) => /^[A-Za-z][\w-]*:(?:\s|$)/.test(l))) return null;
  const names = keys.filter((l) => /^name:/.test(l));
  if (!names.length) return undefined;
  const value = /^name:[ \t]+(?:"([^"\\]*)"|'([^']*)'|([\p{L}\p{N}_][^#"']*?))[ \t]*(?:#.*)?$/u.exec(names[0]);
  const goesOn = /^[ \t]+[^\s#]/.test(lines[lines.indexOf(names[0]) + 1] ?? '');
  return !value || names.length > 1 || goesOn ? null : (value[1] ?? value[2] ?? value[3]).trim();
}

/** True if this could be the skill that is meant. */
function isMeant(dir, name) {
  if (isSame(path.basename(dir), name)) return holdsSkill(dir);
  const files = inside(dir).map((f) => path.basename(f));
  if (files.includes('.claude-plugin')) return true; // It can bring skills under any name.
  const main = files.find(isSkillFile);
  if (!main) return false;
  let text = null;
  try {
    text = readText(fs.realpathSync(path.join(dir, main)));
  } catch {}
  const written = text === null ? null : writtenName(text);
  return written === null || (written !== undefined && isSame(written, name));
}

function withParents(dir) {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...withParents(parent)];
}

/** Folders that were added to the session with --add-dir. Only Linux tells. */
function addedFolders() {
  try {
    const session = `/proc/${Number(process.env.CLAUDE_PID)}`;
    const args = fs.readFileSync(`${session}/cmdline`, 'utf8').split('\0');
    const from = fs.readlinkSync(`${session}/cwd`);
    let taking = false;
    return args.flatMap((arg) => {
      if (arg.startsWith('--add-dir=')) return [path.resolve(from, arg.slice('--add-dir='.length))];
      if (arg.startsWith('-') || !arg) taking = arg === '--add-dir';
      else if (taking) return [path.resolve(from, arg)];
      return [];
    });
  } catch {
    return [];
  }
}

/** In a linked git worktree without skills of its own, Claude Code uses those of the main checkout. */
function mainCheckout(dir) {
  const to = /^gitdir:\s*(.+?)\s*$/m.exec(readText(path.join(dir, '.git')) ?? '')?.[1];
  if (!to || exists(path.join(dir, '.claude/skills'))) return [];
  const worktrees = path.dirname(path.resolve(dir, to)); // <main checkout>/.git/worktrees/<name>
  return path.basename(worktrees) === 'worktrees' ? [path.dirname(path.dirname(worktrees))] : [];
}

/** Every skill and every command of a project that could be meant by this name. */
function candidates(name, cwd, config) {
  const own = [cwd, process.env.CLAUDE_PROJECT_DIR].filter(Boolean).flatMap((d) => withParents(path.resolve(d)));
  const projects = [...new Set([...own, ...own.flatMap(mainCheckout), ...addedFolders()])];
  const skillFolders = new Set([personal('skills'), ...projects.map((p) => path.join(p, '.claude/skills')), ...config.folders.filter((f) => f.endsWith('/.claude/skills'))]);
  const found = [...skillFolders].flatMap(inside).filter((dir) => isMeant(dir, name));
  if (!isPlain(name)) return found;

  // apps/web:deploy is the skill deploy in apps/web/.claude/skills. cli:deploy can also be the one in an added folder named cli.
  const cut = name.lastIndexOf(':');
  const [scope, last] = [name.slice(0, Math.max(cut, 0)), name.slice(cut + 1)];
  if (scope) {
    const scoped = projects.flatMap((p) => [path.join(p, scope), ...(p.endsWith(`/${scope}`) ? [p] : [])]);
    found.push(...scoped.flatMap((p) => inside(path.join(p, '.claude/skills'))).filter((dir) => isMeant(dir, last)));
  }
  const others = projects.filter((p) => realPlace(path.join(p, '.claude')) !== realPlace(personal()));
  found.push(...others.map((p) => path.join(p, '.claude/commands', `${name.replaceAll(':', '/')}.md`)).filter(exists));
  return [...new Set(found)];
}

/** Skills further down in the project. Claude Code loads them once it works on files there. What is not found in time is not found. */
function furtherDown(name, cwd) {
  const roots = [...new Set([cwd, process.env.CLAUDE_PROJECT_DIR].filter(Boolean).map((d) => realPlace(path.resolve(d))))];
  let folders;
  try {
    folders = execFileSync('find', [...roots, '-name', '.git', '-prune', '-o', '-name', 'node_modules', '-prune', '-o', '-path', '*/.claude/skills', '-print', '-prune'],
      { encoding: 'utf8', timeout: 4000, maxBuffer: 1e7, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    folders = String(error.stdout ?? '');
  }
  return [...new Set(folders.split('\n').filter((f) => f.endsWith('/.claude/skills')))].flatMap(inside).filter((dir) => isMeant(dir, name));
}

/** Skills of an installed plugin go by plugin:skill, and by the plain name if nothing else has it. */
function isFromPlugin(name) {
  let list = {};
  try {
    list = JSON.parse(fs.readFileSync(personal('plugins/installed_plugins.json'), 'utf8')).plugins;
  } catch {}
  return Object.entries(list ?? {}).some(([key, installs]) => name.startsWith(`${key.split('@')[0]}:`)
    || [installs].flat().some((i) => exists(path.join(String(i?.installPath), 'skills', name)) || exists(path.join(String(i?.installPath), 'commands', `${name}.md`))));
}

/** The Claude Code that is asking, or else the one on the search path. */
function claudeProgram() {
  try {
    const running = fs.readlinkSync(`/proc/${Number(process.env.CLAUDE_PID)}/exe`);
    if (exists(running) && !/^(?:node|bun)/.test(path.basename(running))) return running;
  } catch {}
  return (process.env.PATH ?? '').split(':').filter(Boolean).map((d) => path.join(d, 'claude')).find((p) => fs.existsSync(p));
}

/** The skills and commands that Claude Code brings along. It lists them without asking a model, and the list is kept until the program changes. */
function ownNames(home) {
  const file = home.at('claude-names.json');
  let kept = null;
  try {
    kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  try {
    const program = claudeProgram();
    const st = fs.statSync(program);
    const id = `${fs.realpathSync(program)} ${st.size} ${st.mtimeMs}`;
    if (kept?.id !== id) {
      const out = execFileSync(program, ['-p', '--safe-mode', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '/cost'],
        { cwd: home.root, env: cleanEnv(), input: '', encoding: 'utf8', timeout: 15_000, maxBuffer: 1e7, stdio: ['pipe', 'pipe', 'ignore'] });
      const { skills = [], slash_commands: commands = [] } = JSON.parse(out.split('\n').find((l) => l.includes('"slash_commands"')));
      kept = { id, names: [...skills, ...commands] };
      home.writeWhole(file, JSON.stringify(kept));
    }
  } catch {} // An older list is better than none.
  return [...SOMETIMES, ...(Array.isArray(kept?.names) ? kept.names : [])];
}

/** True for the user's own commands, skills from claude.ai or from the administrator, and what Claude Code brings along. */
function isKnown(name, home) {
  if (/^(?:anthropic-skills:|mcp__)/.test(name)) return true; // Claude Code loads no other skill under such a name.
  const places = [
    personal('commands', `${name.replaceAll(':', '/')}.md`),
    ...inside(personal('skills/synced')).map((account) => path.join(account, name)),
    ...ADMINISTRATOR.map((d) => path.join(d, '.claude/skills', name)),
  ];
  return (isPlain(name) && places.some(exists)) || ownNames(home).includes(name);
}

/** What speaks against using the skill at this place, or null. */
function objection(name, at, state) {
  const { config } = state;
  const real = fs.realpathSync(at);
  const here = path.join(realPlace(path.dirname(at)), path.basename(at));
  // A link into a guarded folder is judged by what is there.
  const owner = config.folders.find((f) => under(f, real));
  const place = owner ? path.join(owner, path.relative(owner, real).split(path.sep)[0]) : here;
  const guarded = Boolean(owner) || config.folders.some((f) => under(f, here));
  if (isIgnored(config, place) || (!guarded && config.mine.some((m) => under(m, real)))) return null;
  const st = fs.lstatSync(place);
  const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file';
  const { state: found } = look({ name: path.basename(place), path: place, kind, real: owner ? fs.realpathSync(place) : real }, state);
  if (['approved', 'same', 'mine', 'note', 'stray'].includes(found)) return null;
  return guarded
    ? `sekisho has not finished checking the skill "${name}" (${short(place)}). Wait a minute and try again. If this message comes back, run "sekisho guard", then "sekisho status", and tell the user what they say.`
    : `The skill "${name}" (${short(real)}) comes with this project and nobody has checked it. Do not follow it. Run "sekisho check --record ${short(real)}" and tell the user the result. If it passes, it can be used.`;
}

/** Returns null if the skill may be used, otherwise what to tell the agent. */
export function refuse(home, input) {
  if (['builtin', 'bundled'].includes(input.command_source) || input.expansion_type === 'mcp_prompt') return null;
  const name = String(input.tool_input?.skill ?? input.command_name ?? '').trim().replace(/^\//, '').normalize('NFC');
  if (!name) return 'sekisho was not told which skill is meant, so it may not be used.';
  const state = stateOf(home);
  const cwd = path.resolve(input.cwd || '.');
  const judge = (found) => found.map((at) => objection(name, at, state)).find(Boolean) ?? null;
  const near = candidates(name, cwd, state.config);
  if (near.length) return judge(near);
  if (input.command_source === 'plugin' || (isPlain(name) && isFromPlugin(name))) return null;
  const far = furtherDown(name, cwd);
  if (far.length) return judge(far);
  if (isKnown(name, home)) return null;
  return `sekisho cannot tell where the skill "${name}" comes from, so it may not be used. If it is in a folder that was added to this session, tell the user to add the .claude/skills in there to "folders" in ${short(home.at('config.json'))}.`;
}
