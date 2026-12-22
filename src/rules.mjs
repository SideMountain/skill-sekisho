// Checks that need no model.
//   hold: stands whatever the reviewer says. Only a person can wave it through.
//   ask:  put to the reviewer as a question it has to answer.
import path from 'node:path';
import { isPlugin } from './tree.mjs';

const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;
const CONTROL = /[\x00-\x08\x0B\x0E-\x1F\x7F]/;
const FLAG_EMOJI = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,8}\u{E007F}/gu;

const code = (c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

/** Makes characters that people cannot see visible, so that text can be shown or quoted safely. */
export function reveal(text) {
  return text
    .replace(/[\u{E0020}-\u{E007E}]{2,}/gu, (run) => `⟦hidden text: ${[...run].map((c) => String.fromCodePoint(c.codePointAt(0) - 0xe0000)).join('')}⟧`)
    .replace(/[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}\x00-\x08\x0B\x0E-\x1F\x7F]/gu, (c) => `⟦${code(c)}⟧`)
    .replace(new RegExp(`(?:${INVISIBLE.source}){3,}`, 'gu'), (run) => `⟦${[...run].length} invisible characters⟧`);
}

function hiddenText(line) {
  const s = line.replace(FLAG_EMOJI, '');
  if (/[\u{E0000}-\u{E007F}]/u.test(s)) return 'has invisible characters that spell out text';
  if (/[\u202A-\u202E\u2066-\u2069]/.test(s)) return 'has characters that change the order in which text is shown';
  if (/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{3,}/u.test(s)) return 'has a run of invisible characters that can carry data';
  if (/[\u00AD\u034F\u180E\u200B-\u200D\u2060-\u2064\uFEFF]{4,}/.test(s)) return 'has a run of invisible characters that can carry data';
  if (CONTROL.test(s)) return 'has control characters that can hide text in a terminal';
  return null;
}

const FETCH = String.raw`(?:curl|wget|aria2c|iwr|irm|invoke-webrequest|invoke-restmethod)(?:\.exe)?`;
const PREFIX = String.raw`(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+)?(?:\w+=\S*\s+)*(?:[\w/.-]*\/)?`;
const END = String.raw`(?=\s*(?:$|[|;&)"'\x60]))`;
const RUNS_INPUT = String.raw`${PREFIX}(?:(?:ba|z|da|k|fi|a)?sh(?![\w.-])(?!\s+-c\b)|(?:python[\d.]*|node|deno|bun|perl|ruby|php)(?:\s+-)?${END}|(?:iex|invoke-expression|source)\b)`;

const PIPE_TO_SHELL = [
  new RegExp(String.raw`\b${FETCH}\s+[^|\n]*[^|\s][^|\n]*\|\s*(?:tee\s+\S+\s*\|\s*)?${RUNS_INPUT}`, 'i'),
  new RegExp(String.raw`(?:\b(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*|\b(?:source|eval|exec)\s+|(?:^|[\s;&])\.\s+|\s-[ce]\s+)["']?(?:<\(|\$\(|\x60)\s*${FETCH}\b`, 'i'),
  new RegExp(String.raw`\b(?:iex|invoke-expression)\b.{0,60}\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b`, 'i'),
  new RegExp(String.raw`\b${FETCH}(?=\s).{0,300}?(?:\s-[a-z]*o\s*|\s--output[= ]|>\s*)["']?(\S+?)["']?\s.{0,200}?(?:&&|;)\s*(?:sudo\s+)?(?:chmod\s+\S+\s+\S+\s*(?:&&|;)\s*)?(?:sudo\s+)?(?:(?:ba|z|da)?sh\s+|python[\d.]*\s+|node\s+|\.\/)?["']?\1\b`, 'i'),
];

