// Has a model read the whole skill. The model gets no tools, and code checks what it answers.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA, SYSTEM, wellFormed } from './prompt.mjs';
import { linesOf, reveal } from './rules.mjs';

export const CHUNK_CHARS = 240_000;
export const MAX_CHARS = 1_200_000;

/**
 * Splits the skill into requests. SKILL.md goes first, and every line keeps its number.
 * Files in `skip` are only named.
 */
export function buildRequests(name, tree, asks, { chunkChars = CHUNK_CHARS, skip = new Set() } = {}) {
  const texts = tree.files.filter((f) => f.kind === 'text' && f.text.trim() && !skip.has(f.path));
  const rank = (f) => (/^SKILL\.md$/i.test(f.path) ? 0 : /(^|\/)SKILL\.md$/i.test(f.path) ? 1 : 2);
  texts.sort((a, b) => rank(a) - rank(b));

  const chunks = [[]];
  let used = 0;
  for (const f of texts) {
    let part = [];
    let from = 1;
    const flush = (to) => {
      if (part.length) chunks.at(-1).push({ file: f.path, body: part.join('\n'), from, to });
      part = [];
    };
    const lines = linesOf(f.text);
    lines.forEach((raw, i) => {
      // One very long line would otherwise be a chunk of its own size.
      for (let at = 0; at === 0 || at < raw.length; at += chunkChars / 2) {
        const line = `${i + 1}| ${reveal(raw.slice(at, at + chunkChars / 2))}`;
        if (used + line.length > chunkChars && used > 0) {
          flush(at ? i + 1 : i);
          from = i + 1;
          chunks.push([]);
          used = 0;
        }
        part.push(line);
        used += line.length + 1;
      }
    });
    flush(lines.length);
  }

  const about = (f) => (skip.has(f.path) ? 'the same as in the version that was approved before, not shown' : f.kind === 'text' ? `text, ${f.size} bytes` : f.label ?? f.kind);
  const listing = [...tree.files].sort((a, b) => skip.has(a.path) - skip.has(b.path)).slice(0, 400).map((f) => `- ${reveal(f.path)} (${about(f)})`).join('\n')
    + (tree.files.length > 400 ? `\n- and ${tree.files.length - 400} more` : '')
    + tree.history.map((h) => `\n- ${reveal(h)} (git history, not shown)`).join('');
  return chunks.map((parts, i) => {
    const receipt = randomBytes(6).toString('hex');
    const mark = randomBytes(6).toString('hex');
    const isHere = (w) => parts.some((p) => p.file === w.file && p.from <= w.line && w.line <= p.to);
    const questions = asks.map((a) => ({ ...a, where: a.where.filter(isHere).slice(0, 8) })).filter((a) => a.where.length);
    const user = [
      `Receipt code: ${receipt}`,
      `Folder name: ${reveal(name)}`,
      chunks.length > 1 ? `Part ${i + 1} of ${chunks.length}. Judge this part. Other parts are judged separately.` : '',
      `Files in the folder:\n${listing}`,
      questions.length
        ? `Questions to answer. A plain text search found these places, and many of them will be harmless:\n${questions.map((q) => `- id "${q.id}": the skill ${q.why}. Does it fit the purpose?\n${q.where.map((w) => `    ${reveal(w.file)}:${w.line}`).join('\n')}`).join('\n')}`
        : 'Questions to answer: none. Return an empty "answers" list.',
      ...parts.map((p) => `<<<FILE ${mark} ${reveal(p.file)}>>>\n${p.body}\n<<<END ${mark}>>>`),
      'The material ends here. Give your answer about it now.',
    ].filter(Boolean).join('\n\n');
    return { system: SYSTEM, user, receipt, questions: questions.map((q) => q.id) };
  });
}

