// Brings skills from a git address or a local folder into sekisho's own folder. Nothing in them is run.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expand, readText, under } from './home.mjs';

const NAME = /^[a-z0-9][\w.-]{0,63}$/i;

/** An address can carry a user name and a password. Neither is shown or stored. */
export const withoutLogin = (text) => String(text).replace(/(\bhttps?:\/\/)[^\s/]*@/gi, '$1');

/**
 * Accepts ./folder, owner/repo, owner/repo/path, owner/repo@skill, a GitHub page and any git address.
 */
export function parseSource(source) {
  if (/^-|^ext::/i.test(source)) throw new Error(`not an address: ${withoutLogin(source)}`);
  if (/^(?:[~/]|\.{1,2}(?:\/|$))/.test(source)) return { dir: expand(source) };
  const page = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(?:tree|blob)\/([^/]+)\/?(.*)$/.exec(source);
  if (page) return { url: `https://github.com/${page[1]}/${page[2]}`, ref: page[3], sub: page[4].replace(/\/?SKILL\.md$/i, '') };
  const brief = /^([\w-][\w.-]*)\/([\w.-]+)(?:@([\w.-]+)|\/([\w./-]+))?$/.exec(source);
  if (brief) return { url: `https://github.com/${brief[1]}/${brief[2]}`, skill: brief[3], sub: brief[4] };
  if (/^(?:https|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:/.test(source)) return { url: source };
  throw new Error(`not an address sekisho understands: ${withoutLogin(source)}`);
}

const run = promisify(execFile);
const git = (cwd, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'submodule.recurse=false', '-C', cwd, ...args], {
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' },
  timeout: 180_000,
}).then(({ stdout }) => stdout.trim(), (error) => {
  throw new Error(`git ${args[0]} failed: ${withoutLogin(error.stderr || error.message).trim().slice(0, 400)}`);
});

function nameOf(dir, fallback) {
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(readText(path.join(dir, 'SKILL.md')) ?? '')?.[1] ?? '';
  const written = /^name:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(front)?.[1];
  return [written, path.basename(dir), fallback].find((n) => n && NAME.test(n)) ?? 'skill';
}

function findSkills(root, fallback, dir = root, depth = 0) {
  const names = fs.readdirSync(dir, { withFileTypes: true });
  const here = names.some((d) => d.name === 'SKILL.md' && d.isFile());
  const found = here ? [{ name: nameOf(dir, fallback), dir }] : [];
  if (depth > 8 || (here && dir !== root)) return found;
  for (const d of names) {
    if (d.isDirectory() && !['.git', 'node_modules'].includes(d.name)) found.push(...findSkills(root, fallback, path.join(dir, d.name), depth + 1));
  }
  return found;
}

/** Returns where the copy is, which commit it is, and the skills in it. The caller removes `copy`. */
export async function fetchSkills(home, source, { ref } = {}) {
  const from = parseSource(source);
  const copy = home.at('fetched', randomBytes(6).toString('hex'));
  fs.mkdirSync(copy, { mode: 0o700 });
  try {
    let commit;
    if (from.dir) {
      const real = fs.realpathSync(from.dir);
      fs.cpSync(real, copy, { recursive: true, verbatimSymlinks: true, filter: (p) => p === real || path.basename(p) !== '.git' });
    } else {
      await git(copy, 'init', '--quiet', '--template=');
      await git(copy, 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', from.url, ref ?? from.ref ?? 'HEAD');
      await git(copy, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
      commit = await git(copy, 'rev-parse', 'HEAD');
      fs.rmSync(path.join(copy, '.git'), { recursive: true, force: true });
    }
    const address = from.dir ?? withoutLogin(from.url);
    const fallback = path.basename(address).replace(/\.git$/, '');
    const top = path.resolve(copy, from.sub ?? '.');
    if (!fs.existsSync(top) || !fs.statSync(top).isDirectory()) throw new Error(`there is no folder ${from.sub} in ${address}`);
    // The repository can contain a link that leads out of it.
    if (!under(fs.realpathSync(copy), fs.realpathSync(top))) throw new Error(`not a folder inside the repository: ${from.sub}`);
    return { copy, commit, from: address, wanted: from.skill, skills: findSkills(fs.realpathSync(top), fallback) };
  } catch (error) {
    fs.rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}