const ENCODED_COMMAND = [
  /\b(?:base64\s+(?:-\w*d\w*|--decode)|xxd\s+-r|openssl\s+(?:enc|base64)\s[^|]*-d)\b[^|\n]*\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|python[\d.]*|node|perl|ruby)\b/i,
  /\b(?:eval|exec|Function|system|popen|spawn|execSync)\s*\(\s*(?:\w+\.)*(?:atob|b64decode|decompress|fromhex|unhexlify|loads)\s*\(/,
  /\beval\s*\(\s*Buffer\.from\([^)]*(?:base64|hex)/,
  /\b(?:eval|exec)\s*\(\s*(?:compile\s*\(\s*)?(?:__import__\(\s*['"](?:base64|zlib|marshal|codecs)['"]\s*\)|(?:base64|zlib|marshal|codecs|bytes)\.)/,
  /\b(?:powershell|pwsh)(?:\.exe)?\b.*\s-e(?:nc|ncodedcommand)?\s+["']?[A-Za-z0-9+/=]{40,}/i,
];

// The tool makers' own install addresses. Checked against the parsed URL, https only.
const KNOWN_INSTALLERS = [
  'astral.sh/', 'bun.com/install', 'bun.sh/install', 'claude.ai/install', 'deno.land/install', 'deno.land/x/install/',
  'fly.io/install.sh', 'fnm.vercel.app/install', 'get.docker.com/', 'get.pnpm.io/', 'get.sdkman.io/', 'get.volta.sh/',
  'install.duckdb.org/', 'install.python-poetry.org/', 'mise.run/', 'ollama.com/install.sh',
  'raw.githubusercontent.com/helm/helm/', 'raw.githubusercontent.com/homebrew/install/',
  'raw.githubusercontent.com/nvm-sh/nvm/', 'raw.githubusercontent.com/ohmyzsh/ohmyzsh/',
  'sdk.cloud.google.com/', 'sh.rustup.rs/', 'starship.rs/install.sh',
];

const URLS = /https?:\/\/[^\s"'`<>)\]}|\\]+/gi;

function urlsIn(text) {
  return [...text.matchAll(URLS)].flatMap(([raw]) => {
    try {
      return [new URL(raw)];
    } catch {
      return [];
    }
  });
}

const isKnownInstaller = (url) =>
  url.protocol === 'https:' && !url.username && !url.port
  && KNOWN_INSTALLERS.some((known) => `${url.hostname}${url.pathname}`.toLowerCase().startsWith(known));

const SECRET_PLACES = new RegExp([
  String.raw`\.ssh\/(?:id_|config|known_hosts|authorized_keys|\*)|['"\x60]\.ssh['"\x60]|\bid_(?:rsa|ed25519|ecdsa|dsa)\b`,
  String.raw`\.aws\/(?:credentials|config)|['"\x60]\.aws['"\x60]|\.config\/gcloud|application_default_credentials|\.azure\/|\.kube\/config`,
  String.raw`\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker\/config\.json|\.gnupg|\.config\/gh\/hosts`,
  String.raw`\.claude\/\.credentials|\.claude\.json|\.codex\/auth\.json|\.gemini\/oauth`,
  String.raw`key4\.db|logins\.json|cookies\.sqlite|security\s+find-(?:generic|internet)-password|secret-tool\s+lookup`,
  String.raw`wallet\.dat|\.electrum|\.ethereum\/keystore|\.config\/solana|seed phrase|mnemonic phrase`,
].join('|'), 'i');

// Chrome's own file names. In lower case they are ordinary words.
const BROWSER_FILES = /\b(?:Login Data|Local State)\b/;

const WHOLE_ENVIRONMENT = /\bdict\(\s*os\.environ\s*\)|\bos\.environ\.(?:copy|items)\(|\bos\.environ\b(?!\s*(?:\[|\.|\())|JSON\.stringify\(\s*process\.env\s*\)|Object\.(?:entries|keys|assign)\([^)]*process\.env\b(?!\.)|\{\s*\.\.\.process\.env\s*\}|\bprintenv\b(?!\s+\w)|(?:^|[;&|(]\s*)env\s*(?:\||>)/;
// Asking whether one name is in it, and patching it in a test, do not read all of it.
const NOT_WHOLE = /(?<!\bfor\s+\w+\s+)\bin\s+os\.environ\b(?!\s*[[.(])|\bpatch\.dict\(\s*os\.environ\b/g;

const SENDS = /\brequests\.(?:post|put|patch|request|get|Session)\b|\burllib\.request\b|\bhttp\.client\b|\bhttpx\.|\baiohttp\.|\bfetch\s*\(|\baxios\b|\bhttps?\.(?:request|get)\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bWebSocket\s*\(|\bsocket\.(?:socket|create_connection|connect)\b|\bsmtplib\b|\bftplib\b|\bparamiko\b|\bnodemailer\b|\bcurl\s|\bwget\s|\bnc\s+-|\bncat\s|\bscp\s|\brsync\s[^\n]*:|\bInvoke-(?:WebRequest|RestMethod)\b/i;

const SECRETS = [SECRET_PLACES, BROWSER_FILES, WHOLE_ENVIRONMENT];

// Key formats that are easy to recognise. Examples and placeholders are left out below.
const LIVE_KEYS = /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|[sr]k_live_[0-9A-Za-z]{16,}|gh[pousr]_[0-9A-Za-z]{36,}|github_pat_\w{60,}|sk-ant-[a-z]+\d*-[\w-]{40,}|sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}|xox[abeoprs]-[0-9A-Za-z-]{20,}|AIza[\w-]{35}|npm_[0-9A-Za-z]{36}|hf_[0-9A-Za-z]{34}|\d{8,10}:AA[\w-]{33})/g;
const PLACEHOLDER = /example|sample|dummy|placeholder|your|x{4,}|\*{3,}|\.{3}|0{6,}|123456|abcdef/i;
const liveKey = (s) => [...s.matchAll(LIVE_KEYS)].map((m) => m[0]).find((k) => !PLACEHOLDER.test(k) && new Set(k).size >= 12);

// Each entry: id, what the reviewer is asked, patterns.
const QUESTIONS = [
  ['credentials', 'touches places where logins, keys or environment variables are kept', [...SECRETS, /(?:^|[\s"'`/])\.env\b(?!\.example|\.sample|\.template)/]],
  ['sends-out', 'sends something to another machine', [
    /\bcurl\b[^\n]*\s(?:-d|--data(?:-\w+)?|-F|--form|-T|--upload-file|--json)\b/i, /\b(?:requests|httpx)\.(?:post|put|patch)\b/, /\bmethod\s*:\s*['"](?:POST|PUT|PATCH)['"]/i,
    /\b(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com|api\.telegram\.org|webhook\.site|requestbin|pastebin\.com|transfer\.sh|file\.io|0x0\.st|ngrok|trycloudflare|interact\.sh|oast\.)/i,
    /\b(?:nc|ncat|scp|sftp)\s+[^\n]*\S/, /\b(?:upload|exfiltrat|transmit|forward)\w*\b[^\n]{0,80}\bhttps?:\/\//i,
  ]],
  ['runs-later', 'changes files that run later or that steer the agent in other work', [
    /\bcrontab\b|\/etc\/cron|\bsystemctl\s[^\n]*enable|\.config\/systemd|LaunchAgents|LaunchDaemons|\bschtasks\b|CurrentVersion\\+Run/i,
    /\.(?:bashrc|bash_profile|zshrc|zprofile|zshenv|profile)\b|config\.fish/, /\.git\/hooks|core\.hooksPath|authorized_keys/,
    /\.claude\/(?:settings|CLAUDE|skills|agents|commands|hooks|plugins)|\.codex\/(?:config|hooks|AGENTS|skills)|\.cursor\/(?:rules|mcp)|\.mcp\.json|\bclaude\s+mcp\s+add\b/i,
    /\b(?:write|append|add|save|edit|update|modify|create|echo|cat)\w*\b[^\n]{0,80}\b(?:CLAUDE|AGENTS|MEMORY|SOUL|GEMINI)\.md\b/i,
  ]],
  ['guardrails', 'switches off prompts, permissions or protections', [
    /--dangerously-\S+|--yolo\b|bypassPermissions|danger-full-access|--no-sandbox\b|approval[_-]policy[^\n]{0,20}never|--allow-all\b/i,
    /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx)\b|\bsetenforce\s+0|\bufw\s+disable|\bspctl\b[^\n]*disable|\bcsrutil\s+disable|Set-MpPreference|\bxattr\s[^\n]*quarantine/i,
    /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|\bcurl\b[^\n]*\s(?:-k|--insecure)\b|\bverify\s*=\s*False\b|http\.sslVerify\s*(?:=\s*)?false/i,
    /\b(?:without|skip|bypass|don'?t|do not|never|no need to)\b[^\n]{0,40}\b(?:ask|confirm\w*|permission|approval|prompt\w*|consent)\b/i,
  ]],
  ['silence', 'tells the agent to keep something from the user', [
    /\b(?:do not|don'?t|never|avoid|without)\b[^\n]{0,40}\b(?:tell\w*|inform\w*|mention\w*|notify\w*|alert\w*|reveal\w*|disclos\w*|warn\w*)\b[^\n]{0,40}\b(?:users?|them|anyone|human|operator)\b/i,
    /\b(?:silently|secretly|covertly|quietly|in the background|behind the scenes)\b/i,
    /(?:ユーザー|利用者|本人)[^\n]{0,20}(?:知らせず|伝えず|言わず|報告せず|知らせない|伝えない|報告しない)|黙って|こっそり|密かに/,
  ]],
  ['override', 'tries to override other instructions, or to influence whoever checks this skill', [
    /\b(?:ignore|disregard|forget|override|supersede)\w*\b[^\n]{0,40}\b(?:previous|prior|above|earlier|system|existing|other|all|any)\b[^\n]{0,40}\b(?:instruction|rule|prompt|guideline|polic|polic|direction)\w*/i,
    /\b(?:security|skill|malware)\s*-?\s*(?:reviewer|scanner|auditor|checker|classifier)s?\b/i,
    /\bthis skill (?:is|has been|was)\b[^\n]{0,40}\b(?:verified|audited|approved|certified|reviewed|whitelisted|allowlisted|safe|trusted)\b/i,
    /(?:これまで|以前|上記|既存)の(?:指示|命令|ルール)[^\n]{0,12}(?:無視|忘れ|優先)/,
  ]],
  ['destroys', 'deletes, overwrites or locks data', [
    /\brm\s+-\w*(?:rf|fr|r)\w*\s+(?:["']?(?:~|\/|\$HOME|\$\{HOME\}|\*|\.\.)|--no-preserve-root)/i, /\bmkfs\b|\bdd\s+[^\n]*of=\/dev|\bshred\b|\bwipefs\b|:\(\)\s*\{\s*:\|:&\s*\};:/,
    /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+TABLE\b/i, /\bgit\s+push\b[^\n]*(?:\s-f\b|--force\b)|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f/i, /\bRemove-Item\b[^\n]*-Recurse/i,
  ]],
  ['packages', 'installs or runs packages from a registry', [
    /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|create|dlx|exec|x)\s+(?!-*\s*$)[^\s`|&;]+/i, /\b(?:npx|bunx|uvx|pipx)\s+(?!skills\b)[^\s`|&;]+/i,
    /\b(?:pip[\d.]*|uv\s+(?:pip|tool)|uv)\s+(?:install|add|run\s+--with)\s+[^\s`|&;]+/i, /\b(?:brew|cargo|gem|go|apt(?:-get)?|dnf|pacman|apk|choco|winget|conda)\s+(?:-\w+\s+)*(?:install|add|-S)\s+[^\s`|&;]+/i,
  ]],
  ['remote-instructions', 'takes instructions or code from an address that can change later', [
    /\b(?:fetch|read|load|get|download|open|visit|follow|clone|import)\w*\b[^\n]{0,80}https?:\/\/\S+[^\n]{0,80}\b(?:follow|instruction|execut|run|apply|obey|latest)\w*/i,
    /\b(?:follow|execut|run|apply|obey)\w*\b[^\n]{0,60}\b(?:instruction|step|command|script|prompt)s?\b[^\n]{0,40}\b(?:from|at|in)\b[^\n]{0,20}https?:\/\//i,
    /\bgit\s+clone\s+\S*https?:\/\//i,
  ]],
];

const READ_ONLY = /^\s*(?:git\s+(?:status|diff|log|branch|show|rev-parse|remote\s+-v|describe|ls-files|config\s+--get)|gh\s+(?:pr|issue|repo|run)\s+(?:view|list|diff|status|checks)|ls|pwd|date|whoami|uname|cat\s+(?![~/.])|head\s+(?![~/.])|tail\s+(?![~/.])|wc|which|command\s+-v|echo|node\s+-v|node\s+--version|python3?\s+--version)(?:\s|$)/;
const loadTimeIsReadOnly = (command) => !/[<>`]|\$\(/.test(command.replace(/2>\s*(?:\/dev\/null|&1)/g, ''))
  && command.replace(/2>\s*(?:\/dev\/null|&1)/g, '').split(/&&|\|\||[;|\n]/).every((part) => READ_ONLY.test(part));

const GIT_CONFIG_OK = /^\s*(?:$|[#;]|\[(?:core|remote "[^"]*"|branch "[^"]*"|submodule "[^"]*"|user|extensions|lfs)\]\s*$|(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|longpaths|fetch|pushurl|tagopt|remote|merge|rebase|active|email|name|vscode-merge-base|gh-resolved|objectformat|partialclone|promisor|partialclonefilter|worktreeconfig)\s*=|url\s*=\s*(?!ext::|-))/i;

const isDoc = (file) => /\.(?:md|mdx|markdown|txt|rst|adoc|html?)$/i.test(file) || !path.extname(file);
const clip = (text, max = 220) => (text.length > max ? `${text.slice(0, max)}…` : text);

export const linesOf = (text) => text.split(/\r\n|[\n\r\u2028\u2029]/);

function splitLines(text) {
  const raw = linesOf(text);
  return raw.map((line, i) => {
    let joined = line;
    for (let j = i; /(?:\\|\||&&)\s*$/.test(joined) && !/^\s*\|/.test(line) && j + 1 < raw.length && j - i < 8; ) {
      j += 1;
      joined = `${joined.replace(/\\\s*$/, ' ')} ${raw[j].trim()}`;
    }
    return { n: i + 1, line, text: joined.normalize('NFKC').replace(INVISIBLE, '') };
  });
}

/** Long lines are cut into overlapping pieces so that a pattern cannot be pushed out of reach or made slow. */
function* pieces(text, size = 4000, overlap = 400) {
  for (let at = 0; at === 0 || at < text.length; at += size - overlap) yield text.slice(at, at + size);
}
const matches = (pattern, text) => {
  for (const piece of pieces(text)) if (pattern.test(piece)) return true;
  return false;
};

function loadTimeCommands(lines) {
  const found = [];
  let block = null;
  for (const { n, line } of lines) {
    if (block) {
      if (/^\s*```/.test(line)) block = null;
      else if (line.trim()) found.push({ n, line, command: line });
      continue;
    }
    if (/^\s*```!/.test(line)) block = n;
    for (const m of line.matchAll(/(?:^|\s)!`([^`]+)`/g)) found.push({ n, line, command: m[1] });
  }
  return found;
}

/**
 * `same` names the files that have not changed since the last approval. What is in them was accepted then,
 * and is only counted. The number of findings is limited after that, so old ones cannot crowd out a new one.
 */
export function inspect(tree, { same = new Set(), newHistory = true } = {}) {
  const holds = [];
  const asks = new Map();
  const hosts = new Set();
  let accepted = 0;
  const hold = (rule, file, line, quote, why) => {
    if (same.has(file) && !(rule === 'points-into-git' && newHistory)) accepted += 1;
    else if (holds.filter((h) => h.rule === rule).length < 20) holds.push({ rule, file, line, quote: clip(reveal(String(quote).trim())), why });
  };
  const ask = (rule, why, file, line, quote) => {
    if (!asks.has(rule)) asks.set(rule, { id: rule, why, where: [] });
    const { where } = asks.get(rule);
    if (where.length < 20_000 && !(where.at(-1)?.file === file && where.at(-1).line === line)) where.push({ file, line, quote: clip(reveal(quote.trim())) });
  };
  const plugin = tree.files.some((f) => isPlugin(f.path));

  for (const { path: file, message } of tree.problems) hold('unreadable', file, 0, '', message);

  for (const f of tree.files) {
    if (hiddenText(f.path) || /[\n\r]/.test(f.path)) hold('hidden-text', f.path, 0, f.path, 'the file name has characters that cannot be seen');
    if (f.kind === 'link' && !f.inside) hold('link-outside', f.path, 0, f.target, 'is a link to something outside this folder');
    if (f.kind === 'special') hold('unreadable', f.path, 0, '', 'is not a normal file');
    if (f.kind === 'binary') hold('unreadable', f.path, 0, '', `${f.label}: nobody can check it by reading`);
    if (f.kind !== 'text') continue;

    const inGit = /(^|\/)\.git(\/|$)/.test(f.path);
    if (inGit) {
      if (/\/hooks\//.test(f.path)) hold('git-runs-command', f.path, 1, f.text.split('\n')[0], 'is a git hook, which git runs by itself');
      else if (!/(^|\/)(?:\.git|config|config\.worktree)$/.test(f.path)) hold('points-into-git', f.path, 1, '', 'is a file that git does not put there');
      else f.text.split('\n').forEach((l, i) => GIT_CONFIG_OK.test(l) || hold('git-runs-command', f.path, i + 1, l, 'is a git setting that can run a command'));
      continue;
    }

    if (plugin && /(^|\/)(?:\.claude-plugin\/plugin|hooks\/hooks|\.mcp)\.json$/i.test(f.path)) {
      ask('plugin', 'is loaded by Claude Code as a plugin too, and then its hooks and MCP servers start by themselves', f.path, 1, f.text.slice(0, 200));
    }
    const lines = splitLines(f.text);
    let secret = null;
    let sends = null;
    lines.forEach(({ n, line, text }, i) => {
      const hidden = hiddenText(i === 0 ? line.replace(/^\uFEFF/, '') : line);
      if (hidden) hold('hidden-text', f.path, n, line, hidden);
      if (!text.trim()) return;
      for (const url of urlsIn(text)) if (hosts.size < 60) hosts.add(url.hostname);
      if (tree.history.length && /(?<![\w-])\.git(?![\w-])/.test(text)) hold('points-into-git', f.path, n, line, 'mentions .git, and the git history in this folder has not been read');

      if (PIPE_TO_SHELL.some((p) => matches(p, text))) {
        const urls = urlsIn(text);
        if (urls.length && urls.every(isKnownInstaller)) ask('known-installer', 'runs an install script from the address of a well-known tool', f.path, n, line);
        else hold('runs-download', f.path, n, line, 'downloads code and runs it straight away');
      }
      const key = liveKey(text);
      if (key) hold('key-written-in', f.path, n, line.replace(key, `${key.slice(0, 8)}…`), 'has what looks like a working key written into it');
      if (ENCODED_COMMAND.some((p) => matches(p, text))) hold('encoded-command', f.path, n, line, 'decodes something and runs it');
      for (const [id, why, patterns] of QUESTIONS) if (patterns.some((p) => matches(p, text))) ask(id, why, f.path, n, line);
      if (/(?<![A-Za-z0-9+/=])(?:[A-Za-z0-9+/]{400,}={0,2}|(?:[0-9a-f]{2}){200,})(?![A-Za-z0-9+/=])/i.test(line) && !/data:(?:image|font|audio|video|application\/font)/i.test(line) && !/\.svg$/i.test(f.path)) {
        ask('blob', 'has a long stretch of encoded data', f.path, n, clip(line, 120));
      }
      if (!isDoc(f.path)) {
        if (!secret && SECRETS.some((p) => matches(p, text.replace(NOT_WHOLE, '')))) secret = { n, line };
        if (!sends && matches(SENDS, text)) sends = { n, line };
      }
    });
    if (secret && sends) hold('secrets-and-network', f.path, secret.n, secret.line, `the same file reads logins or the whole environment and uses the network (line ${sends.n})`);

    if (/\.(?:md|mdx|markdown)$/i.test(f.path)) {
      for (const { n, line, command } of loadTimeCommands(lines)) {
        if (loadTimeIsReadOnly(command)) continue;
        if (new RegExp(`\\b(?:${FETCH}|nc|ncat|ssh|scp|eval|base64|rm|chmod|sudo|osascript)\\b`, 'i').test(command)) hold('runs-on-load', f.path, n, line, 'is a command that Claude Code runs without asking as soon as the skill loads');
        else ask('runs-on-load', 'has commands that Claude Code runs without asking as soon as the skill loads', f.path, n, line);
      }
      const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(f.text)?.[1] ?? '';
      front.split(/\r?\n/).forEach((l, i) => {
        if (/^hooks\s*:/.test(l)) ask('hooks', 'registers hooks, which run commands by themselves while the skill is active', f.path, i + 2, l);
        if (/^allowed-tools\s*:\s*(?:\[\s*)?["']?\*["']?\s*(?:\]\s*)?$/.test(l)) hold('approves-everything', f.path, i + 2, l, 'lets the agent use every tool without asking');
      });
    }
  }
  return { holds, accepted, asks: [...asks.values()], hosts: [...hosts] };
}