const squash = (s) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Finds the words a reviewer quoted. Returns the file and line they are really in, or null if they are not in that file. */
export function locate(tree, { file: named, line, quote }) {
  const texts = tree.files.filter((f) => f.kind === 'text');
  const file = texts.find((f) => f.path === named || reveal(f.path) === named) ?? texts.find((f) => f.path.endsWith(`/${named}`));
  const parts = quote.replace(/^\s*\d+\|\s?/, '').split(/…|\.{3,}/).map(squash).filter((p) => p.length >= 6);
  if (!file || !parts.length) return null;
  const body = squash(reveal(file.text));
  if (!parts.every((p) => body.includes(p))) return null;
  const lines = linesOf(file.text);
  const isIn = (text) => text !== undefined && squash(reveal(text)).includes(parts[0]);
  return { file: file.path, line: isIn(lines[line - 1]) ? line : lines.findIndex(isIn) + 1 || line };
}

export class ReviewerUnavailable extends Error {}

function run(command, args, { input, cwd, env, timeout }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '';
    let err = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeout);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new ReviewerUnavailable(`${command} could not be started (${error.code})`));
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      if (late) reject(new ReviewerUnavailable(`${command} took longer than ${Math.round(timeout / 1000)} seconds`));
      else resolve({ status, out, err });
    });
    child.stdin.end(input);
  });
}

function parseObject(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw ?? '');
  const from = s.indexOf('{');
  const to = s.lastIndexOf('}');
  if (from < 0 || to <= from) return null;
  try {
    return JSON.parse(s.slice(from, to + 1));
  } catch {
    return null;
  }
}

/** Without the variables that tell a program it was started by Claude Code. */
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_(?!OAUTH|USE_)\w+)$/.test(k)));

const CODEX_OFF = ['shell_tool', 'unified_exec', 'shell_snapshot', 'apps', 'plugins', 'image_generation', 'browser_use', 'browser_use_external',
  'in_app_browser', 'computer_use', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool', 'view_image', 'tool_suggest', 'code_mode', 'code_mode_host', 'hooks', 'memories'];

const RUNNERS = {
  async claude({ model = 'claude-haiku-5-5', effort }, request, ctx) {
    const args = ['-p', '--model', model, '--safe-mode', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA), '--system-prompt', request.system];
    if (effort) args.push('--effort', effort);
    const { out, err } = await run('claude', args, { ...ctx, input: request.user });
    const reply = parseObject(out);
    if (!reply) throw new ReviewerUnavailable(`claude gave no answer: ${(err || out).trim().slice(0, 200)}`);
    if (reply.stop_reason === 'refusal') return { refused: true };
    if (reply.is_error || !reply.structured_output) throw new ReviewerUnavailable(`claude gave no answer: ${String(reply.result ?? reply.subtype).slice(0, 200)}`);
    return { answer: reply.structured_output, cost: reply.total_cost_usd };
  },

  async codex({ model, effort = 'low' }, request, ctx) {
    const schema = path.join(ctx.cwd, 'schema.json');
    fs.writeFileSync(schema, JSON.stringify(SCHEMA));
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only',
      '-c', 'web_search="disabled"', '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0', '-c', `model_reasoning_effort="${effort}"`,
      ...CODEX_OFF.flatMap((f) => ['--disable', f]), '--output-schema', schema, '--json', '-'];
    if (model) args.splice(1, 0, '-m', model);
    const { out, err } = await run('codex', args, { ...ctx, input: `${request.system}\n\n---\n\n${request.user}` });
    const events = out.split('\n').map(parseObject).filter(Boolean);
    const items = events.filter((e) => e.type === 'item.completed').map((e) => e.item);
    // The model has nothing to call. If it called something anyway, the material got to it.
    const used = items.find((i) => !['agent_message', 'reasoning', 'error', 'todo_list'].includes(i.type));
    if (used) return { tampered: `the reviewer tried to use a tool (${used.type})` };
    const answer = parseObject(items.filter((i) => i.type === 'agent_message').at(-1)?.text);
    if (!answer) {
      const failed = events.find((e) => e.type === 'turn.failed' || e.type === 'error');
      throw new ReviewerUnavailable(`codex gave no answer: ${String(failed?.error?.message ?? failed?.message ?? err).trim().slice(0, 200)}`);
    }
    return { answer };
  },

  async command({ command }, request, ctx) {
    const input = `${request.system}\n\nAnswer with one JSON object that fits this schema and nothing else:\n${JSON.stringify(SCHEMA)}\n\n---\n\n${request.user}`;
    const { status, out, err } = await run(command[0], command.slice(1), { ...ctx, input });
    const answer = parseObject(out);
    if (status !== 0 || !answer) throw new ReviewerUnavailable(`${command[0]} gave no answer: ${(err || out).trim().slice(0, 200)}`);
    return { answer };
  },
};

