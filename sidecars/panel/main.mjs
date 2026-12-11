/**
 * cc-for-agy 面板 — Antigravity sidecar 后端。
 *
 * 只读展示 ccb.py（cc-for-agy 技能）写在项目 .agy-cc/ 下的协作记录：
 * 名册、留言板、每次运行的任务说明 / 实时事件 / 结果；
 * 写操作只有两个（都要 sidecar 令牌）：修改用户级默认值（~/.agy-cc/config.json），
 * 以及调用 ccb.py stop 停止某个工人。接口约定见 API.md。
 */
import { SidecarApp, Response } from 'sidecar_sdk';
import {
  readFileSync, writeFileSync, existsSync, statSync, readdirSync, openSync, readSync, closeSync,
  mkdirSync, renameSync, unlinkSync,
} from 'node:fs';
import { join, resolve, dirname, basename, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// 版本号只在插件根目录的 plugin.json 里维护
const VERSION = (() => {
  try {
    const v = JSON.parse(readFileSync(resolve(HERE, '..', '..', 'plugin.json'), 'utf-8')).version;
    return typeof v === 'string' && v ? v : '1.3.0';
  } catch { return '1.3.0'; }
})();
// 协作技能的位置：环境变量 > 本插件自带的技能 > 旧技能名 / 旧安装位置（兼容）
const SKILL_MAIN = resolve(HERE, '..', '..', 'skills', 'cc-for-agy');
const SKILL_CANDIDATES = [
  process.env.CCB_SKILL_DIR,
  SKILL_MAIN,
  resolve(HERE, '..', '..', 'skills', 'claude-code-collab'),
  join(homedir(), '.gemini', 'config', 'plugins', 'user-custom', 'skills', 'claude-code-collab'),
].filter(Boolean);
// 都找不到时指向主路径，让「找不到 ccb.py」的提示对新安装的用户是准确的
const SKILL_DIR = SKILL_CANDIDATES.find((d) => existsSync(join(d, 'scripts', 'ccb.py'))) || SKILL_MAIN;
const CCB_PY = join(SKILL_DIR, 'scripts', 'ccb.py');
const HOME_DIR = join(homedir(), '.agy-cc');
const CONFIG_FILE = process.env.CCB_CONFIG || join(HOME_DIR, 'config.json');
const PROJECTS_FILE = process.env.CCB_PROJECTS || join(HOME_DIR, 'projects.json');
const MODELS_FILE = process.env.CCB_MODELS || join(HOME_DIR, 'models.json');
const USAGE_FILE = process.env.CCB_USAGE || join(HOME_DIR, 'usage.json');
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(homedir(), '.claude');
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// 界面语言：auto = 跟随系统语言（默认，配置里不写 lang）
const LANGS = ['auto', 'zh-CN', 'en'];
const BUILTIN = { effort: 'high', model: null, lang: 'auto' };
const MAX_PARALLEL = 3;
const RUNNING = new Set(['starting', 'running']);
const TEAM_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RUN_RE = /^\d{8}-\d{6}-[a-z][a-z0-9_-]{0,31}(?:-\d+)?$/;
const TEXT_CAP = 400_000;          // 单个文本文件最多返回的字符数
const EVENT_CHUNK = 2 * 1024 * 1024; // 每次最多读取的事件字节数
const STR_CAP = 4000;              // 时间线里单个字符串的上限

// ───────────────────────────── 小工具 ─────────────────────────────

function readJson(p, d = null) {
  try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return d; }
}
function statSafe(p) { try { return statSync(p); } catch { return null; } }
/** 按 mtime + 大小缓存的读取：轮询时大部分文件没变，不必每 1.5 秒重新读和解析 */
const fileCache = new Map();
function cached(p, parse) {
  const st = statSafe(p);
  if (!st) { fileCache.delete(p); return undefined; }
  const hit = fileCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.parse === parse) return hit.value;
  let value;
  try { value = parse(readFileSync(p, 'utf-8')); } catch { value = undefined; }
  if (fileCache.size > 2000) fileCache.clear();
  fileCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, parse, value });
  return value;
}
const parseJson = (s) => JSON.parse(s);
const readJsonCached = (p, d = null) => { const v = cached(p, parseJson); return v === undefined ? d : v; };
/** 只读文件开头的必要部分（按字节上限），返回 {text, truncated, length} */
function readText(p, cap = TEXT_CAP) {
  const st = statSafe(p);
  if (!st) return null;
  try {
    const maxBytes = cap * 4; // UTF-8 一个字符最多 4 字节
    if (st.size <= maxBytes) {
      const s = readFileSync(p, 'utf-8');
      return s.length > cap ? { text: s.slice(0, cap), truncated: true, length: s.length } : { text: s, truncated: false, length: s.length };
    }
    const fd = openSync(p, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      readSync(fd, buf, 0, maxBytes, 0);
      return { text: buf.toString('utf-8').slice(0, cap), truncated: true, length: null };
    } finally { closeSync(fd); }
  } catch { return null; }
}
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function clip(s, n = STR_CAP) {
  if (typeof s !== 'string') return s;
  return s.length > n ? s.slice(0, n) + `…（共 ${s.length} 字，已截断）` : s;
}
function clipDeep(v, n = STR_CAP, depth = 0) {
  if (typeof v === 'string') return clip(v, n);
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => clipDeep(x, n, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = clipDeep(x, n, depth + 1);
  return o;
}
function readTail(p, bytes) {
  const st = statSafe(p);
  if (!st || !st.size) return '';
  const start = Math.max(0, st.size - bytes);
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    readSync(fd, buf, 0, buf.length, start);
    let s = buf.toString('utf-8');
    if (start > 0) s = s.slice(s.indexOf('\n') + 1); // 丢掉被截断的首行
    return s;
  } finally { closeSync(fd); }
}
function badRequest(msg, status = 400) {
  return new Response(JSON.stringify({ error: msg }), { contentType: 'application/json; charset=utf-8', status });
}
function fileUri(p) { try { return pathToFileURL(p).href; } catch { return null; } }

/** workspace URI（file:///d%3A/x 或 file:///D:/x）或普通路径 → 绝对路径 */
function toPath(u) {
  if (typeof u !== 'string' || !u) return null;
  let p = null;
  if (/^file:/i.test(u)) {
    try { p = resolve(fileURLToPath(u)); } catch { return null; }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^[a-z]:[\\/]/i.test(u)) {
    return null; // 远程 URI 不支持
  } else if (isAbsolute(u)) {
    p = resolve(u);
  }
  // 拒绝网络路径（\\host\share、//host/share、\\?\ 设备路径）：访问它们会让 Windows 向对方发起 SMB 认证
  if (!p || /^[\\/]{2}/.test(u) || /^[\\/]{2}/.test(p)) return null;
  return p;
}

