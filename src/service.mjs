// Runs the watcher in the background with systemd.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expand } from './home.mjs';

const NAME = 'sekisho.service';
const FILE = () => path.join(process.env.XDG_CONFIG_HOME ? expand(process.env.XDG_CONFIG_HOME) : expand('~/.config'), 'systemd/user', NAME);
const systemctl = (...args) => execFileSync('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
const quote = (s) => `"${String(s).replace(/%/g, '%%').replace(/["\\]/g, '\\$&')}"`;

/** Only the folders the reviewers and git are in, not the whole PATH of the terminal this was started from. */
function searchPath() {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  const needed = ['claude', 'codex', 'git'].map((name) => dirs.find((d) => fs.existsSync(path.join(d, name))));
  return [...new Set([path.dirname(process.execPath), ...needed.filter(Boolean), '/usr/local/bin', '/usr/bin', '/bin'])].join(':');
}

// What the reviewers need to find their login and the way out.
const PASSED_ON = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS'];

export function unitText(script) {
  const set = Object.entries({ PATH: searchPath(), ...(process.env.SEKISHO_HOME ? { SEKISHO_HOME: expand(process.env.SEKISHO_HOME) } : {}), ...Object.fromEntries(PASSED_ON.filter((n) => process.env[n]).map((n) => [n, process.env[n]])) });
  return `[Unit]
Description=sekisho: checks agent skills before they can be used
StartLimitIntervalSec=0

[Service]
ExecStart=${quote(process.execPath)} ${quote(script)} watch
${set.map(([name, value]) => `Environment=${quote(`${name}=${value}`)}`).join('\n')}
Restart=always
RestartSec=5
UMask=0077
Nice=5

[Install]
WantedBy=default.target
`;
}

export function supported() {
  if (process.platform !== 'linux') return false;
  try {
    systemctl('show-environment');
    return true;
  } catch {
    return false;
  }
}

export function start(script) {
  const file = FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, unitText(script), { mode: 0o600 }); // The address of a proxy can contain a password.
  systemctl('daemon-reload');
  systemctl('enable', NAME);
  systemctl('restart', NAME);
  return file;
}

export const stop = () => systemctl('disable', '--now', NAME);