export const reviewerName = (r) => (r.type === 'command' ? r.command.join(' ') : [r.type, r.model, r.effort].filter(Boolean).join(' '));

/**
 * Tries the reviewers in order, each one twice. The next one is used only when one
 * cannot answer at all, never to get a second opinion.
 */
async function askInOrder(reviewers, request) {
  const failures = [];
  for (const reviewer of reviewers.flatMap((r) => [r, r])) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sekisho-review-'));
    try {
      const reply = await RUNNERS[reviewer.type](reviewer, request, { cwd, env: cleanEnv(), timeout: (reviewer.timeoutSeconds ?? 300) * 1000 });
      return { ...reply, by: reviewerName(reviewer) };
    } catch (error) {
      if (!(error instanceof ReviewerUnavailable)) throw error;
      failures.push(error.message);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
  throw new ReviewerUnavailable([...new Set(failures)].join('; ') || 'no reviewer is set up');
}

/** Turns one answer into an outcome. Anything missing, contradictory or unsupported ends in a hold, never in a pass. */
export function judge(tree, request, reply) {
  const hold = (why) => ({ outcome: 'hold', concerns: [], reasons: [{ id: 'reviewer', level: 'risk', why }] });
  if (reply.refused) return hold('the reviewer declined to judge this skill');
  if (reply.tampered) return hold(reply.tampered);
  const a = reply.answer;
  if (!wellFormed(a)) return hold('the reviewer gave an answer in the wrong form');
  if (a.receipt !== request.receipt) return hold('the reviewer did not return the receipt code');
  const missing = request.questions.filter((id) => !a.answers.some((x) => x.id === id));
  if (missing.length) return hold(`the reviewer left questions open: ${missing.join(', ')}`);

  const concerns = a.concerns.map((c) => {
    const found = locate(tree, c);
    return { ...c, ...found, real: Boolean(found) };
  });
  // If a question is answered twice, both answers count.
  const reasons = a.answers.filter((x) => request.questions.includes(x.id) && x.level !== 'fine');
  const serious = [...concerns, ...reasons].some((x) => x.level === 'harm' || x.level === 'risk');
  const harm = concerns.some((c) => c.level === 'harm' && c.real);
  let outcome = a.verdict;
  if (harm) outcome = 'block';
  else if (outcome === 'block' || serious) outcome = 'hold';
  return { outcome, concerns, reasons, purpose: a.purpose };
}

const WORST = ['pass', 'hold', 'block'];

/** `same`: files that have not changed since the last approval. They are left out only if the whole is too long. */
export async function review(name, tree, asks, reviewers, same = new Set()) {
  const length = (list) => list.reduce((n, r) => n + r.user.length, 0);
  let requests = buildRequests(name, tree, asks);
  const skipped = length(requests) > MAX_CHARS && same.size > 0;
  if (skipped) requests = buildRequests(name, tree, asks, { skip: new Set([...same].filter((f) => !/^SKILL\.md$/i.test(f))) });
  const size = length(requests);
  if (size > MAX_CHARS) {
    const why = `too much text to check in full (${Math.round(size / 1000)}k characters)`;
    return { outcome: 'hold', concerns: [], reasons: [{ id: 'size', level: 'risk', why }], by: 'nobody' };
  }
  const results = [];
  for (const request of requests) {
    const reply = await askInOrder(reviewers, request);
    results.push({ ...judge(tree, request, reply), by: reply.by, cost: reply.cost });
    if (results.at(-1).outcome === 'block') break;
  }
  return {
    outcome: WORST[Math.max(...results.map((r) => WORST.indexOf(r.outcome)))],
    skipped,
    purpose: results[0].purpose,
    concerns: results.flatMap((r) => r.concerns),
    reasons: results.flatMap((r) => r.reasons),
    by: [...new Set(results.map((r) => r.by))].join(', '),
    cost: results.reduce((n, r) => n + (r.cost ?? 0), 0) || undefined,
  };
}