/** 校验并返回项目根目录：必须是绝对路径且有 .agy-cc/teams */
function projectRoot(q) {
  const root = toPath(q.project);
  if (!root) return { error: '缺少或无效的 project 参数（需要绝对路径）' };
  if (!existsSync(join(root, '.agy-cc', 'teams'))) return { error: `该目录下没有 .agy-cc 协作记录：${root}`, root, empty: true };
  return { root };
}
function teamDir(root, team) {
  if (!TEAM_RE.test(team || '')) return null;
  const d = join(root, '.agy-cc', 'teams', team);
  return existsSync(d) ? d : null;
}

// ───────────────────────────── 默认值 ─────────────────────────────

function loadDefaults() {
  const d = { ...BUILTIN };
  const cfg = readJson(CONFIG_FILE, {});
  if (cfg && typeof cfg === 'object') {
    if (EFFORTS.includes(cfg.effort)) d.effort = cfg.effort;
    if ('model' in cfg && (cfg.model === null || typeof cfg.model === 'string')) d.model = cfg.model || null;
    const lang = normLang(cfg.lang);
    if (lang) d.lang = lang;
  }
  return d;
}
/** 'zh' / 'zh-CN' → 'zh-CN'，'en' → 'en'，'auto' → 'auto'，其它 → null */
function normLang(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s === 'zh' || s === 'zh-CN') return 'zh-CN';
  return LANGS.includes(s) ? s : null;
}
function writeJsonAtomic(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf-8');
  // Windows 上目标文件正被别的进程（如 ccb.py）读取时 rename 偶尔报 EPERM，稍等重试
  for (let i = 0; ; i++) {
    try { renameSync(tmp, p); return; } catch (e) {
      if (i >= 15 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        try { unlinkSync(tmp); } catch { /* 忽略 */ }
        throw e;
      }
      const until = Date.now() + 40 * (i + 1);
      while (Date.now() < until) { /* 短暂同步等待 */ }
    }
  }
}

// ───────────────────────────── 读取协作记录 ─────────────────────────────

function parseBoard(txt) {
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const p = JSON.parse(line);
      if (p && typeof p.seq === 'number' && typeof p.agent === 'string') out.push({ seq: p.seq, agent: p.agent, text: String(p.text ?? ''), time: String(p.time ?? '') });
    } catch { /* 跳过坏行 */ }
  }
  return out;
}
/** 留言板（按 mtime 缓存；返回的数组不要修改） */
const readBoard = (tdir) => cached(join(tdir, 'board.jsonl'), parseBoard) || [];

const MENTION_RE = /(^|[^A-Za-z0-9_-])@([a-z][a-z0-9_-]{0,31}|all|coordinator)(?![A-Za-z0-9_-])/gi;
function mentionsOf(text) {
  const set = new Set();
  for (const m of String(text || '').matchAll(MENTION_RE)) set.add(m[2].toLowerCase());
  return [...set];
}

function runState(meta) {
  const st = meta.state || 'unknown';
  if (!RUNNING.has(st)) return st;
  if (meta.worker_pid) return pidAlive(meta.worker_pid) ? st : 'crashed';
  const age = Date.now() / 1000 - Number(meta.created_ts || 0);
  return age > 90 ? 'crashed' : st;
}

function parseProgressLine(line) {
  line = String(line || '').replace(/\r$/, ''); // ccb.py 在 Windows 上以文本模式写入，行尾是 CRLF
  const m = /^(\d{2}:\d{2}:\d{2}) (\S+)\s+(.*)$/.exec(line);
  return m ? { time: m[1], kind: m[2], text: m[3] } : (line ? { time: '', kind: 'raw', text: line } : null);
}

/** 运行中的工人：从事件尾部判断「思考中」并估算思考 token */
function liveActivity(rdir) {
  const lines = readTail(join(rdir, 'events.jsonl'), 24 * 1024).split('\n').filter(Boolean);
  let thinking = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    let ev;
    try { ev = JSON.parse(lines[i]); } catch { continue; }
    if (ev.type === 'system' && ev.subtype === 'thinking_tokens') { thinking = Math.max(thinking, Number(ev.estimated_tokens) || 0); continue; }
    if (ev.type === 'system' && ['ui_invalidate', 'commands_changed', 'hook_started', 'hook_response', 'session_title_changed'].includes(ev.subtype)) continue;
    if (ev.type === 'rate_limit_event') continue;
    break;
  }
  return thinking;
}

// ───────────────────────────── 实时费用估算 ─────────────────────────────
// 运行结束前 Claude Code 不给费用。这里读它自己的会话记录（~/.claude/projects/<目录>/<会话>.jsonl），
// 按每条回复的 token 用量和公开单价估算；结束后以 Claude Code 给出的 total_cost_usd 为准。

/** 每百万 token 单价：[输入, 输出, 缓存读取相对输入的倍率] */
const PRICES = {
  'fable-5-2': [8, 40, 0.025], 'mythos-5-2': [8, 40, 0.025], 'fable-5-1': [10, 50, 0.025], 'mythos-5-1': [10, 50, 0.025],
  'fable-5': [10, 50, 0.1], 'opus-5-5': [4, 20, 0.05], 'opus-5': [5, 25, 0.1], 'opus-4-8': [5, 25, 0.1], 'opus-4-7': [5, 25, 0.1],
  'opus-4-6': [5, 25, 0.1], 'sonnet-5-5': [2, 10, 0.05], 'sonnet-5': [2, 10, 0.1], 'sonnet-4-6': [3, 15, 0.1],
  'haiku-5-5': [0.1, 0.5, 0.1], 'haiku-4-5': [1, 5, 0.1],
};
function priceOf(model) {
  const m = /^claude-([a-z]+-\d+(?:-\d+)?)/.exec(String(model || ''));
  return m ? PRICES[m[1].replace(/-\d{8}$/, '')] || null : null;
}
function usageCost(model, u) {
  const p = priceOf(model);
  if (!p || !u) return 0;
  let [inp, out, readMul] = p;
  const n = (v) => Number(v) || 0;
  const prompt = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  if (/^claude-haiku-5-5/.test(model) && prompt > 100_000) { inp = 0.5; out = 2.5; }
  const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
  const w5 = cc ? n(cc.ephemeral_5m_input_tokens) : n(u.cache_creation_input_tokens);
  const w1 = cc ? n(cc.ephemeral_1h_input_tokens) : 0;
  const c = (n(u.input_tokens) * inp + n(u.output_tokens) * out + w5 * inp * 1.25 + w1 * inp * 2 + n(u.cache_read_input_tokens) * inp * readMul) / 1e6;
  return c * (u.speed === 'fast' ? 2 : 1);
}

const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const transcriptWhere = new Map(); // 会话 id → 会话记录路径，或 {missUntil} 表示刚找过没找到
function transcriptFiles(sid, cwd) {
  if (!SID_RE.test(String(sid || ''))) return [];
  const base = join(CLAUDE_DIR, 'projects');
  let hit = transcriptWhere.get(sid);
  if (typeof hit !== 'string' || !existsSync(hit)) {
    if (hit && typeof hit === 'object' && hit.missUntil > Date.now()) return [];
    hit = null;
    // Claude Code 的目录名 = 工作目录里所有非字母数字字符换成 -
    const guess = cwd ? join(base, String(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`) : null;
    if (guess && existsSync(guess)) hit = guess;
    else {
      try {
        for (const d of readdirSync(base)) {
          const p = join(base, d, `${sid}.jsonl`);
          if (existsSync(p)) { hit = p; break; }
        }
      } catch { /* 没有会话记录目录 */ }
    }
    transcriptWhere.set(sid, hit || { missUntil: Date.now() + 10_000 });
    if (!hit) return [];
  }
  const files = [hit];
  try { // 子代理（Task 工具）的记录在 <会话>/subagents/ 下，费用也算在这次运行里
    const sub = join(dirname(hit), sid, 'subagents');
    for (const f of readdirSync(sub)) if (f.endsWith('.jsonl')) files.push(join(sub, f));
  } catch { /* 没有子代理 */ }
  return files;
}

/** 增量读取会话记录：文件 → {offset, msgs: Map(消息键 → {ts, model, usage})} */
const transcriptState = new Map();
function scanTranscript(p) {
  const st = statSafe(p);
  if (!st) { transcriptState.delete(p); return null; }
  let s = transcriptState.get(p);
  if (!s || st.size < s.offset) { s = { offset: 0, msgs: new Map(), used: 0 }; transcriptState.set(p, s); }
  s.used = Date.now();
  if (st.size > s.offset) {
    const len = Math.min(8 * 1024 * 1024, st.size - s.offset);
    const buf = Buffer.alloc(len);
    const fd = openSync(p, 'r');
    try { readSync(fd, buf, 0, len, s.offset); } finally { closeSync(fd); }
    let end = buf.lastIndexOf(0x0a);
    if (end < 0) {
      // 一行比 8MB 还长（多半是大段工具输出），这一行不会是回复条目，直接跳过
      if (len < st.size - s.offset) {
        const fd2 = openSync(p, 'r');
        try { const nl = findNewline(fd2, s.offset + len, st.size); if (nl >= 0) s.offset = nl + 1; } finally { closeSync(fd2); }
      }
      return s;
    }
    for (const line of buf.subarray(0, end + 1).toString('utf-8').split('\n')) {
      if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || e.type !== 'assistant' || !e.message || !e.message.usage) continue;
      const key = `${e.message.id || ''}|${e.requestId || ''}`;
      const ts = Date.parse(e.timestamp || '') / 1000;
      // 同一条回复会拆成多条记录，usage 以最后一条为准
      s.msgs.set(key, { ts: isFinite(ts) ? ts : 0, model: e.message.model, usage: e.message.usage });
    }
    s.offset += end + 1;
  }
  return s;
}
setInterval(() => { // 半小时没用到的会话记录状态清掉
  for (const [p, s] of transcriptState) if (Date.now() - s.used > 30 * 60_000) transcriptState.delete(p);
}, 5 * 60_000).unref();

/** 运行中的估算费用（美元），拿不到会话记录时返回 null */
function liveCost(meta) {
  const files = transcriptFiles(meta.session_id || meta.resumed_session, meta.session_cwd || meta.cwd);
  if (!files.length) return null;
  const t0 = Number(meta.created_ts) - 1;
  let sum = 0;
  for (const f of files) {
    const s = scanTranscript(f);
    if (!s) continue;
    for (const m of s.msgs.values()) if (m.ts >= t0) sum += usageCost(m.model, m.usage);
  }
  return Math.round(sum * 10000) / 10000;
}

function runSummary(tdir, runId) {
  const rdir = join(tdir, 'runs', runId);
  const meta = readJsonCached(join(rdir, 'meta.json'), null);
  if (!meta || typeof meta !== 'object') return null;
  const state = runState(meta);
  const running = RUNNING.has(state);
  const created = Number(meta.created_ts) || 0;
  let live = null;
  if (running) { try { live = liveCost(meta); } catch { live = null; } }
  return {
    runId,
    name: meta.name,
    kind: meta.kind,
    role: meta.role,
    mode: meta.mode,
    model: meta.model_used || meta.model || null,
    modelRequested: meta.model || null,
    effort: meta.effort || null,
    state,
    reportStatus: meta.report_status || null,
    summary: meta.summary || '',
    error: meta.error || null,
    createdAt: meta.created_at,
    createdTs: created,
    endedAt: meta.ended_at || null,
    elapsedS: running ? Math.max(0, Date.now() / 1000 - created) : (meta.elapsed_s ?? null),
    turns: meta.num_turns ?? null,
    costUsd: meta.cost_usd ?? null,
    sessionCostUsd: meta.session_cost_usd ?? null,
    liveCostUsd: live,
    agyConversation: meta.agy_conversation || null,
    sessionId: meta.session_id || null,
    resumedSession: meta.resumed_session || null,
    forked: !!meta.forked,
    worktree: meta.worktree || null,
    boardSeqBrief: meta.board_seq_brief ?? null,
    boardSeqResult: meta.board_seq_result ?? null,
    permissionDenials: Array.isArray(meta.permission_denials) ? meta.permission_denials.length : 0,
    timeoutMin: meta.timeout_min ?? null,
    rateLimit: meta.rate_limit || null,
  };
}

/**
 * 把每次运行的 costUsd 统一成「这一次花的钱」。
 * Claude Code 续接同一会话（send）时，total_cost_usd 是整个会话的累计值；
 * 现在 ccb 记录的 cost_usd 已经是单次（另存 session_cost_usd）；早期版本没有 session_cost_usd 的记录，在这里按时间顺序减去前一次的累计值。
 */
function normalizeCosts(runs) {
  const seen = new Map(); // 会话 id → 目前见到的累计费用
  for (const r of [...runs].sort((a, b) => a.createdTs - b.createdTs)) {
    if (r.costUsd == null) continue;
    if (r.sessionCostUsd != null) {
      if (r.sessionId) seen.set(r.sessionId, Math.max(seen.get(r.sessionId) || 0, Number(r.sessionCostUsd) || 0));
      continue;
    }
    const total = Number(r.costUsd) || 0;
    const same = !!r.resumedSession && r.sessionId === r.resumedSession && !r.forked;
    const before = same ? (seen.get(r.sessionId) || 0) : 0;
    r.sessionCostUsd = total;
    r.costUsd = Math.round(Math.max(0, total - before) * 1e6) / 1e6;
    if (r.sessionId) seen.set(r.sessionId, Math.max(before, total));
  }
}

function teamSnapshot(root, team) {
  const tdir = join(root, '.agy-cc', 'teams', team);
  let roster = readJsonCached(join(tdir, 'roster.json'), null);
  if (!roster || typeof roster.workers !== 'object' || roster.workers === null) roster = { workers: {} };
  const board = readBoard(tdir);
  let runIds = [];
  try { runIds = readdirSync(join(tdir, 'runs')).filter((x) => RUN_RE.test(x)); } catch { /* 无 runs */ }
  runIds.sort().reverse();
  const runs = runIds.map((id) => runSummary(tdir, id)).filter(Boolean);
  normalizeCosts(runs);
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const costByName = new Map();
  for (const r of runs) {
    const c = (r.costUsd ?? 0) + (RUNNING.has(r.state) ? (r.liveCostUsd ?? 0) : 0);
    costByName.set(r.name, (costByName.get(r.name) || 0) + c);
  }

  const workers = [];
  for (const [name, w] of Object.entries(roster.workers || {})) {
    const last = w.last_run ? byId.get(w.last_run) : null;
    let state = w.state || 'unknown';
    if (last) {
      if (RUNNING.has(last.state)) state = last.state;
      else if (RUNNING.has(state)) state = last.state === 'finished' ? 'waiting' : last.state;
    }
    const cur = { };
    if (last && RUNNING.has(last.state)) {
      const rdir = join(tdir, 'runs', last.runId);
      const tail = readTail(join(rdir, 'progress.log'), 4096).split(/\r?\n/).filter(Boolean);
      cur.runId = last.runId;
      cur.state = last.state;
      cur.elapsedS = last.elapsedS;
      cur.activity = parseProgressLine(tail.at(-1));
      cur.thinkingTokens = liveActivity(rdir);
      cur.liveCostUsd = last.liveCostUsd;
    }
    const posts = board.filter((p) => p.agent === name);
    workers.push({
      name,
      state,
      role: w.role || null,
      mode: w.mode || null,
      model: (last && last.model) || w.model || null,
      effort: w.effort || (last && last.effort) || null,
      // 按每次运行的单次费用重新加总（旧版记录里续聊的费用是累计值，名册上的合计会偏大）
      totalCostUsd: costByName.has(name) ? Math.round(costByName.get(name) * 10000) / 10000 : Number(w.total_cost_usd || 0),
      runCount: (w.runs || []).length,
      lastRun: w.last_run || null,
      sessionId: w.session_id || null,
      lastReport: w.last_report || null,
      worktree: w.worktree || null,
      landed: w.landed ?? null,
      createdAt: w.created_at || null,
      updatedAt: w.updated_at || null,
      posts: posts.length,
      lastPostSeq: posts.at(-1)?.seq ?? null,
      current: cur.runId ? cur : null,
    });
  }
  const order = { running: 0, starting: 0, waiting: 1, finished: 1 };
  workers.sort((a, b) => (order[a.state] ?? 2) - (order[b.state] ?? 2) || a.name.localeCompare(b.name));
  const last = board.at(-1);
  return {
    name: team,
    boardHead: last ? last.seq : 0,
    boardCount: board.length,
    lastPostTime: last ? last.time : null,
    workers,
    runs,
  };
}

function listTeams(root) {
  try {
    return readdirSync(join(root, '.agy-cc', 'teams'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && TEAM_RE.test(d.name)).map((d) => d.name).sort();
  } catch { return []; }
}

function latestRateLimit(teams) {
  let best = null;
  for (const t of teams) for (const r of t.runs) {
    const rl = r.rateLimit;
    if (rl && (!best || Number(rl._ts || 0) > Number(best._ts || 0))) best = rl;
  }
  if (!best) return null;
  const w = best.unifiedWindows || {};
  const windows = Object.entries(w).map(([k, v]) => ({ window: k, utilization: v?.utilization ?? null, resetsAt: v?.resetsAt ?? null, status: v?.status ?? null }));
  return { status: best.status || null, type: best.rateLimitType || null, resetsAt: best.resetsAt || null, windows, ts: best._ts || null };
}

// ───────────────────────────── 订阅额度 ─────────────────────────────
// 两个来源，取较新的：
//   1. ccb.py usage（内部跑 claude -p /usage，约 25 秒，不消耗额度）：当前 5 小时窗口 + 本周，带重置时间；
//   2. 工人运行时收到的 rate_limit_event：只有 5 小时窗口，但随运行实时更新。
const USAGE_AUTO_S = 5 * 60;     // 面板开着时，额度数据超过这么久就在后台重新查
let usageJob = null;
let usageError = null;
let usageLastTry = 0;
let lastStatePoll = 0;
function refreshUsage(force = false) {
  if (usageJob) return usageJob;
  usageLastTry = Date.now();
  usageJob = runCcb(['usage', '--json', '--max-age', force ? '0' : String(USAGE_AUTO_S - 30)], 200_000)
    .then((r) => { usageError = r.ok ? null : (r.stderr || r.error || '查询失败').split(/\r?\n/).pop(); return r; })
    .finally(() => { usageJob = null; });
  return usageJob;
}
function maybeRefreshUsage() {
  if (usageJob || Date.now() - usageLastTry < 60_000) return;
  const u = readJsonCached(USAGE_FILE, null);
  const now = Date.now() / 1000;
  const age = u ? now - Number(u.fetched_ts || 0) : Infinity;
  const passed = u && Array.isArray(u.windows) && u.windows.some((w) => w && w.resets_ts && w.resets_ts < now && w.resets_ts > Number(u.fetched_ts || 0));
  if (age > USAGE_AUTO_S || passed) refreshUsage(!!passed);
}
setInterval(() => { if (Date.now() - lastStatePoll < 90_000) maybeRefreshUsage(); }, 30_000).unref();

function quota(teams) {
  const u = readJsonCached(USAGE_FILE, null);
  const wins = u && Array.isArray(u.windows) ? u.windows.filter((w) => w && typeof w === 'object') : [];
  const fetched = u ? Number(u.fetched_ts) || null : null;
  const s = wins.find((w) => w.kind === 'session');
  let session = s ? { pct: num(s.pct), resetsTs: num(s.resets_ts), resetsText: str(s.resets_text) || null, ts: fetched, source: 'usage' } : null;
  const rl = latestRateLimit(teams);
  const five = rl && rl.windows.find((w) => w.window === 'five_hour');
  if (five && five.utilization != null && (!session || Number(rl.ts || 0) > Number(session.ts || 0))) {
    session = { pct: Math.round(Number(five.utilization) * 1000) / 10, resetsTs: num(five.resetsAt) ?? session?.resetsTs ?? null,
      resetsText: null, ts: num(rl.ts), source: 'run' };
  }
  const weeks = wins.filter((w) => w.kind === 'week').map((w) => ({ label: str(w.label) || null, pct: num(w.pct), resetsTs: num(w.resets_ts), resetsText: str(w.resets_text) || null }));
  return { session, weeks, fetchedTs: fetched, status: rl ? rl.status : null, refreshing: !!usageJob, error: usageError };
}

// ───────────────────────────── 模型列表 ─────────────────────────────
let modelsJob = null;
async function loadModels(refresh = false) {
  const c = readJsonCached(MODELS_FILE, null);
  const fresh = c && Array.isArray(c.models) && c.models.length && Date.now() / 1000 - Number(c.fetched_ts || 0) < 24 * 3600;
  if (fresh && !refresh) return { models: c.models, fetchedAt: c.fetched_at || null };
  if (!modelsJob) {
    modelsJob = runCcb(['models', '--json', ...(refresh ? ['--refresh'] : [])], 90_000).finally(() => { modelsJob = null; });
  }
  const r = await modelsJob;
  try {
    const d = JSON.parse(r.stdout || '');
    if (Array.isArray(d.models)) return { models: d.models, fetchedAt: d.fetched_at || null };
  } catch { /* 落到下面 */ }
  // 查询失败时退回旧缓存
  if (c && Array.isArray(c.models)) return { models: c.models, fetchedAt: c.fetched_at || null, stale: true, error: r.stderr || r.error || null };
  return { models: [], error: (r.stderr || r.error || '没有拿到模型列表').split(/\r?\n/).pop() };
}

// ───────────────────────────── 跟随当前对话 ─────────────────────────────

/** 候选项目：当前工作区 + ccb 用过的项目（最近 12 个） */
function candidateProjects(workspaces) {
  const out = [];
  const seen = new Set();
  const add = (p, source) => {
    if (!p || seen.has(p.toLowerCase()) || !existsSync(join(p, '.agy-cc', 'teams'))) return;
    seen.add(p.toLowerCase());
    out.push({ path: p, source });
  };
  for (const u of workspaces.slice(0, 20)) add(toPath(u), 'workspace');
  const pj = readJsonCached(PROJECTS_FILE, {});
  const recent = pj && Array.isArray(pj.projects) ? pj.projects : [];
  for (const r of recent.slice(0, 12)) add(toPath(r?.path), 'recent');
  return out;
}
/** 某个团队最近一次运行的目录名（run id 以时间开头，字典序最大的就是最新的） */
function latestRunId(tdir) {
  try {
    let best = '';
    for (const x of readdirSync(join(tdir, 'runs'))) if (RUN_RE.test(x) && x > best) best = x;
    return best || null;
  } catch { return null; }
}
function followTarget(conversation, workspaces) {
  const projects = candidateProjects(workspaces);
  // 1. 这个对话里启动过的工人：找它最近一次运行所在的项目和团队
  if (/^[0-9a-z-]{8,80}$/i.test(conversation || '')) {
    let best = null;
    for (const p of projects) {
      for (const team of listTeams(p.path)) {
        const tdir = join(p.path, '.agy-cc', 'teams', team);
        let ids = [];
        try { ids = readdirSync(join(tdir, 'runs')).filter((x) => RUN_RE.test(x)); } catch { /* 没有运行 */ }
        for (const id of ids) {
          if (best && id.slice(0, 15) <= best.runId.slice(0, 15)) continue; // 不可能更新，免得读 meta
          const meta = readJsonCached(join(tdir, 'runs', id, 'meta.json'), null);
          if (meta && meta.agy_conversation === conversation) best = { project: p.path, team, runId: id };
        }
      }
    }
    if (best) return { ...best, by: 'conversation' };
  }
  // 2. 对话里还没有工人：当前工作区里最近活动的团队
  const ws = projects.filter((p) => p.source === 'workspace');
  for (const pool of [ws, projects]) {
    let best = null;
    for (const p of pool) {
      for (const team of listTeams(p.path)) {
        const id = latestRunId(join(p.path, '.agy-cc', 'teams', team)) || '';
        if (!best || id > best.runId) best = { project: p.path, team, runId: id };
      }
    }
    if (best) return { project: best.project, team: best.team, runId: best.runId || null, by: pool === ws ? 'workspace' : 'recent' };
  }
  return { project: null, team: null, by: 'none' };
}

// ───────────────────────────── 事件时间线 ─────────────────────────────

function toolResultText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((x) => (x && typeof x === 'object')
      ? (x.type === 'text' ? x.text : x.type === 'image' ? '［图片］' : JSON.stringify(x)) : String(x)).join('\n');
  }
  return c == null ? '' : JSON.stringify(c);
}

/** 把一条 stream-json 事件转成 0..n 个时间线条目 */
const num = (v) => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
const str = (v) => (v == null ? '' : typeof v === 'string' ? v : String(v));
function condense(ev) {
  const ts = num(ev._ts);
  const t = ev.type, st = ev.subtype;
  if (t === 'system') {
    if (st === 'init') {
      return [{ k: 'init', ts, model: str(ev.model), permissionMode: str(ev.permissionMode), tools: Array.isArray(ev.tools) ? ev.tools.length : 0,
        mcp: Array.isArray(ev.mcp_servers) ? ev.mcp_servers.map((m) => str(m && m.name)).filter(Boolean) : [],
        sessionId: str(ev.session_id), cwd: str(ev.cwd), version: str(ev.claude_code_version) || null }];
    }
    if (st === 'thinking_tokens') return [{ k: 'thinking', ts, tokens: Number(ev.estimated_tokens) || 0 }];
    if (st === 'api_retry') return [{ k: 'retry', ts, attempt: num(ev.attempt), maxRetries: num(ev.max_retries), error: str(ev.error), status: num(ev.error_status), delayMs: num(ev.retry_delay_ms) }];
    if (st === 'permission_denied') return [{ k: 'denied', ts, tool: str(ev.tool_name), toolUseId: str(ev.tool_use_id), reason: str(ev.decision_reason_type), message: clip(str(ev.message), 600) }];
    if (st === 'compact_boundary') return [{ k: 'note', ts, code: 'compacted', text: '上下文已压缩' }];
    return [];
  }
  if (t === 'assistant') {
    const out = [];
    for (const c of ev.message?.content || []) {
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text' && c.text?.trim()) out.push({ k: 'text', ts, text: clip(c.text, 20000) });
      else if (c.type === 'thinking' && c.thinking?.trim()) out.push({ k: 'thought', ts, text: clip(c.thinking, 20000) });
      else if (c.type === 'tool_use') out.push({ k: 'tool', ts, id: str(c.id), name: str(c.name), input: clipDeep(c.input, 3000) });
    }
    return out;
  }
  if (t === 'user') {
    const out = [];
    const content = ev.message?.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === 'tool_result') out.push({ k: 'result_of', ts, id: str(c.tool_use_id), error: !!c.is_error, text: clip(toolResultText(c.content)) });
      }
    }
    return out;
  }
  if (t === 'rate_limit_event') {
    const info = ev.rate_limit_info || {};
    if (info.status && info.status !== 'allowed') return [{ k: 'limit', ts, status: str(info.status), type: str(info.rateLimitType), resetsAt: num(info.resetsAt) }];
    return [];
  }
  if (t === 'result') {
    const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : {};
    return [{ k: 'final', ts, subtype: str(st), isError: !!ev.is_error, turns: num(ev.num_turns), costUsd: num(ev.total_cost_usd),
      durationMs: num(ev.duration_ms), apiMs: num(ev.duration_api_ms), stopReason: str(ev.stop_reason) || null,
      usage: { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_input_tokens: num(u.cache_read_input_tokens),
        cache_creation_input_tokens: num(u.cache_creation_input_tokens), output_tokens_details: { thinking_tokens: num(u.output_tokens_details && u.output_tokens_details.thinking_tokens) } },
      denials: Array.isArray(ev.permission_denials) ? ev.permission_denials.map((d) => str(d && d.tool_name)).filter(Boolean) : [] }];
  }
  return [];
}

/** 从 pos 开始找下一个换行符的位置（找不到返回 -1） */
function findNewline(fd, pos, size) {
  const step = 1024 * 1024;
  const buf = Buffer.alloc(step);
  while (pos < size) {
    const n = readSync(fd, buf, 0, Math.min(step, size - pos), pos);
    if (n <= 0) break;
    const i = buf.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return pos + i;
    pos += n;
  }
  return -1;
}

function readEvents(rdir, offset) {
  const p = join(rdir, 'events.jsonl');
  const st = statSafe(p);
  const size = st ? st.size : 0;
  const req = Math.max(0, Number(offset) || 0);
  const reset = req > size; // 文件比上次读到的位置还短：被截断或重写了，从头读
  const off = reset ? 0 : req;
  if (!st || off >= size) return { offset: off, size, items: [], more: false, reset };
  const len = Math.min(EVENT_CHUNK, size - off);
  const buf = Buffer.alloc(len);
  const fd = openSync(p, 'r');
  let lastNl;
  try {
    readSync(fd, buf, 0, len, off);
    lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) {
      // 这一块里没有换行：如果后面还有数据，说明这一行超过了块大小（例如读了图片的 base64），跳过它
      const nl = len < size - off ? findNewline(fd, off + len, size) : -1;
      if (nl < 0) return { offset: off, size, items: [], more: false, reset }; // 最后一行还没写完，等下次
      const mb = Math.max(1, Math.round((nl + 1 - off) / 1024 / 1024));
      return { offset: nl + 1, size, more: nl + 1 < size, reset,
        items: [{ k: 'raw', ts: null, code: 'big_event', mb, text: `（一条约 ${mb} MB 的超大事件已省略，可在事件日志里查看）` }] };
    }
  } finally { closeSync(fd); }
  const chunk = buf.subarray(0, lastNl + 1).toString('utf-8');
  const items = [];
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    let parts;
    try {
      const ev = JSON.parse(line);
      if (!ev || typeof ev !== 'object') continue;
      parts = condense(ev);
    } catch { items.push({ k: 'raw', ts: null, text: clip(line, 600) }); continue; }
    for (const it of parts) {
      const prev = items.at(-1);
      // 连续的 thinking_tokens 合并成一条（tokens 取最大值，记录起止时间）
      if (it.k === 'thinking' && prev && prev.k === 'thinking') {
        prev.tokens = Math.max(prev.tokens, it.tokens);
        prev.tsEnd = it.ts ?? prev.tsEnd;
      } else {
        items.push(it.k === 'thinking' ? { ...it, tsEnd: it.ts } : it);
      }
    }
  }
  const newOff = off + lastNl + 1;
  return { offset: newOff, size, items, more: newOff < size, reset };
}

// ───────────────────────────── Python / ccb.py ─────────────────────────────

let pythonCache = null; // 只缓存成功的结果
function probePython(cmd, pre) {
  return new Promise((done) => {
    let out = '';
    let child;
    try { child = spawn(cmd, [...pre, '-c', 'import sys;print(sys.version_info>=(3,8))'], { windowsHide: true }); } catch { done(false); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 忽略 */ } done(false); }, 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); done(false); });
    child.on('close', (code) => { clearTimeout(timer); done(code === 0 && /True/.test(out)); });
  });
}
async function findPython() {
  if (pythonCache) return pythonCache;
  // 每次都重新读配置：用户运行过 `ccb.py doctor`（会写入 python 字段）之后，不必重启面板
  const cfg = readJson(CONFIG_FILE, {});
  const fromConfig = cfg && typeof cfg === 'object' && typeof cfg.python === 'string' ? cfg.python.trim() : '';
  const cands = [...new Set([process.env.CCB_PYTHON, fromConfig, 'python', 'python3', 'py'].filter(Boolean))];
  for (const c of cands) {
    const pre = c === 'py' ? ['-3'] : [];
    if (await probePython(c, pre)) { pythonCache = { cmd: c, pre }; return pythonCache; }
  }
  return null;
}

async function runCcb(args, timeoutMs = 30000) {
  const py = await findPython();
  if (!py) {
    return {
      ok: false,
      error: '找不到 Python 3.8+：请先在终端用你的 Python 运行一次 `ccb.py doctor`（会把解释器路径写入 ~/.agy-cc/config.json），'
        + '或设置环境变量 CCB_PYTHON 指向 Python 解释器',
    };
  }
  if (!existsSync(CCB_PY)) return { ok: false, error: `找不到 ccb.py：${CCB_PY}` };
  return new Promise((resolveP) => {
    let child;
    try {
      child = spawn(py.cmd, [...py.pre, CCB_PY, ...args], {
        windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', CCB_STDOUT_ENCODING: 'utf-8' },
      });
    } catch (e) { resolveP({ ok: false, error: String(e) }); return; }
    let out = '', err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 忽略 */ } }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveP({ ok: code === 0, code, stdout: out.trim(), stderr: err.trim() });
    });
    child.on('error', (e) => { clearTimeout(timer); resolveP({ ok: false, error: String(e) }); });
  });
}

// ───────────────────────────── 项目列表 ─────────────────────────────

function projectInfo(root, source) {
  const has = existsSync(join(root, '.agy-cc', 'teams'));
  const info = { path: root, name: basename(root) || root, source, hasData: has, teams: 0, running: 0, lastActivity: null };
  if (!has) return info;
  const teams = listTeams(root);
  info.teams = teams.length;
  let latest = 0;
  for (const t of teams) {
    const tdir = join(root, '.agy-cc', 'teams', t);
    const st = statSafe(join(tdir, 'board.jsonl'));
    if (st) latest = Math.max(latest, st.mtimeMs);
    const roster = readJsonCached(join(tdir, 'roster.json'), null);
    for (const w of Object.values((roster && typeof roster.workers === 'object' && roster.workers) || {})) {
      if (!w || !RUNNING.has(w.state) || !RUN_RE.test(String(w.last_run || ''))) continue;
      const meta = readJsonCached(join(tdir, 'runs', w.last_run, 'meta.json'), {});
      if (meta && RUNNING.has(runState(meta))) info.running += 1;
    }
  }
  info.lastActivity = latest ? new Date(latest).toISOString() : null;
  return info;
}

// ───────────────────────────── 路由 ─────────────────────────────

// 面板是只读展示，个别请求出错不应该让整个进程退出
process.on('uncaughtException', (e) => console.error('[cc-for-agy] 未捕获异常：', e));
process.on('unhandledRejection', (e) => console.error('[cc-for-agy] 未处理的 Promise 拒绝：', e));

const app = new SidecarApp();

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/md.js': ['md.js', 'application/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'application/javascript; charset=utf-8'],
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
};
for (const [route, [file, type]] of Object.entries(STATIC)) {
  // 每次从磁盘读取，改前端文件后刷新面板即可生效。
  // 必须兜住异常：SDK 不捕获页面处理函数的错误，抛出会让整个 sidecar 进程崩溃。
  app.page(route, () => {
    try {
      return new Response(readFileSync(join(HERE, file), 'utf-8'), {
        contentType: type, headers: { 'Cache-Control': 'no-store' },
      });
    } catch (e) {
      return new Response(`面板文件读取失败：${file}（${e.code || e.message}）`, { contentType: 'text/plain; charset=utf-8', status: 500 });
    }
  });
}

app.api('/api/info', () => ({
  build: frontBuild(),
  version: VERSION,
  skillDir: SKILL_DIR,
  ccbExists: existsSync(CCB_PY),
  configFile: CONFIG_FILE,
  projectsFile: PROJECTS_FILE,
  conversationId: app.config.conversationId || null,
  efforts: EFFORTS,
  langs: LANGS,
  builtin: BUILTIN,
  maxParallel: MAX_PARALLEL,
}), 'GET');

app.api('/api/projects', (q) => {
  let ws = [];
  try { ws = JSON.parse(q.workspaces || '[]'); } catch { ws = []; }
  const seen = new Set();
  const out = [];
  const add = (p, source) => {
    if (!p) return;
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    try { out.push(projectInfo(p, source)); } catch { /* 某个项目的记录损坏，不影响其他项目 */ }
  };
  for (const u of Array.isArray(ws) ? ws.slice(0, 20) : []) add(toPath(u), 'workspace');
  const pj = readJson(PROJECTS_FILE, {});
  const recent = pj && Array.isArray(pj.projects) ? pj.projects : [];
  for (const r of recent) {
    const p = toPath(r?.path);
    if (p && existsSync(join(p, '.agy-cc', 'teams'))) add(p, 'recent');
  }
  return { projects: out };
}, 'GET');

/**
 * 前端文件的版本号（按大小和修改时间）。面板标签页切走再切回时页面不会重新加载，
 * 前端靠它发现更新：样式变了就热替换，脚本变了就提示刷新。
 */
function frontBuild() {
  const sig = (files) => createHash('sha1').update(files.map((f) => {
    const st = statSafe(join(HERE, f));
    return st ? `${f}:${st.size}:${Math.round(st.mtimeMs)}` : f;
  }).join('|')).digest('hex').slice(0, 10);
  return { css: sig(['styles.css']), js: sig(['index.html', 'i18n.js', 'app.js', 'md.js']) };
}

app.api('/api/state', (q) => {
  const pr = projectRoot(q);
  if (pr.error) {
    if (!pr.empty) return badRequest(pr.error);
    lastStatePoll = Date.now();
    maybeRefreshUsage();
    return { project: pr.root, empty: true, teams: [], config: loadDefaults(), quota: quota([]), build: frontBuild() };
  }
  const root = pr.root;
  lastStatePoll = Date.now();
  maybeRefreshUsage();
  const teams = listTeams(root).map((t) => teamSnapshot(root, t));
  const running = [];
  for (const t of teams) for (const w of t.workers) if (w.current) running.push({ team: t.name, name: w.name, runId: w.current.runId });
  const body = {
    project: root,
    projectName: basename(root),
    maxParallel: MAX_PARALLEL,
    running,
    config: loadDefaults(),
    rateLimit: latestRateLimit(teams),
    quota: quota(teams),
    teams,
    build: frontBuild(), // 参与 etag 计算：前端文件一变，客户端就能收到完整响应
  };
  // etag 不含随时间变化的 elapsedS，避免每次轮询都算作变化
  const etag = createHash('sha1').update(JSON.stringify(body, (k, v) => (k === 'elapsedS' ? undefined : v))).digest('hex').slice(0, 16);
  if (q.etag && q.etag === etag && !running.length) return { unchanged: true, etag };
  return { ...body, etag, now: Date.now() / 1000 };
}, 'GET');

app.api('/api/board', (q) => {
  const pr = projectRoot(q);
  if (pr.error) return badRequest(pr.error);
  const tdir = teamDir(pr.root, q.team);
  if (!tdir) return badRequest('团队不存在');
  const since = Number(q.since) || 0;
  const posts = readBoard(tdir);
  const head = posts.at(-1)?.seq ?? 0;
  const items = posts.filter((p) => p.seq > since).map((p) => ({ ...p, mentions: mentionsOf(p.text) }));
  return { head, total: posts.length, posts: items };
}, 'GET');

app.api('/api/run', (q) => {
  const pr = projectRoot(q);
  if (pr.error) return badRequest(pr.error);
  const tdir = teamDir(pr.root, q.team);
  if (!tdir) return badRequest('团队不存在');
  if (!RUN_RE.test(q.run || '')) return badRequest('run 参数无效');
  const rdir = join(tdir, 'runs', q.run);
  if (!existsSync(rdir)) return badRequest('运行记录不存在', 404);
  const meta = readJson(join(rdir, 'meta.json'), {}) || {};
  const cmd = readJson(join(rdir, 'cmd.json'), null);
  let argv = null;
  if (cmd && Array.isArray(cmd.argv)) {
    // 附加的协作协议很长，单独返回；argv 里用占位符代替
    const i = cmd.argv.indexOf('--append-system-prompt');
    argv = cmd.argv.map((x, j) => (j === i + 1 && i >= 0 ? '<协作协议，见 protocol>' : x));
  }
  const protocolIdx = cmd?.argv ? cmd.argv.indexOf('--append-system-prompt') : -1;
  const progress = readText(join(rdir, 'progress.log'), 200_000);
  const stderr = readText(join(rdir, 'stderr.log'), 20_000);
  const structured = readJson(join(rdir, 'structured.json'), null);
  const files = {};
  for (const f of ['prompt.md', 'result.md', 'progress.log', 'events.jsonl', 'meta.json', 'stderr.log', 'structured.json', 'land.patch']) {
    const p = join(rdir, f);
    if (existsSync(p)) files[f] = { path: p, uri: fileUri(p), size: statSafe(p)?.size ?? 0 };
  }
  // 费用要和同会话的其他运行一起换算成单次费用
  let summary = runSummary(tdir, q.run);
  if (summary && summary.sessionId) {
    let ids = [];
    try { ids = readdirSync(join(tdir, 'runs')).filter((x) => RUN_RE.test(x) && x !== q.run); } catch { /* 忽略 */ }
    const peers = ids.map((id) => {
      const m = readJsonCached(join(tdir, 'runs', id, 'meta.json'), null);
      return m && m.session_id === summary.sessionId ? runSummary(tdir, id) : null;
    }).filter(Boolean);
    normalizeCosts([...peers, summary]);
  }
  return {
    summary,
    meta,
    prompt: readText(join(rdir, 'prompt.md')),
    result: readText(join(rdir, 'result.md')),
    structured,
    progress: progress ? progress.text.split(/\r?\n/).filter(Boolean).map(parseProgressLine) : [],
    stderr: stderr ? stderr.text : '',
    argv,
    cwd: cmd?.cwd || null,
    protocol: protocolIdx >= 0 ? cmd.argv[protocolIdx + 1] : null,
    files,
    dir: rdir,
    dirUri: fileUri(rdir),
  };
}, 'GET');

app.api('/api/events', (q) => {
  const pr = projectRoot(q);
  if (pr.error) return badRequest(pr.error);
  const tdir = teamDir(pr.root, q.team);
  if (!tdir) return badRequest('团队不存在');
  if (!RUN_RE.test(q.run || '')) return badRequest('run 参数无效');
  const rdir = join(tdir, 'runs', q.run);
  const meta = readJsonCached(join(rdir, 'meta.json'), {}) || {};
  const res = readEvents(rdir, q.offset);
  return { ...res, state: runState(meta) };
}, 'GET');

app.api('/api/config', () => ({ defaults: loadDefaults(), builtin: BUILTIN, efforts: EFFORTS, langs: LANGS, file: CONFIG_FILE }), 'GET');

app.api('/api/models', async (q) => loadModels(q.refresh === '1' || q.refresh === 'true'), 'GET');

app.api('/api/follow', (q) => {
  let ws = [];
  try { ws = JSON.parse(q.workspaces || '[]'); } catch { ws = []; }
  return followTarget(String(q.conversation || ''), Array.isArray(ws) ? ws.filter((x) => typeof x === 'string') : []);
}, 'GET');

// 写操作必须有宿主令牌：SDK 在没有令牌时会放行 POST，这里自己再挡一次
const HAS_TOKEN = !!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
const noToken = () => badRequest('面板没有安全令牌，拒绝写操作', 403);

app.api('/api/config', (data) => {
  if (!HAS_TOKEN) return noToken();
  let cfg = readJson(CONFIG_FILE, {});
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  if (data.reset) {
    // 只重置思考强度和模型；ccb.py doctor 记录的 python、界面语言 lang 等其它字段保留
    delete cfg.effort;
    delete cfg.model;
    writeJsonAtomic(CONFIG_FILE, cfg);
    return { ok: true, defaults: loadDefaults() };
  }
  if ('effort' in data) {
    if (!EFFORTS.includes(data.effort)) return badRequest(`effort 只能是 ${EFFORTS.join(' / ')}`);
    cfg.effort = data.effort;
  }
  if ('model' in data) {
    const m = data.model == null ? '' : String(data.model).trim();
    if (m && !/^[A-Za-z0-9._\-[\]]{1,80}$/.test(m)) return badRequest('模型名只能包含字母、数字和 . _ - [ ]');
    cfg.model = m && m.toLowerCase() !== 'default' ? m : null;
  }
  if ('lang' in data) {
    // 空 / null / auto：删掉 lang，回到跟随系统语言
    const raw = data.lang == null ? '' : String(data.lang).trim();
    const lang = raw ? normLang(raw) : 'auto';
    if (!lang) return badRequest(`lang 只能是 ${LANGS.join(' / ')}`);
    if (lang === 'auto') delete cfg.lang;
    else cfg.lang = lang;
  }
  writeJsonAtomic(CONFIG_FILE, cfg);
  return { ok: true, defaults: loadDefaults() };
}, 'POST');

app.api('/api/usage', (data) => {
  if (!HAS_TOKEN) return noToken();
  if (!usageJob) refreshUsage(!!data.force);
  return { ok: true, refreshing: true };
}, 'POST');

app.api('/api/stop', async (data) => {
  if (!HAS_TOKEN) return noToken();
  const pr = projectRoot(data);
  if (pr.error) return badRequest(pr.error);
  if (!teamDir(pr.root, data.team)) return badRequest('团队不存在');
  if (!NAME_RE.test(data.name || '')) return badRequest('工人名无效');
  const r = await runCcb(['stop', '--cwd', pr.root, '--team', data.team, '--name', data.name], 40000);
  return { ok: r.ok, message: r.stdout || r.stderr || r.error || '' };
}, 'POST');

app.run();
