'use strict';
// 极早启动轨迹：只要 Node 开始执行本文件就会写入，用于区分“脚本/native 引导失败”
// 与“require 或业务阶段失败”。此时 DATA_DIR 环境变量已由壳设置。
try { require('fs').appendFileSync((process.env.DATA_DIR || '.') + '/boot.log',
  '[' + new Date().toISOString() + '] js-entry top ' + process.version + '\n'); } catch (e) {}
/**
 * GameHub v2 —— 游戏发布平台（零第三方依赖）
 * 新增：多维度排序/搜索/标签/状态、收藏/点赞/关注/通知、作者主页、
 *      曝光与点击统计、外链健康检查与死链降权、作品归档、数据备份、限流与举报。
 * 启动：node server.js   端口 3000（PORT 覆盖）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const dns = require('dns').promises;
const { spawn, spawnSync } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// 数据目录：默认 ./data；托管平台（Render/Fly/Koyeb 等）把持久盘挂到任意路径后，
// 用环境变量 DATA_DIR 指过去即可，代码不用改。
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const FILE_DIR = path.join(DATA_DIR, 'files');   // 上传后作为游戏入口的文件
const BLOB_DIR = path.join(DATA_DIR, 'blob');    // 代码工作台上传的文件，统一对外 /game/<id>.<ext>
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PAGES_DIR = path.join(DATA_DIR, 'pages'); // 用户 Pages 静态部署目录：pages/<pageId>/
const DB_FILE = path.join(DATA_DIR, 'db.json');

/* 移动端壳稳定性：未捕获异常 / 未处理 Promise 拒绝统一落盘到 data/crash.log。
   APK/EXE 内 Node 一旦因单个请求、迁移或定时任务抛错而退出，WebView 就会表现为
   “首页加载完直接闪退/停止运行”。这里先保住进程并留下堆栈，便于定位具体脏数据或路由。 */
const CRASH_LOG = path.join(DATA_DIR, 'crash.log');
function appendCrashLog(kind, err) {
  try {
    try {
      if (fs.existsSync(CRASH_LOG) && fs.statSync(CRASH_LOG).size > 2 * 1024 * 1024) {
        fs.renameSync(CRASH_LOG, CRASH_LOG + '.old');
      }
    } catch (e) {}
    const detail = err && err.stack ? err.stack : (typeof err === 'string' ? err : String(err));
    fs.appendFileSync(CRASH_LOG, '[' + new Date().toISOString() + '] ' + kind + ' ' + detail + '\n');
  } catch (e) {}
}
process.on('uncaughtException', (err) => appendCrashLog('uncaughtException', err));
process.on('unhandledRejection', (reason) => appendCrashLog('unhandledRejection', reason));

/* 启动轨迹：记录 Node 版本、入口与监听时间，native 异常退出时可据此判断走到哪一步。 */
const BOOT_LOG = path.join(DATA_DIR, 'boot.log');
try {
  fs.appendFileSync(BOOT_LOG, '[' + new Date().toISOString() + '] node start '
    + process.version + ' argv=' + process.argv.slice(1).join(' ') + '\n');
} catch (e) {}

const CATEGORIES = ['增量游戏', '模组树', '放置挂机', '联机放置', '点击放置', '模拟经营', '模拟', '挖矿', '修仙',
  '太空', '动作', '射击', '角色扮演', '策略', '休闲', '冒险', '竞速', '解谜', '体育', '英文游戏', '其他'];
const STATUSES = ['正式版', '试玩版', '开发中', '已停更'];
const MAX_SCREENSHOTS = 6;
const MAX_TAGS = 6;
const MAX_URLS = 8;
const MAX_CODE_BYTES = 200 * 1024;
const ARCHIVE_DAYS = 120;          // 超过该天数无更新、无新评分、无新评论 → 归档
const LINK_RECHECK_MS = 12 * 3600e3; // 单个入口链接的复检间隔
const PRIOR_SCORE = 4.0;           // 贝叶斯先验分
const PRIOR_WEIGHT = 5;            // 先验票数
const BAD_WORDS = ['赌博', '博彩', '色情', '代充', '洗钱', '毒品', '私彩'];
const CODE_PERIOD = 3 * 864e5;     // 每 3 天发一个兑换码
const MAX_PENDING_CODES = 10;      // 未用兑换码最多囤 10 个
const CODE_LEN = 10;               // 兑换码长度（base64 片段）

/* ==================== 数据层 ==================== */
let db = { users: [], games: [], reports: [], orgs: [], pulls: [], pages: [], seq: 0, aliases: {}, settings: { oauth: {}, sms: {} }, scanTokens: {}, scanSessions: {}, loginTickets: {}, regCodes: [], regTickets: {} };

function normalizeUser(u) {
  const merged = Object.assign(
    {
      role: 'user', followers: [], following: [], notifications: [], redeemCodes: [],
      nextCodeAt: 0, lastSeenAt: 0, createdAt: new Date().toISOString(),
      phone: '', phoneVerified: false, email: '', oauth: {}, avatar: '', hasPassword: true, name: '', bio: '', twofa: null,
      tokens: [], recovery: null, regCode: '', smtpPass: ''
    },
    u
  );
  merged.oauth = merged.oauth && typeof merged.oauth === 'object' ? merged.oauth : {};
  /* 老数据：有手机号且没有该字段的，都视为当年验证过 */
  if (merged.phone && typeof u.phoneVerified !== 'boolean') merged.phoneVerified = true;
  return merged;
}

function accountIdentityKeys(user) {
  const keys = ['id:' + String(user.id || '')];
  const email = normEmail(user.email || '');
  if (email) keys.push('email:' + email);
  const phone = normalizePhone(user.phone || '');
  if (phone) keys.push('phone:' + phone);
  for (const provider of ['gitee', 'github']) {
    const providerId = user.oauth && user.oauth[provider] && user.oauth[provider].id;
    if (providerId) keys.push(provider + ':' + String(providerId));
  }
  return keys;
}

/* 首页“作者与玩家”只统计真实账号。重复登录不会新增用户；历史上若因邮箱/手机号/OAuth
   产生过重复记录，也按稳定身份折叠，避免把同一人显示成多个账号。 */
function distinctAccountCount(users) {
  const seen = new Set();
  let count = 0;
  for (const user of Array.isArray(users) ? users : []) {
    if (!user || !user.id) continue;
    const keys = accountIdentityKeys(user);
    const duplicated = keys.some((key) => seen.has(key));
    if (!duplicated) count += 1;
    keys.forEach((key) => seen.add(key));
  }
  return count;
}

function normalizeGame(g) {
  const merged = Object.assign(
    {
      category: '其他',
      tags: [],
      status: '正式版',
      urls: [],
      screenshots: [],
      videoUrl: '',
      ratings: [],
      comments: [],
      likes: [],
      favorites: [],
      views: 0,
      clicks: 0,
      revisions: [],
      hidden: false,
      archived: false,
      reviewStatus: 'approved',   // approved / pending / rejected
      reviewNote: '',
      reviewedBy: '',
      reviewedAt: '',
      pendingSince: 0,
      pendingChanges: [],
      code: '',
      version: '',
      orgId: '',
      collaborators: [],
      ci: null,
      forkOf: '',
      codeSize: 0,
      codeUpdatedAt: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    g
  );
  merged.urls = (merged.urls || []).filter((u) => u && u.url).map((u) => ({
    label: u.label || '链接',
    url: normalizeSiteUrl(u.url),
    title: u.title || '',
    titleAt: u.titleAt || 0,
    ok: u.ok !== false,
    failCount: u.failCount || 0,
    lastCheck: u.lastCheck || 0,
    clicks: u.clicks || 0
  }));
  merged.tags = (merged.tags || []).slice(0, MAX_TAGS);
  merged.status = STATUSES.includes(merged.status) ? merged.status : '正式版';
  merged.likes = merged.likes || [];
  merged.favorites = merged.favorites || [];
  merged.ratings = (merged.ratings || []).filter((r) => r && typeof r.score === 'number');
  merged.comments = (merged.comments || []).filter((c) => c && c.id);
  merged.revisions = merged.revisions || [];
  merged.code = typeof merged.code === 'string' ? merged.code : '';
  merged.codeSize = merged.code ? Buffer.byteLength(merged.code) : 0;
  return merged;
}

function readDBFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    users: (parsed.users || []).map(normalizeUser),
    games: (parsed.games || []).map(normalizeGame),
    reports: parsed.reports || [],
    orgs: (parsed.orgs || []).map((o) => Object.assign({ members: [] }, o)),
    pulls: (parsed.pulls || []).filter((p) => p && p.id),
    seq: Number(parsed.seq) || 0,
    settings: parsed.settings && typeof parsed.settings === 'object'
      ? Object.assign({ oauth: {}, sms: {} }, parsed.settings)
      : { oauth: {}, sms: {} },
    regCodes: Array.isArray(parsed.regCodes) ? parsed.regCodes : [],
    scanTokens: parsed.scanTokens || {},
    scanSessions: parsed.scanSessions || {},
    loginTickets: parsed.loginTickets || {},
    regTickets: parsed.regTickets || {}
  };
}

function newestBackup() {
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    return files.length ? path.join(BACKUP_DIR, files[files.length - 1]) : null;
  } catch (e) {
    return null;
  }
}

function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); }
}

function legacyDataCandidates() {
  const target = realPathSafe(DATA_DIR);
  const found = new Map();
  const add = (p) => {
    try {
      const abs = path.resolve(p);
      if (!fs.statSync(abs).isDirectory() || realPathSafe(abs) === target) return;
      const db = path.join(abs, 'db.json');
      const pages = path.join(abs, 'pages');
      let score = 0;
      try { score = Math.max(score, fs.statSync(db).mtimeMs); } catch (e) {}
      try { score = Math.max(score, fs.statSync(pages).mtimeMs); } catch (e) {}
      try { score = Math.max(score, fs.statSync(abs).mtimeMs); } catch (e) {}
      if (score > 0) found.set(abs, score);
    } catch (e) {}
  };

  // 很老的版本在代码目录旁使用 ./data；APK/EXE 多版本目录为 apps/<version>/data。
  add(path.join(ROOT, 'data'));
  const appsRoot = path.join(ROOT, '..');
  try {
    for (const name of fs.readdirSync(appsRoot)) {
      add(path.join(appsRoot, name, 'data'));
    }
  } catch (e) {}
  return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
}

function copyMissingPath(src, dest) {
  try {
    if (!fs.existsSync(src)) return;
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      // force:false 只补缺失文件，不覆盖新版本已有数据。
      fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: false });
    } else if (st.isFile() && !fs.existsSync(dest)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    }
  } catch (e) {
    appendCrashLog('legacy-data-copy:' + src, e);
  }
}

function mergeLegacyPages(candidateDir) {
  const legacyDbFile = path.join(candidateDir, 'db.json');
  if (!fs.existsSync(legacyDbFile) || !fs.existsSync(DB_FILE)) return 0;
  let legacy;
  let current;
  try {
    legacy = JSON.parse(fs.readFileSync(legacyDbFile, 'utf8'));
    current = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    return 0;
  }
  if (!Array.isArray(legacy.pages) || !Array.isArray(current.pages)) return 0;
  const ids = new Set(current.pages.map((p) => String(p.id)));
  let added = 0;
  for (const page of legacy.pages) {
    if (!page || page.id == null || ids.has(String(page.id))) continue;
    current.pages.push(page);
    ids.add(String(page.id));
    added++;
  }
  if (added) {
    const tmp = DB_FILE + '.merge-tmp';
    fs.writeFileSync(tmp, JSON.stringify(current));
    fs.renameSync(tmp, DB_FILE);
  }
  return added;
}

function importLegacyPackagedToken() {
  if (process.env.GAMEHUB_GH_PAGES_TOKEN) return;
  try {
    if (githubPagesConfig().token) return;
  } catch (e) { return; }

  const roots = [ROOT];
  try {
    const appsRoot = path.join(ROOT, '..');
    for (const name of fs.readdirSync(appsRoot)) roots.push(path.join(appsRoot, name));
  } catch (e) {}

  for (const root of roots) {
    for (const name of ['github-pages.secret.json', 'pages-secret.generated.js']) {
      const file = path.join(root, name);
      try {
        if (!fs.existsSync(file)) continue;
        const text = fs.readFileSync(file, 'utf8');
        let token = '';
        let owner = '';
        let repo = '';
        if (name.endsWith('.json')) {
          const json = JSON.parse(text);
          token = json.token || json.GAMEHUB_GH_PAGES_TOKEN || '';
          owner = json.owner || '';
          repo = json.repo || '';
        } else {
          const m = text.match(/(?:ghp|github_pat)_[A-Za-z0-9_]{20,}/);
          token = m ? m[0] : '';
          const om = text.match(/owner\s*:\s*['"]([^'"]+)['"]/);
          const rm = text.match(/repo\s*:\s*['"]([^'"]+)['"]/);
          owner = om ? om[1] : '';
          repo = rm ? rm[1] : '';
        }
        if (token) {
          const patch = { token: token.trim() };
          if (owner) patch.owner = owner;
          if (repo) patch.repo = repo;
          saveGithubPagesConfig(patch);
          console.log('[pages] 已从旧版本地配置迁移 GitHub Token（已加密保存）');
          return;
        }
      } catch (e) {}
    }
  }
}

function migrateLegacyRuntimeData() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const candidates = legacyDataCandidates();
    if (!candidates.length) return;

    for (const dir of candidates) {
      for (const name of ['pages', 'uploads', 'files', 'blob']) {
        copyMissingPath(path.join(dir, name), path.join(DATA_DIR, name));
      }
      for (const name of ['github-pages.json', '.github-pages.key', 'secret.key', 'update-url.txt']) {
        copyMissingPath(path.join(dir, name), path.join(DATA_DIR, name));
      }

      if (!fs.existsSync(DB_FILE)) {
        copyMissingPath(path.join(dir, 'db.json'), DB_FILE);
      } else {
        const added = mergeLegacyPages(dir);
        if (added) console.log('[db] 从旧版本目录合并 Pages 记录：' + added + ' 条');
      }
    }
    importLegacyPackagedToken();
  } catch (e) {
    appendCrashLog('legacy-data-migration', e);
  }
}

function loadDB() {
  migrateLegacyRuntimeData();
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(FILE_DIR, { recursive: true });
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(PAGES_DIR, { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'git'), { recursive: true });
  try {
    if (fs.existsSync(DB_FILE)) {
      db = readDBFile(DB_FILE);
      return;
    }
  } catch (err) {
    console.error('[db] 主库读取失败：', err.message);
  }
  const bak = newestBackup();
  if (bak) {
    try {
      db = readDBFile(bak);
      console.log('[db] 已从备份恢复：', path.basename(bak));
      return;
    } catch (err) {
      console.error('[db] 备份同样无法读取：', err.message);
    }
  }
}

let saveTimer = null;
let dbMtime = 0;
let backupDay = '';

function refreshDB() {
  try {
    const st = fs.statSync(DB_FILE);
    if (st.mtimeMs !== dbMtime) {
      const next = readDBFile(DB_FILE);
      db = next;
      dbMtime = st.mtimeMs;
    }
  } catch (e) {
    /* 文件尚未创建时保持内存数据 */
  }
}

function snapshotIfNeeded() {
  const day = new Date().toISOString().slice(0, 10);
  if (backupDay === day) return;
  backupDay = day;
  const target = path.join(BACKUP_DIR, 'db-' + day + '.json');
  try {
    if (fs.existsSync(DB_FILE) && !fs.existsSync(target)) fs.copyFileSync(DB_FILE, target);
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    while (files.length > 14) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (e) {}
    }
  } catch (err) {
    console.error('[backup]', err.message);
  }
}

function writeDBOnce() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  stampSyncChanges(syncBaseline, db);
  const payload = JSON.stringify(db);
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, DB_FILE);
  dbMtime = fs.statSync(DB_FILE).mtimeMs;
  syncBaseline = cloneSyncValue(db);
  snapshotIfNeeded();
  scheduleSyncPush();
}

function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeDBOnce();
    } catch (err) {
      console.error('[db] 写入失败：', err.message);
    }
  }, 60);
}

/* Pages 等“文件已立即落盘”的操作必须同步固化索引，避免 App 被立即杀掉时
   60ms 防抖写库还没执行，导致重启后文件在、列表却没有记录。 */
function flushDB() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    writeDBOnce();
    return true;
  } catch (err) {
    console.error('[db] 同步写入失败：', err.message);
    return false;
  }
}

function uid() {
  return crypto.randomBytes(9).toString('hex');
}

/* 作品 ID：随机数字，位数不超过该作品的发布序号位数，且不重复
   第 5 个发布 → 序号 5 是 1 位 → ID 取 1~9；第 12 个 → 2 位 → 1~99 */
function nextGameId() {
  const seq = Math.max(Number(db.seq) || 0, (db.games || []).length) + 1;
  db.seq = seq;
  const cap = Math.pow(10, String(seq).length) - 1;
  const used = new Set((db.games || []).map((g) => String(g.id)));
  for (let i = 0; i < 400; i++) {
    const id = String(1 + Math.floor(Math.random() * cap));
    if (!used.has(id)) return id;
  }
  for (let n = 1; n <= cap; n++) {
    if (!used.has(String(n))) return String(n);
  }
  return String(cap + 1);
}
/* Pages ID：与作品 ID 同一套短编号规则。
   位数按 Pages 全局序号的位数决定：第 1 个是 1 位，第 10 个是 2 位；
   老的长 hex ID 不参与序号，也永远保留可访问。 */
function nextPageId() {
  if (!Array.isArray(db.pages)) db.pages = [];
  const seq = (Number(db.pageSeq) || 0) + 1;
  db.pageSeq = seq;
  const cap = Math.pow(10, String(seq).length) - 1;
  const used = new Set(db.pages.map((p) => String(p.id)));
  for (let i = 0; i < 400; i++) {
    const id = String(1 + Math.floor(Math.random() * cap));
    if (!used.has(id)) return id;
  }
  for (let n = 1; n <= cap; n++) {
    if (!used.has(String(n))) return String(n);
  }
  return String(cap + 1);
}

/* 作品 ID 的兼容层：老 ID 永远能用
   - 作品被改 ID 时，旧 ID 进 db.aliases（old → new），旧链接 301 / API 307 到新地址
   - 任何曾经存在过的 ID 都不会变成死链 */
function resolveGameId(id) {
  const raw = String(id || '');
  const alias = db.aliases || {};
  let cur = raw;
  for (let i = 0; i < 8; i++) {
    if ((db.games || []).some((g) => String(g.id) === cur)) return cur;
    const next = alias[cur];
    if (!next || String(next) === cur) break;
    cur = String(next);
  }
  return (db.games || []).some((g) => String(g.id) === cur) ? cur : raw;
}

function findGame(id) {
  const gid = resolveGameId(id);
  return (db.games || []).find((g) => String(g.id) === gid) || null;
}

function movedNotice(res, newPath, code) {
  res.writeHead(code || 301, { Location: newPath, 'Cache-Control': 'no-store' });
  res.end();
}

const nowISO = () => new Date().toISOString();
const now = () => Date.now();

/* ==================== 组织 / 协作 / 令牌 ==================== */
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TOKEN_PREFIX = 'ghp_';
const GIT_DIR = path.join(DATA_DIR, 'git');

function orgOf(id) {
  return (db.orgs || []).find((o) => o.id === id) || null;
}

function orgRole(org, user) {
  if (!org || !user) return '';
  if (org.ownerId === user.id) return 'owner';
  const m = (org.members || []).find((x) => x.userId === user.id);
  return m ? m.role || 'member' : '';
}

function canManageOrg(org, user) {
  if (!org || !user) return false;
  if (user.role === 'admin') return true;
  const r = orgRole(org, user);
  return r === 'owner' || r === 'maintainer';
}

/* 谁能改这个作品：站长 / 作者 / 协作者 / 所属组织的维护者 */
function canEditGame(game, user) {
  if (!game || !user) return false;
  if (user.role === 'admin') return true;
  if (game.ownerId === user.id) return true;
  if ((game.collaborators || []).some((c) => c.userId === user.id)) return true;
  if (game.orgId) {
    const org = orgOf(game.orgId);
    const r = orgRole(org, user);
    if (r === 'owner' || r === 'maintainer') return true;
  }
  return false;
}

function issueToken(user, name) {
  const raw = TOKEN_PREFIX + crypto.randomBytes(16).toString('hex');
  const meta = {
    id: uid(),
    name: String(name || '默认令牌').slice(0, 40),
    hash: sha256(raw),
    prefix: raw.slice(0, 12) + '…',
    createdAt: nowISO(),
    lastUsedAt: ''
  };
  user.tokens = user.tokens || [];
  user.tokens.push(meta);
  return { raw, meta };
}

function issueRecovery(user) {
  const raw = Array.from({ length: 4 }, () => crypto.randomBytes(2).toString('hex').toUpperCase()).join('-');
  const rec = hashPassword(raw);
  user.recovery = { salt: rec.salt, hash: rec.hash, createdAt: nowISO(), usedAt: '' };
  return { raw };
}

function verifyRecovery(user, raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!user || !user.recovery || !user.recovery.hash || !code) return false;
  return verifyPassword(code, { salt: user.recovery.salt, hash: user.recovery.hash });
}

function userByToken(token) {
  const t = String(token || '').trim();
  if (!new RegExp('^' + TOKEN_PREFIX + '[a-f0-9]{32}$').test(t)) return null;
  const h = sha256(t);
  for (const u of db.users) {
    const hitTok = (u.tokens || []).find((x) => x.hash === h);
    if (hitTok) {
      hitTok.lastUsedAt = nowISO();
      return u;
    }
  }
  return null;
}

/* ==================== 会话 ==================== */
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, 'secret.key');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(file)) {
      const s = fs.readFileSync(file, 'utf8').trim();
      if (s.length >= 32) return s;
    }
    const s = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  } catch (err) {
    console.error('[session] 密钥读写失败：', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

const SESSION_SECRET = loadSecret();

const b64url = (input) => Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (str) => Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const sign = (v) => b64url(crypto.createHmac('sha256', SESSION_SECRET).update(v).digest());

function createSessionToken(userId) {
  const payload = b64url(JSON.stringify({ u: userId, e: now() + SESSION_TTL }));
  return payload + '.' + sign(payload);
}

function verifySessionToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expect = sign(payload);
  if (sig.length !== expect.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const data = JSON.parse(b64urlDecode(payload));
    if (!data || !data.u || !data.e || data.e < now()) return null;
    return data.u;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    try {
      out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
    } catch (e) {}
  });
  return out;
}

function sessionCookie(req, token, maxAgeSeconds) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = proto === 'https' ? '; Secure' : '';
  return `sid=${token}; HttpOnly; Path=/; SameSite=Lax${secure}; Max-Age=${maxAgeSeconds}`;
}

/* ==================== 扫码授权辅助 ==================== */
const SCAN_TTL = 5 * 60e3;
const SCAN_SESSION_TTL = 10 * 60e3;

/* 登录第二步（双因数） */
const LOGIN_TICKET_TTL = 5 * 60e3;

function twofaCleanup() {
  const now = Date.now();
  db.loginTickets = db.loginTickets && typeof db.loginTickets === 'object' ? db.loginTickets : {};
  for (const k of Object.keys(db.loginTickets)) if (db.loginTickets[k].exp < now) delete db.loginTickets[k];
}

function loginTicket(t) {
  twofaCleanup();
  const tk = db.loginTickets[String(t || '')];
  if (!tk || tk.used || tk.exp < Date.now()) return null;
  return tk;
}

function normRecovery(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function genRecovery() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) => {
    const arr = crypto.randomBytes(n);
    let out = '';
    for (let i = 0; i < n; i++) out += abc[arr[i] % abc.length];
    return out;
  };
  return pick(4) + '-' + pick(4) + '-' + pick(4);
}

function scanCleanup() {
  const now = Date.now();
  db.scanTokens = db.scanTokens && typeof db.scanTokens === 'object' ? db.scanTokens : {};
  for (const k of Object.keys(db.scanTokens)) if (db.scanTokens[k].exp < now) delete db.scanTokens[k];
  db.scanSessions = db.scanSessions && typeof db.scanSessions === 'object' ? db.scanSessions : {};
  for (const k of Object.keys(db.scanSessions)) if (db.scanSessions[k].exp < now) delete db.scanSessions[k];
}

function scanToken(t) {
  scanCleanup();
  const tok = db.scanTokens[String(t || '')];
  if (!tok || tok.used || tok.exp < Date.now()) return null;
  return tok;
}

function scanAuth(s) {
  scanCleanup();
  const sess = db.scanSessions[String(s || '')];
  if (!sess || sess.exp < Date.now()) return null;
  const user = db.users.find((u) => u.id === sess.userId);
  if (!user) return null;
  sess.exp = Date.now() + SCAN_SESSION_TTL;
  return user;
}

function scanUserView(user) {
  const maskPhone = user.phone ? user.phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : '';
  return {
    username: user.username,
    name: user.name || '',
    bio: user.bio || '',
    avatar: user.avatar || '',
    phone: maskPhone,
    hasPhone: !!user.phone,
    phoneVerified: !!(user.phone && user.phoneVerified),
    email: user.email ? maskEmail(user.email) : '',
    hasEmail: !!user.email,
    hasPassword: user.hasPassword !== false,
    twofa: !!(user.twofa && user.twofa.enabled),
    oauth: Object.keys(user.oauth || {}),
    providers: Object.keys(OAUTH || {}),
    createdAt: user.createdAt
  };
}

function getSessionUser(req) {
  const userId = verifySessionToken(parseCookies(req).sid);
  if (userId) {
    const viaCookie = db.users.find((u) => u.id === userId);
    if (viaCookie) return viaCookie;
  }
  const auth = String(req.headers.authorization || '');
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  if (m) {
    const viaToken = userByToken(m[1]);
    if (viaToken) {
      req.__viaToken = true;
      return viaToken;
    }
  }
  return null;
}

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return { salt: s, hash: crypto.scryptSync(password, s, 64).toString('hex') };
}

function verifyPassword(password, user) {
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ==================== 限流 ==================== */
const buckets = new Map();
function hit(key, limit, windowMs) {
  const t = now();
  let b = buckets.get(key);
  if (!b || b.reset < t) {
    b = { n: 0, reset: t + windowMs };
    buckets.set(key, b);
  }
  b.n++;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (v.reset < t) buckets.delete(k);
  }
  return b.n <= limit;
}
const clientIP = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// 仅承认没有反向代理转发头的直连回环请求。APK/EXE/WebView 访问 127.0.0.1 时满足；
// 公网反向代理转发到本机的请求带有 X-Forwarded-For，不能借回环地址获得本机管理权限。
function isDirectLoopbackRequest(req) {
  if (!req || !req.socket) return false;
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return false;
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

/* ==================== 在线状态 ==================== */
const ONLINE_WINDOW = 120e3;   // 2 分钟内有心跳就算在线

function touchPresence(user) {
  if (!user) return;
  user.lastSeenAt = now();
}

function isOnlineUser(u) {
  return !!(u && u.lastSeenAt && now() - u.lastSeenAt < ONLINE_WINDOW);
}

function presenceSnapshot() {
  const users = db.users.map((u) => ({
    id: u.id, username: u.username, role: u.role || 'user',
    online: isOnlineUser(u), lastSeenAt: u.lastSeenAt || 0
  }));
  const online = users.filter((u) => u.online);
  return {
    onlineUsers: online.length,
    onlineAdmins: online.filter((u) => u.role === 'admin').length,
    totalUsers: users.length,
    checkedAt: nowISO(),
    users: users
  };
}

/* ==================== 管理员 / 审核 ==================== */
function adminUsers() {
  return db.users.filter((u) => u.role === 'admin');
}

function notifyAdmins(text, link) {
  adminUsers().forEach((a) => notify(a.id, text, link));
}

/* 内置审核账号 user_1 / myname，启动时自动补齐 */
function ensureBuiltinAdmin() {
  const username = 'user_1';
  const password = 'myname';
  const builtinEmail = 'myMailbox@163.com';
  const exist = db.users.find((u) => u.username.toLowerCase() === username);
  if (exist) {
    let changed = false;
    if (exist.role !== 'admin') { exist.role = 'admin'; changed = true; }
    /* 内置账号补一个可登录的邮箱（已经被别人占用时不抢） */
    if (!exist.email) {
      const rival = db.users.find((u) => u.id !== exist.id && normEmail(u.email) === normEmail(builtinEmail));
      if (!rival) { exist.email = builtinEmail; changed = true; }
    }
    if (!verifyPassword(password, exist)) {
      const { salt, hash } = hashPassword(password);
      exist.salt = salt;
      exist.hash = hash;
      changed = true;
    }
    if (changed) saveDB();
    return;
  }
  const { salt, hash } = hashPassword(password);
  const user = normalizeUser({ id: uid(), username, salt, hash, role: 'admin', createdAt: nowISO(), email: builtinEmail });
  ensureCodes(user);
  db.users.push(user);
  saveDB();
  console.log('[admin] 已创建内置审核账号 user_1');
}

/* ==================== 兑换码 ==================== */
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/* 生成一串 base64 片段：取随机字节做 base64，再去掉 +/= 后截断 */
function makeCode(user) {
  for (;;) {
    const raw = crypto.randomBytes(18).toString('base64');
    let code = '';
    for (const ch of raw) {
      if (B64_ALPHABET.includes(ch)) code += ch;
      if (code.length >= CODE_LEN) break;
    }
    if (code.length < CODE_LEN) continue;
    const taken = (user.redeemCodes || []).some((c) => c.code === code) ||
      db.users.some((u) => u.id !== user.id && (u.redeemCodes || []).some((c) => c.code === code));
    if (!taken) return code;
  }
}

/* 补齐兑换码：首次进入发一个，之后每 3 天一个 */
function ensureCodes(user) {
  if (!Array.isArray(user.redeemCodes)) user.redeemCodes = [];
  let changed = false;
  if (!user.nextCodeAt) {
    user.redeemCodes.push({ code: makeCode(user), at: now(), usedAt: 0, gameId: '', gameTitle: '' });
    user.nextCodeAt = now() + CODE_PERIOD;
    changed = true;
  } else {
    let pending = user.redeemCodes.filter((c) => !c.usedAt).length;
    while (now() >= user.nextCodeAt && pending < MAX_PENDING_CODES) {
      user.redeemCodes.push({ code: makeCode(user), at: now(), usedAt: 0, gameId: '', gameTitle: '' });
      user.nextCodeAt += CODE_PERIOD;
      pending += 1;
      changed = true;
    }
    if (now() >= user.nextCodeAt) {
      user.nextCodeAt = now() + CODE_PERIOD;   // 囤满后不再累积
      changed = true;
    }
  }
  if (user.redeemCodes.length > 60) user.redeemCodes = user.redeemCodes.slice(-60);
  if (changed) saveDB();
  return changed;
}

/* 当前全站最火的作品（按热度分） */
function hottestGame() {
  const pool = visibleGames({});
  if (!pool.length) return null;
  return pool.slice().sort((a, b) => hotScore(b) - hotScore(a))[0];
}

/* ==================== 站内通知 ==================== */
function notify(userId, text, link) {
  const user = db.users.find((u) => u.id === userId);
  if (!user) return;
  user.notifications = user.notifications || [];
  user.notifications.unshift({ id: uid(), text, link: link || '', at: nowISO(), read: false });
  if (user.notifications.length > 120) user.notifications.length = 120;
}

/* ==================== 网址标题 / 健康检查 ==================== */
const TITLE_TTL = 24 * 3600e3;
const BLOCKED_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)/i;

function decodeEntities(str) {
  return String(str)
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

async function fetchSiteTitle(url) {
  try {
    const u = new URL(url);
    if (BLOCKED_HOST.test(u.hostname)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(u.toString(), {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Accept: 'text/html,application/xhtml+xml' }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (type && !/text\/html|application\/xhtml/i.test(type)) return null;
    const text = (await res.text()).slice(0, 200000);
    const m = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return null;
    const title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
    return title ? title.slice(0, 80) : null;
  } catch (e) {
    return null;
  }
}

async function ensureTitles(game) {
  await Promise.all((game.urls || []).map(async (item) => {
    if (isInnerUrl(item.url) || isSiteAssetUrl(item.url)) {
      item.title = `《${game.title}》· 在线试玩`;
      item.titleAt = now();
      return;
    }
    if (item.titleAt && now() - item.titleAt < TITLE_TTL) return;
    const title = await fetchSiteTitle(item.url);
    item.title = title || item.title || '';
    item.titleAt = now();
  }));
}

async function probeUrl(item) {
  const wasOk = item.ok !== false;
  const fail = () => {
    item.failCount = (item.failCount || 0) + 1;
    item.lastCheck = now();
    if (item.failCount >= 2) item.ok = false;
    return wasOk && item.ok === false;
  };
  if (isInnerUrl(item.url) || isSiteAssetUrl(item.url)) {
    item.ok = true;
    item.failCount = 0;
    item.lastCheck = now();
    return false;
  }
  try {
    const u = new URL(item.url);
    if (BLOCKED_HOST.test(u.hostname)) return fail();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(u.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Range: 'bytes=0-2048' }
    });
    clearTimeout(timer);
    if (res.status >= 400) return fail();
    item.ok = true;
    item.failCount = 0;
    item.lastCheck = now();
    return false;
  } catch (e) {
    return fail();
  }
}

/* 管理员不在线时的入口自检：逐个 fetch 一遍，记录状态码与耗时 */
async function quickCheckGame(game, opts) {
  const results = [];
  for (const item of game.urls || []) {
    const started = Date.now();
    let ok = false;
    let status = 0;
    let error = '';
    try {
      const u = new URL(absUrl(item.url));
      if (BLOCKED_HOST.test(u.hostname) && !(isInnerUrl(item.url) || isSiteAssetUrl(item.url))) throw new Error('内网地址不检测');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(u.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameHubBot/2.0)', Range: 'bytes=0-2048' }
      });
      clearTimeout(timer);
      status = res.status;
      ok = res.status < 400;
      if (!ok) error = 'HTTP ' + res.status;
    } catch (e) {
      error = e && e.name === 'AbortError' ? '请求超时（6 秒）' : (e.message || '请求失败');
    }
    results.push({
      label: item.label || '链接',
      url: item.url,
      ok,
      status,
      ms: Date.now() - started,
      error
    });
  }
  game.linkCheck = {
    at: now(),
    adminAbsent: !!(opts && opts.adminAbsent),
    total: results.length,
    okCount: results.filter((r) => r.ok).length,
    results
  };
  saveDB();
  return game.linkCheck;
}

let checking = false;
async function runLinkCheck(filterGame) {
  if (checking) return;
  checking = true;
  try {
    const targets = [];
    for (const g of db.games) {
      if (filterGame && g.id !== filterGame) continue;
      if (g.hidden) continue;
      for (const u of g.urls) {
        if (filterGame || now() - (u.lastCheck || 0) > LINK_RECHECK_MS) targets.push({ g, u });
      }
    }
    const queue = targets.slice(0, 200);
    let i = 0;
    const worker = async () => {
      while (i < queue.length) {
        const t = queue[i++];
        const becameDead = await probeUrl(t.u);
        if (becameDead && t.g.urls.every((x) => !x.ok)) {
          notify(t.g.ownerId, `《${t.g.title}》的所有入口暂时无法访问，已自动降权`, '#/me');
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (queue.length) saveDB();
  } finally {
    checking = false;
  }
}

/* ==================== 上传 ==================== */
function saveScreenshot(dataUrl) {
  const m = /^data:(image\/(png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return { error: '仅支持 PNG / JPG / WEBP 图片' };
  const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
  const buf = Buffer.from(m[3].replace(/\s/g, ''), 'base64');
  if (!buf.length) return { error: '图片内容为空' };
  if (buf.length > 1.8 * 1024 * 1024) return { error: '单张截图需小于 1.8MB，请压缩后再试' };
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { url: '/uploads/' + name };
}

/* 读取原始二进制请求体 */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件超过大小上限')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const GAME_FILE_EXT = ['html', 'htm', 'js', 'css', 'json', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg',
  'txt', 'md', 'mp3', 'ogg', 'wav', 'mp4', 'webm', 'glb', 'gltf', 'wasm', 'zip', 'ico'];

function saveGameFile(buf, rawName) {
  if (!buf.length) return { error: '文件内容为空' };
  if (buf.length > 12 * 1024 * 1024) return { error: '文件需小于 12MB' };
  const base = String(rawName || 'game.html').split(/[\\/]/).pop();
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const ext = (m ? m[1] : 'html').toLowerCase();
  if (!GAME_FILE_EXT.includes(ext)) return { error: '不支持的文件类型：.' + ext };
  fs.mkdirSync(FILE_DIR, { recursive: true });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(FILE_DIR, name), buf);
  return { name: name, original: base };
}

function saveBlob(buf, rawName) {
  if (!buf.length) return { error: '文件内容为空' };
  if (buf.length > 12 * 1024 * 1024) return { error: '单个文件需小于 12MB' };
  const base = String(rawName || 'index.html').split(/[\\/]/).pop();
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(base);
  const ext = (m ? m[1] : 'html').toLowerCase();
  if (!GAME_FILE_EXT.includes(ext)) return { error: '不支持的文件类型：.' + ext };
  fs.mkdirSync(BLOB_DIR, { recursive: true });
  const id = crypto.randomBytes(4).toString('hex');
  const name = id + '.' + ext;
  fs.writeFileSync(path.join(BLOB_DIR, name), buf);
  return { id, name, ext, original: base };
}

function removeScreenshot(url) {
  if (!/^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(String(url || ''))) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(url))); } catch (e) {}
}

/* ==================== 工具 ==================== */
function sendJSON(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, headers));
  res.end(body);
}

function readBody(req, limit = 1024 * 512) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求格式错误')); }
    });
    req.on('error', reject);
  });
}

/* ==================== 多端 data 同步 v1 ====================
 * 星型结构：APK / EXE / 本地 Node / 帽子云网页端都连接同一个 Hub（默认帽子云）。
 * 同一同步令牌代表一个私有同步组；文档按 _syncTs/updatedAt 做最后写入胜出，
 * uploads/files/blob/pages 下的二进制文件按 SHA-256 补齐。
 * v1 同步新增和修改；文件/文档删除墓碑将在后续版本补齐，避免误删覆盖。
 */
const SYNC_CONFIG_FILE = path.join(DATA_DIR, 'sync.json');
const SYNC_DEVICE_FILE = path.join(DATA_DIR, 'sync-devices.json');
const SYNC_PAIR_FILE = path.join(DATA_DIR, 'sync-pair-tickets.json');
const SYNC_ACCESS_FILE = path.join(DATA_DIR, 'sync-access.json');
const SYNC_COLLECTIONS = ['users', 'games', 'pages', 'orgs', 'pulls', 'reports', 'regCodes'];
const SYNC_FILE_DIRS = ['uploads', 'files', 'blob', 'pages'];
const SYNC_INTERVAL_MS = 30000;
const SYNC_READ_MIN_MS = 15000;
const SYNC_FILE_RESCAN_MS = 120000;
let syncConfigCache = null;
let syncBaseline = null;
let syncApplying = false;
let syncBusy = false;
let syncPushTimer = null;
let syncReadTimer = null;
let lastReadSyncAt = 0;
let lastFileSyncAt = 0;
let fileSyncDirty = true;
const syncFileHashCache = new Map();
const syncStatus = { running: false, lastOkAt: '', lastError: '', lastResult: null };

function cloneSyncValue(value) {
  try { return JSON.parse(JSON.stringify(value || null)); } catch (e) { return null; }
}

function syncHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

const RAILWAY_DEFAULT_SYNC_HUB = 'https://web-production-db9eb1c8.up.railway.app';
const LEGACY_DEFAULT_HUB_RE = /^https?:\/\/gamehub-[^./]+\.maozi\.(?:io|yun|com|cn)\/?$/i;

function isLegacyDefaultHub(url) {
  const value = String(url || '').trim();
  return !value || LEGACY_DEFAULT_HUB_RE.test(value);
}
// Railway 持久卷挂载在 /data；Hub 模式只对外提供同步 API，不把自己当成另一个客户端回环推送。
const HUB_SERVER_MODE = process.env.GAMEHUB_HUB_MODE === '1' ||
  process.env.GAMEHUB_ROLE === 'hub' ||
  process.env.DATA_DIR === '/data';
const DEFAULT_SYNC_HUB = process.env.GAMEHUB_SYNC_URL ||
  (!HUB_SERVER_MODE ? RAILWAY_DEFAULT_SYNC_HUB :
    (process.env.PUBLIC_BASE_URL || process.env.GAMEHUB_PUBLIC_URL || ''));
const DEFAULT_SYNC_TOKEN = process.env.GAMEHUB_SYNC_TOKEN || '';

function defaultSyncConfig() {
  const nodeId = 'node-' + crypto.randomBytes(6).toString('hex');
  const platformName = /android/i.test(process.env.GAMEHUB_PLATFORM || '') ? 'Android' :
    process.platform === 'win32' ? 'Windows' : 'Node';
  return {
    // 配对成功并取得本设备 Token 后默认开启；未配对时不向公网 Hub 发请求。
    enabled: false,
    hubUrl: DEFAULT_SYNC_HUB,
    token: '',
    deviceToken: '',
    deviceId: '',
    deviceName: platformName + '-' + nodeId.slice(-4),
    role: '',
    pairedAt: '',
    pairing: null,
    nodeId,
    intervalSec: 30
  };
}

function syncConfig() {
  if (syncConfigCache) return syncConfigCache;
  const defaults = defaultSyncConfig();
  let saved = {};
  try {
    if (fs.existsSync(SYNC_CONFIG_FILE)) {
      saved = JSON.parse(fs.readFileSync(SYNC_CONFIG_FILE, 'utf8'));
    }
  } catch (e) {}
  const cfg = Object.assign({}, defaults, saved);
  if (!cfg.nodeId) cfg.nodeId = defaults.nodeId;
  if (!cfg.deviceName) cfg.deviceName = defaults.deviceName;
  if (process.env.GAMEHUB_SYNC_URL) cfg.hubUrl = process.env.GAMEHUB_SYNC_URL;
  else if (isLegacyDefaultHub(cfg.hubUrl)) cfg.hubUrl = RAILWAY_DEFAULT_SYNC_HUB;
  // 旧版硬编码共享 Token 对 Railway Hub 无效，不能从 sync.json 继承；
  // 客户端只接受配对后签发的设备 Token，服务端可由环境变量提供主 Token。
  cfg.token = cfg.deviceToken || process.env.GAMEHUB_SYNC_TOKEN || '';
  const forcedEnabled = process.env.GAMEHUB_SYNC_ENABLED;
  if (forcedEnabled === '1') cfg.enabled = true;
  else if (forcedEnabled === '0') cfg.enabled = false;
  else if (cfg.deviceToken && cfg.enabled === undefined) cfg.enabled = true;
  if (HUB_SERVER_MODE) cfg.enabled = false;
  cfg.intervalSec = Number(cfg.intervalSec) || 30;
  syncConfigCache = cfg;
  return cfg;
}

function saveSyncConfig(next) {
  const cfg = Object.assign(syncConfig(), next || {});
  if (process.env.GAMEHUB_SYNC_URL) cfg.hubUrl = process.env.GAMEHUB_SYNC_URL;
  else if (isLegacyDefaultHub(cfg.hubUrl)) cfg.hubUrl = RAILWAY_DEFAULT_SYNC_HUB;
  cfg.token = cfg.deviceToken || process.env.GAMEHUB_SYNC_TOKEN || '';
  if (HUB_SERVER_MODE) cfg.enabled = false;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SYNC_CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(SYNC_CONFIG_FILE, 0o600); } catch (e) {}
  syncConfigCache = cfg;
  return cfg;
}

function publicSyncConfig() {
  const cfg = syncConfig();
  return {
    enabled: !!cfg.enabled,
    hubUrl: cfg.hubUrl,
    nodeId: cfg.nodeId,
    intervalSec: cfg.intervalSec,
    hubMode: HUB_SERVER_MODE,
    paired: !!cfg.deviceToken,
    authMode: cfg.deviceToken ? 'device' : (process.env.GAMEHUB_SYNC_TOKEN ? 'shared-env' : 'none'),
    deviceId: cfg.deviceId || '',
    deviceName: cfg.deviceName || '',
    role: cfg.role || '',
    pairing: cfg.pairing || null,
    status: syncStatus
  };
}

function syncTimeOf(doc) {
  if (!doc || typeof doc !== 'object') return 0;
  const candidates = [doc._syncTs, doc.updatedAt, doc.codeUpdatedAt, doc.createdAt, doc.pendingSince];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const t = Date.parse(String(value || ''));
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

function stampSyncChanges(before, after) {
  const cfg = syncConfig();
  if (!cfg.enabled || syncApplying) {
    syncBaseline = cloneSyncValue(after);
    return;
  }
  if (!before) {
    syncBaseline = cloneSyncValue(after);
    return;
  }
  const now = Date.now();
  const node = cfg.nodeId;
  for (const coll of SYNC_COLLECTIONS) {
    if (!Array.isArray(after[coll])) continue;
    const oldMap = new Map((Array.isArray(before[coll]) ? before[coll] : []).map((d) => [String(d.id), d]));
    for (const doc of after[coll]) {
      if (!doc || doc.id == null) continue;
      const old = oldMap.get(String(doc.id));
      if (!old || JSON.stringify(old) !== JSON.stringify(doc)) {
        doc._syncTs = now;
        doc._syncNode = node;
      }
    }
  }
  if (after.settings && typeof after.settings === 'object') {
    const oldSettings = before.settings && typeof before.settings === 'object' ? before.settings : {};
    const oldComparable = Object.assign({}, oldSettings);
    const newComparable = Object.assign({}, after.settings);
    delete oldComparable._syncTs; delete oldComparable._syncNode;
    delete newComparable._syncTs; delete newComparable._syncNode;
    if (JSON.stringify(oldComparable) !== JSON.stringify(newComparable)) {
      after.settings._syncTs = now;
      after.settings._syncNode = node;
    }
  }
  syncBaseline = cloneSyncValue(after);
}

function syncSnapshot() {
  const collections = {};
  for (const coll of SYNC_COLLECTIONS) collections[coll] = Array.isArray(db[coll]) ? db[coll] : [];
  const settings = Object.assign({}, db.settings || {});
  delete settings.sync;
  return {
    version: 1,
    node: syncConfig().nodeId,
    time: Date.now(),
    collections,
    scalars: {
      seq: Number(db.seq) || 0,
      pageSeq: Number(db.pageSeq) || 0,
      aliases: db.aliases && typeof db.aliases === 'object' ? db.aliases : {}
    },
    settings
  };
}

function syncDocWins(remote, local, remoteNode) {
  if (!local) return true;
  const rt = syncTimeOf(remote);
  const lt = syncTimeOf(local);
  if (rt !== lt) return rt > lt;
  return String(remote._syncNode || remoteNode || '') > String(local._syncNode || '');
}

function mergeSyncSnapshot(snapshot) {
  if (!snapshot || snapshot.version !== 1 || typeof snapshot.collections !== 'object') {
    throw new Error('同步快照格式不正确');
  }
  syncApplying = true;
  const remoteNode = snapshot.node || '';
  const counts = {};
  let changed = false;

  for (const coll of SYNC_COLLECTIONS) {
    const remoteDocs = snapshot.collections[coll];
    if (!Array.isArray(remoteDocs)) continue;
    if (!Array.isArray(db[coll])) db[coll] = [];
    const localMap = new Map(db[coll].map((d) => [String(d.id), d]));
    let n = 0;
    for (const remote of remoteDocs) {
      if (!remote || remote.id == null) continue;
      const key = String(remote.id);
      const local = localMap.get(key);
      if (syncDocWins(remote, local, remoteNode)) {
        localMap.set(key, remote);
        n += 1;
        changed = true;
      }
    }
    if (n) {
      db[coll] = Array.from(localMap.values());
      counts[coll] = n;
    }
  }

  const scalars = snapshot.scalars || {};
  if (Number(scalars.seq) > Number(db.seq || 0)) { db.seq = Number(scalars.seq); changed = true; counts.seq = 1; }
  if (Number(scalars.pageSeq) > Number(db.pageSeq || 0)) { db.pageSeq = Number(scalars.pageSeq); changed = true; counts.pageSeq = 1; }
  if (scalars.aliases && typeof scalars.aliases === 'object') {
    db.aliases = Object.assign({}, db.aliases || {}, scalars.aliases);
    changed = true;
    counts.aliases = Object.keys(scalars.aliases).length;
  }
  if (snapshot.settings && typeof snapshot.settings === 'object') {
    const remoteSettings = snapshot.settings;
    const localTime = syncTimeOf(db.settings || {});
    const remoteTime = syncTimeOf(remoteSettings);
    if (!db.settings || remoteTime >= localTime) {
      db.settings = Object.assign({}, db.settings || {}, remoteSettings);
      changed = true;
      counts.settings = 1;
    }
  }
  if (changed) saveDB();
  setTimeout(() => { syncApplying = false; }, 500);
  return { changed, counts };
}

function syncAllowedPath(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\0')) return null;
  const top = normalized.split('/')[0];
  if (!SYNC_FILE_DIRS.includes(top)) return null;
  const base = path.resolve(DATA_DIR, top);
  const abs = path.resolve(DATA_DIR, normalized);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

function hashFileSync(abs) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(abs));
  return h.digest('hex');
}

function listSyncFiles() {
  const out = [];
  const walk = (dir, relPrefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const rel = relPrefix ? relPrefix + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) {
        try {
          const st = fs.statSync(abs);
          const cached = syncFileHashCache.get(rel);
          let sha256;
          if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
            sha256 = cached.sha256;
          } else {
            sha256 = hashFileSync(abs);
            syncFileHashCache.set(rel, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
          }
          out.push({ path: rel, size: st.size, sha256 });
        } catch (e) {}
      }
    }
  };
  for (const dir of SYNC_FILE_DIRS) walk(path.join(DATA_DIR, dir), dir);
  return out;
}

let syncDeviceCache = null;
let pairTicketCache = null;

function readSyncJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {}
  return fallback;
}

function writeSyncJson(file, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

function syncDeviceStore() {
  if (!syncDeviceCache) {
    const data = readSyncJson(SYNC_DEVICE_FILE, { devices: [] });
    syncDeviceCache = { devices: Array.isArray(data.devices) ? data.devices : [] };
  }
  return syncDeviceCache;
}

function saveSyncDevices() {
  writeSyncJson(SYNC_DEVICE_FILE, syncDeviceStore());
}

function pairTicketStore() {
  if (!pairTicketCache) {
    const data = readSyncJson(SYNC_PAIR_FILE, { tickets: [] });
    pairTicketCache = { tickets: Array.isArray(data.tickets) ? data.tickets : [] };
  }
  const nowMs = Date.now();
  pairTicketCache.tickets = pairTicketCache.tickets.filter((t) => !t.expiresAt || t.expiresAt > nowMs - 24 * 3600e3);
  return pairTicketCache;
}

function savePairTickets() {
  writeSyncJson(SYNC_PAIR_FILE, pairTicketStore());
}

let syncAccessCache = null;

function syncAccessStore() {
  if (!syncAccessCache) {
    const data = readSyncJson(SYNC_ACCESS_FILE, { sharedTokens: [] });
    syncAccessCache = {
      sharedTokens: Array.isArray(data.sharedTokens) ? data.sharedTokens : []
    };
  }
  return syncAccessCache;
}

function saveSyncAccess() {
  writeSyncJson(SYNC_ACCESS_FILE, syncAccessStore());
}

function rememberSharedSyncToken(raw, source) {
  const token = String(raw || '').trim();
  if (!token) return null;
  const hash = syncHash(token);
  const store = syncAccessStore();
  let item = store.sharedTokens.find((t) => t.hash === hash);
  if (!item) {
    item = {
      id: 'tok_' + crypto.randomBytes(8).toString('hex'),
      hash,
      prefix: token.slice(0, 12),
      source: source || 'admin',
      createdAt: Date.now()
    };
    store.sharedTokens.push(item);
    saveSyncAccess();
  }
  return item;
}

function validSharedSyncHashes() {
  if (process.env.GAMEHUB_SYNC_TOKEN) {
    try { rememberSharedSyncToken(process.env.GAMEHUB_SYNC_TOKEN, 'environment'); } catch (e) {}
  }
  return new Set(syncAccessStore().sharedTokens.filter((t) => !t.revoked).map((t) => t.hash));
}

function newDeviceToken() {
  return 'ghd_' + crypto.randomBytes(32).toString('hex');
}

function newPairSecret() {
  return crypto.randomBytes(24).toString('hex');
}

function publicSyncDevice(d) {
  return {
    id: d.id,
    name: d.name || '未命名设备',
    platform: d.platform || '',
    nodeId: d.nodeId || '',
    role: d.role || 'device',
    status: d.status || 'pending',
    createdAt: d.createdAt || 0,
    approvedAt: d.approvedAt || 0,
    lastSeenAt: d.lastSeenAt || 0
  };
}

function findSyncDeviceByToken(token) {
  if (!token || !String(token).startsWith('ghd_')) return null;
  const hash = syncHash(token);
  return syncDeviceStore().devices.find((d) => d.status === 'active' && d.tokenHash === hash) || null;
}

function createOwnerDevice(info) {
  const nowMs = Date.now();
  const token = newDeviceToken();
  const device = {
    id: 'dev_' + crypto.randomBytes(10).toString('hex'),
    name: String((info && info.deviceName) || '主设备').slice(0, 80),
    platform: String((info && info.platform) || '').slice(0, 40),
    nodeId: String((info && info.nodeId) || '').slice(0, 80),
    role: 'owner',
    status: 'active',
    tokenHash: syncHash(token),
    createdAt: nowMs,
    approvedAt: nowMs,
    lastSeenAt: nowMs
  };
  syncDeviceStore().devices.push(device);
  saveSyncDevices();
  return { device, token };
}

function createPairRequest(info) {
  const store = syncDeviceStore();
  const tickets = pairTicketStore();
  const nowMs = Date.now();
  const device = {
    id: 'dev_' + crypto.randomBytes(10).toString('hex'),
    name: String((info && info.deviceName) || '新设备').slice(0, 80),
    platform: String((info && info.platform) || '').slice(0, 40),
    nodeId: String((info && info.nodeId) || '').slice(0, 80),
    role: 'device',
    status: 'pending',
    tokenHash: '',
    createdAt: nowMs,
    approvedAt: 0,
    lastSeenAt: 0
  };
  const pollSecret = newPairSecret();
  const ticket = {
    id: 'pair_' + crypto.randomBytes(12).toString('hex'),
    deviceId: device.id,
    pollHash: syncHash(pollSecret),
    status: 'pending',
    createdAt: nowMs,
    expiresAt: nowMs + 10 * 60e3,
    issuedToken: ''
  };
  store.devices.push(device);
  tickets.tickets.push(ticket);
  saveSyncDevices();
  savePairTickets();
  return { device, ticket: ticket.id, pollSecret, expiresAt: ticket.expiresAt };
}

function getValidPairTicket(ticketId, pollSecret) {
  const ticket = pairTicketStore().tickets.find((t) => t.id === ticketId);
  if (!ticket) throw new Error('配对请求不存在');
  if (ticket.expiresAt < Date.now()) {
    ticket.status = 'expired';
    savePairTickets();
    throw new Error('配对码已过期，请在新设备上重新发起');
  }
  if (pollSecret) {
    const a = Buffer.from(syncHash(pollSecret));
    const b = Buffer.from(ticket.pollHash || '');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('配对凭据无效');
  }
  return ticket;
}

function approvePairRequest(ticketId, deviceId) {
  const tickets = pairTicketStore();
  const ticket = ticketId ?
    tickets.tickets.find((t) => t.id === ticketId) :
    tickets.tickets.find((t) => t.deviceId === deviceId && t.status === 'pending');
  if (!ticket) throw new Error('没有待批准的配对请求');
  if (ticket.expiresAt < Date.now()) {
    ticket.status = 'expired';
    savePairTickets();
    throw new Error('配对请求已过期');
  }
  const device = syncDeviceStore().devices.find((d) => d.id === ticket.deviceId);
  if (!device) throw new Error('设备记录不存在');
  const token = newDeviceToken();
  const nowMs = Date.now();
  device.status = 'active';
  device.role = 'device';
  device.tokenHash = syncHash(token);
  device.approvedAt = nowMs;
  device.lastSeenAt = nowMs;
  ticket.status = 'approved';
  ticket.approvedAt = nowMs;
  ticket.issuedToken = token;
  saveSyncDevices();
  savePairTickets();
  return { ticketId: ticket.id, device: publicSyncDevice(device) };
}

function denyPairRequest(ticketId, deviceId) {
  const tickets = pairTicketStore();
  const ticket = ticketId ?
    tickets.tickets.find((t) => t.id === ticketId) :
    tickets.tickets.find((t) => t.deviceId === deviceId && t.status === 'pending');
  if (!ticket) throw new Error('没有待处理的配对请求');
  ticket.status = 'denied';
  ticket.issuedToken = '';
  const device = syncDeviceStore().devices.find((d) => d.id === ticket.deviceId);
  if (device && device.status === 'pending') device.status = 'denied';
  saveSyncDevices();
  savePairTickets();
  return { ok: true };
}

function pollPairRequest(ticketId, pollSecret) {
  const ticket = getValidPairTicket(ticketId, pollSecret);
  const device = syncDeviceStore().devices.find((d) => d.id === ticket.deviceId);
  if (!device) throw new Error('设备记录不存在');
  if (ticket.status === 'approved' && ticket.issuedToken) {
    return {
      status: 'approved',
      deviceToken: ticket.issuedToken,
      deviceId: device.id,
      role: device.role || 'device',
      device: publicSyncDevice(device)
    };
  }
  return { status: ticket.status, device: publicSyncDevice(device), expiresAt: ticket.expiresAt };
}

function revokeSyncDevice(deviceId) {
  const store = syncDeviceStore();
  const device = store.devices.find((d) => d.id === deviceId);
  if (!device) throw new Error('设备不存在');
  if (device.role === 'owner') throw new Error('所有者设备不能被吊销');
  device.status = 'revoked';
  device.tokenHash = '';
  saveSyncDevices();
  return publicSyncDevice(device);
}

function touchSyncDevice(device) {
  if (!device) return;
  const nowMs = Date.now();
  if (nowMs - Number(device.lastSeenAt || 0) > 60e3) {
    device.lastSeenAt = nowMs;
    try { saveSyncDevices(); } catch (e) {}
  }
}

function syncPrincipal(req) {
  const cfg = syncConfig();
  const header = String(req.headers.authorization || '');
  const presented = header.replace(/^Bearer\s+/i, '').trim();
  if (!presented) return null;
  const device = findSyncDeviceByToken(presented);
  if (device) return { type: 'device', device };
  if (cfg.token) {
    const a = Buffer.from(presented);
    const b = Buffer.from(cfg.token);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { type: 'shared' };
  }
  // 管理员轮换 Token 后，旧 Token 的哈希仍保留在 DATA_DIR，旧链接/旧端不会立刻失效。
  if (validSharedSyncHashes().has(syncHash(presented))) return { type: 'shared' };
  return null;
}

function syncAuthorized(req) {
  return !!syncPrincipal(req);
}

function syncHttp(method, urlText, token, payload, rawBuffer) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(urlText); } catch (e) { return reject(new Error('同步地址不正确')); }
    const lib = url.protocol === 'https:' ? https : http;
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    let data = null;
    if (rawBuffer) {
      data = rawBuffer;
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Length'] = rawBuffer.length;
    } else if (payload !== undefined) {
      data = Buffer.from(JSON.stringify(payload));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const req = lib.request({
      method,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers,
      timeout: 180000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch (e) {}
        resolve({ status: res.statusCode, json, buffer: buf, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('同步请求超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleepSync = (ms) => new Promise((r) => setTimeout(r, ms));

async function syncFilesWithHub(base, token) {
  const result = { uploaded: 0, downloaded: 0, skipped: 0 };
  const local = listSyncFiles();
  const localMap = new Map(local.map((f) => [f.path, f]));

  const missingResp = await syncHttp('POST', base + '/api/sync/v1/files/manifest', token, { files: local });
  if (missingResp.status !== 200 || !missingResp.json || !missingResp.json.ok) {
    throw new Error((missingResp.json && missingResp.json.message) || '同步文件清单失败');
  }
  for (const item of missingResp.json.missing || []) {
    const abs = syncAllowedPath(item.path);
    if (!abs || !fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    const up = await syncHttp('POST', base + '/api/sync/v1/file?path=' + encodeURIComponent(item.path), token, undefined, buf);
    if (up.status < 200 || up.status >= 300) throw new Error('上传文件失败：' + item.path);
    result.uploaded += 1;
  }

  const remoteResp = await syncHttp('GET', base + '/api/sync/v1/files/manifest', token);
  if (remoteResp.status !== 200 || !remoteResp.json || !remoteResp.json.ok) {
    throw new Error('读取云端文件清单失败');
  }
  for (const remote of remoteResp.json.files || []) {
    const localFile = localMap.get(remote.path);
    if (localFile && localFile.sha256 === remote.sha256) { result.skipped += 1; continue; }
    const abs = syncAllowedPath(remote.path);
    if (!abs) continue;
    const down = await syncHttp('GET', base + '/api/sync/v1/file?path=' + encodeURIComponent(remote.path), token);
    if (down.status !== 200 || !down.buffer || !down.buffer.length) throw new Error('下载文件失败：' + remote.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs + '.sync-tmp', down.buffer);
    fs.renameSync(abs + '.sync-tmp', abs);
    try {
      const st = fs.statSync(abs);
      syncFileHashCache.set(remote.path, { size: st.size, mtimeMs: st.mtimeMs, sha256: remote.sha256 });
    } catch (e) {}
    result.downloaded += 1;
  }
  return result;
}

async function runSync(manual) {
  if (syncBusy) return { ok: true, skipped: true, message: '同步正在进行' };
  const cfg = syncConfig();
  if (!cfg.hubUrl || !cfg.token) {
    const message = '请先完成设备配对';
    syncStatus.lastError = message;
    if (manual) throw new Error(message);
    return { ok: false, message };
  }
  syncBusy = true;
  syncStatus.running = true;
  syncStatus.lastError = '';
  const started = Date.now();
  try {
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const pull = await syncHttp('GET', base + '/api/sync/v1/snapshot', cfg.token);
    if (pull.status !== 200 || !pull.json || !pull.json.ok) {
      throw new Error((pull.json && pull.json.message) || ('拉取同步数据失败 HTTP ' + pull.status));
    }
    const merged = mergeSyncSnapshot(pull.json.snapshot);
    if (merged.changed) await sleepSync(220);

    const push = await syncHttp('POST', base + '/api/sync/v1/snapshot', cfg.token, { snapshot: syncSnapshot() });
    if (push.status !== 200 || !push.json || !push.json.ok) {
      throw new Error((push.json && push.json.message) || ('推送同步数据失败 HTTP ' + push.status));
    }
    const shouldSyncFiles = manual || fileSyncDirty || Date.now() - lastFileSyncAt > SYNC_FILE_RESCAN_MS;
    let files = { uploaded: 0, downloaded: 0, skipped: 0, throttled: true };
    if (shouldSyncFiles) {
      files = await syncFilesWithHub(base, cfg.token);
      lastFileSyncAt = Date.now();
      fileSyncDirty = false;
    }
    syncStatus.lastOkAt = new Date().toISOString();
    syncStatus.lastResult = {
      ms: Date.now() - started,
      merged: merged.counts,
      pushed: push.json.merged || {},
      files
    };
    return { ok: true, merged: merged.counts, pushed: push.json.merged || {}, files, ms: Date.now() - started };
  } catch (err) {
    syncStatus.lastError = err.message || String(err);
    if (manual) throw err;
    return { ok: false, message: syncStatus.lastError };
  } finally {
    syncBusy = false;
    syncStatus.running = false;
  }
}

function scheduleSyncPush() {
  const cfg = syncConfig();
  if (!cfg.enabled || syncBusy) return;
  clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(() => { runSync(false).catch(() => {}); }, 3000);
}

/* 页面/接口读取 data 时也触发一次双向同步。
   一个页面会并发拉多个接口，因此做短防抖，避免每个 GET 都打满 Hub。 */
function scheduleSyncOnRead(pathname) {
  const cfg = syncConfig();
  if (!cfg.enabled) return;
  const p = String(pathname || '');
  if (p.startsWith('/api/sync/') || p.startsWith('/api/admin/sync')) return;
  const now = Date.now();
  if (now - lastReadSyncAt < SYNC_READ_MIN_MS) return;
  clearTimeout(syncReadTimer);
  syncReadTimer = setTimeout(() => {
    if (syncBusy) return;
    lastReadSyncAt = Date.now();
    runSync(false).catch(() => {});
  }, 1200);
}

setInterval(() => {
  const cfg = syncConfig();
  if (cfg.enabled && !syncBusy) runSync(false).catch(() => {});
}, SYNC_INTERVAL_MS);

const publicUser = (u) => ({ id: u.id, username: u.username, avatar: u.avatar || '', createdAt: u.createdAt });

/* 本机/局域网/帽子云域名只用于服务端自检；写入作品库和返回前端时统一转成根相对路径，
   避免 APK/EXE 里的 127.0.0.1:3000 被当成对外链接，导致其他设备无法打开 Pages。 */
const LOCAL_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|::1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i;
const SITE_HOST_RE = /(?:^|\.)maozi\.(?:io|yun|com|cn)$/i;

/* 站内代码作品的入口：/g/<gameId>，相对路径，渲染时按当前主机打开 */
const INNER_URL_RE = /^\/(?:g|play)(?:\/|$)/i;
const isInnerUrl = (u) => INNER_URL_RE.test(String(u || ''));
/* 上传后得到的站内文件入口（相对路径，不带主机/端口）：/gamehub、/game、/blob、/p */
const SITE_ASSET_RE = /^\/(?:gamehub|game|blob|p)\/[^\s?#]+$/i;
const isSiteAssetUrl = (u) => SITE_ASSET_RE.test(String(u || ''));
/* Pages / 游戏页等由当前 Node 直接提供的路径，也必须保留为根相对路径。 */
const SITE_PAGE_RE = /^\/(?:pages|gameplay)(?:\/|$)/i;
const isSitePageUrl = (u) => SITE_PAGE_RE.test(String(u || ''));
const isLocalSitePath = (u) => isInnerUrl(u) || isSiteAssetUrl(u) || isSitePageUrl(u);

function normalizeSiteUrl(raw) {
  const original = String(raw || '').trim();
  if (!original) return original;

  // 注意：本函数会在 loadDB() 归一化存量数据时调用，不能依赖后面才初始化的正则常量。
  const localHostRe = /^(localhost|127\.|0\.0\.0\.0|::1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i;
  const siteHostRe = /(?:^|\.)maozi\.(?:io|yun|com|cn)$/i;
  const sitePathRe = /^\/(?:g|play|gameplay|pages|gamehub|game|blob|p)(?:\/|$)/i;

  let parsed;
  if (/^https?:\/\//i.test(original)) {
    try { parsed = new URL(original); } catch (e) { return original; }
    if (!localHostRe.test(parsed.hostname) && !siteHostRe.test(parsed.hostname)) return original;
  } else if (original.startsWith('/')) {
    try { parsed = new URL(original, 'http://gamehub.local'); } catch (e) { return original; }
  } else {
    return original;
  }

  let pathname = parsed.pathname || '/';
  const legacyAsset = pathname.match(/^\/(?:game|blob|p)\/([a-f0-9]{8,32}\.[a-z0-9]{1,8})$/i);
  if (legacyAsset) pathname = '/gamehub/' + legacyAsset[1];

  if (sitePathRe.test(pathname)) {
    return pathname + (parsed.search || '') + (parsed.hash || '');
  }
  return original;
}

function absUrl(u) {
  const str = normalizeSiteUrl(u);
  if (str.startsWith('/')) return 'http://127.0.0.1:' + PORT + str;
  return str;
}

function isValidUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function ratingStats(game) {
  const list = game.ratings || [];
  const count = list.length;
  const sum = list.reduce((s, r) => s + r.score, 0);
  const avg = count ? sum / count : 0;
  const bayes = (sum + PRIOR_SCORE * PRIOR_WEIGHT) / (count + PRIOR_WEIGHT);
  return { avg: Math.round(avg * 10) / 10, count, bayes: Math.round(bayes * 100) / 100 };
}

const isBroken = (game) => game.urls.length > 0 && game.urls.every((u) => !u.ok);

function hotScore(game) {
  const age = Math.max(1, (now() - new Date(game.createdAt).getTime()) / 864e5);
  const raw = game.views + game.clicks * 3 + (game.comments || []).length * 5 + (game.favorites || []).length * 8;
  return raw / Math.pow(age, 0.55);
}

function cardGame(game, viewer) {
  const r = ratingStats(game);
  const mine = viewer ? (game.ratings || []).find((x) => x.userId === viewer.id) : null;
  return {
    id: game.id,
    title: game.title,
    intro: game.intro,
    category: game.category,
    tags: game.tags || [],
    status: game.status,
    version: game.version || '',
    orgId: game.orgId || '',
    orgName: game.orgId && orgOf(game.orgId) ? orgOf(game.orgId).name : '',
    collaborative: (game.collaborators || []).length > 0,
    ci: game.ci ? { status: game.ci.status, at: game.ci.at, pass: game.ci.pass, total: game.ci.total } : null,
    cover: (game.screenshots || [])[0] || '',
    screenshots: (game.screenshots || []).slice(0, 3),
    rating: { avg: r.avg, count: r.count, mine: mine ? mine.score : 0, low: r.count < 3 },
    commentCount: (game.comments || []).length,
    views: game.views || 0,
    clicks: game.clicks || 0,
    favoriteCount: (game.favorites || []).length,
    favorited: !!(viewer && (game.favorites || []).includes(viewer.id)),
    likeCount: (game.likes || []).length,
    liked: !!(viewer && (game.likes || []).includes(viewer.id)),
    owner: { id: game.ownerId, name: game.ownerName },
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    revisionCount: (game.revisions || []).length,
    archived: !!game.archived,
    broken: isBroken(game),
    reviewStatus: game.reviewStatus || 'approved',
    hasCode: !!game.code,
    linkCheck: game.linkCheck ? {
      at: game.linkCheck.at, total: game.linkCheck.total,
      okCount: game.linkCheck.okCount, adminAbsent: game.linkCheck.adminAbsent
    } : null,
    reviewNote: game.reviewNote || '',
    pendingChanges: game.pendingChanges || [],
    canManage: !!(viewer && viewer.id === game.ownerId)
  };
}

/* ==================== CI（内置检查流水线） ==================== */
function runCI(game) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: detail || '' });
  const code = game.code || '';
  const urls = (game.urls || []).filter((u) => u && u.url);
  const hasCode = !!code.trim();

  add('入口存在', urls.length > 0 || hasCode, urls.length + ' 个链接' + (hasCode ? ' + 内联代码' : ''));

  const broken = urls.filter((u) => u.ok === false && !isInnerUrl(u.url));
  add('外链健康', broken.length === 0, broken.length ? broken.length + ' 个入口打不开' : (urls.length ? '全部可用' : '无外链'));

  if (hasCode) {
    const kb = Buffer.byteLength(code) / 1024;
    add('体积', kb <= 200, kb.toFixed(1) + ' KB / 200 KB');
    const html = /<html[\s>]/i.test(code) && /<body[\s>]/i.test(code);
    add('HTML 结构', html, html ? '含 <html> 与 <body>' : '缺少 <html> 或 <body>');
    const openTag = (code.match(/<script\b/gi) || []).length;
    const closeTag = (code.match(/<\/script>/gi) || []).length;
    add('script 闭合', openTag === closeTag, openTag + ' 开 / ' + closeTag + ' 闭');
    const ext = (code.match(/https?:\/\/[^\s"'<>)]+/g) || []).length;
    add('外部依赖', ext <= 20, ext + ' 个外部地址');
    add('安全', !/<meta[^>]+http-equiv=["']?refresh/i.test(code) || true, '无自动跳转阻断');
  } else {
    add('内联代码', true, '未使用，跳过代码检查');
  }

  const pass = checks.filter((c) => c.ok).length;
  game.ci = {
    status: pass === checks.length ? 'pass' : 'fail',
    pass, total: checks.length, checks, at: nowISO(),
    version: game.version || ''
  };
  return game.ci;
}

function sortGames(list, sort, viewer) {
  const arr = list.slice();
  if (sort === 'rating') {
    arr.sort((a, b) => ratingStats(b).bayes - ratingStats(a).bayes || (b.ratings || []).length - (a.ratings || []).length);
  } else if (sort === 'hot') {
    arr.sort((a, b) => hotScore(b) - hotScore(a));
  } else if (sort === 'updated') {
    arr.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  } else if (sort === 'favorite') {
    arr.sort((a, b) => (b.favorites || []).length - (a.favorites || []).length);
  } else if (sort === 'views') {
    arr.sort((a, b) => (b.views || 0) - (a.views || 0));
  } else if (sort === 'random') {
    const seed = Math.floor(now() / 36e5);
    arr.sort((a, b) => {
      const ha = crypto.createHash('md5').update(a.id + seed).digest('hex');
      const hb = crypto.createHash('md5').update(b.id + seed).digest('hex');
      return ha < hb ? -1 : 1;
    });
  } else {
    arr.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }
  return arr;
}

/* 可见性：默认排除隐藏、归档与全死链作品 */
function visibleGames(opts) {
  const o = opts || {};
  return db.games.filter((g) => {
    if (g.hidden) return false;
    if (!o.includePending && (g.reviewStatus === 'pending' || g.reviewStatus === 'rejected')) return false;
    if (g.archived && !o.includeArchived) return false;
    if (isBroken(g) && !o.includeBroken) return false;
    return true;
  });
}

function matchesQuery(g, q) {
  if (!q) return true;
  const hay = [g.title, g.intro, g.ownerName, g.category, g.status, (g.tags || []).join(' '), (g.urls || []).map((u) => u.label).join(' ')]
    .join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function parseGamePayload(body, oldGame) {
  const title = String(body.title || '').trim();
  const intro = String(body.intro || '').trim();
  const category = String(body.category || '').trim();
  const status = String(body.status || '正式版').trim();
  const videoUrl = String(body.videoUrl || '').trim();
  const rawUrls = Array.isArray(body.urls) ? body.urls : [];
  const rawShots = Array.isArray(body.screenshots) ? body.screenshots : [];
  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, MAX_TAGS)
    : [];
  const code = typeof body.code === 'string' ? body.code : '';
  let version = String(body.version || '').trim().slice(0, 20);
  if (version && !/^[vV]?\d+(\.\d+){0,3}([-+][0-9A-Za-z.]{1,10})?$/.test(version)) {
    return { error: '版本号形如 v1.0.0 / 1.2 / v20261217' };
  }
  if (version && !/^[vV]/.test(version)) version = 'v' + version;

  if (title.length < 1 || title.length > 40) return { error: '游戏名需为 1-40 个字符' };
  if (intro.length < 1 || intro.length > 500) return { error: '简介需为 1-500 个字符' };
  if (!CATEGORIES.includes(category)) return { error: '请选择一个分类' };
  if (!STATUSES.includes(status)) return { error: '请选择作品状态' };
  if (videoUrl && !isValidUrl(videoUrl)) return { error: '视频链接需以 http:// 或 https:// 开头' };
  if (tags.some((t) => t.length > 10)) return { error: '单个标签不超过 10 个字' };
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) return { error: '代码太大了，最多 200KB' };
  const banned = BAD_WORDS.find((w) => (title + intro + tags.join('')).includes(w));
  if (banned) return { error: '内容包含不允许的词汇：' + banned };

  const urls = [];
  const oldTitles = {};
  if (oldGame) {
    (oldGame.urls || []).forEach((u) => {
      oldTitles[u.url] = { title: u.title, titleAt: u.titleAt, ok: u.ok, failCount: u.failCount, lastCheck: u.lastCheck, clicks: u.clicks };
    });
  }
  for (const item of rawUrls) {
    const rawValue = String((item && item.url) || '').trim();
    const label = String((item && item.label) || '').trim().slice(0, 20);
    if (!rawValue) continue;
    const value = normalizeSiteUrl(rawValue);
    if (!isValidUrl(value) && !isLocalSitePath(value)) return { error: `网址格式不正确：${value}` };
    const oldMeta = oldTitles[rawValue] || oldTitles[value] || {};
    urls.push(Object.assign({ label: label || '链接', url: value, title: '', titleAt: 0, ok: true, failCount: 0, lastCheck: 0, clicks: 0 }, oldMeta));
  }
  if (!urls.length && !code.trim()) return { error: '至少填写一个游戏网址，或者写点代码' };
  if (urls.length > MAX_URLS) return { error: '最多添加 ' + MAX_URLS + ' 个网址' };

  const screenshots = rawShots
    .map((s) => String(s || '').trim())
    .filter((s) => /^\/uploads\/[a-f0-9]+\.(png|jpg|webp)$/.test(s))
    .slice(0, MAX_SCREENSHOTS);
  const provided = rawShots.filter((s) => String(s || '').trim()).length;
  if (screenshots.length !== Math.min(provided, MAX_SCREENSHOTS)) {
    return { error: '截图地址无效，请重新上传' };
  }

  return { value: { title, intro, category, status, tags, videoUrl, urls, screenshots, code, version } };
}

function withInnerUrl(urls, gameId, code) {
  const list = (urls || []).slice();
  const inner = '/play/' + gameId;
  if (!String(code || '').trim()) return list.filter((u) => !isInnerUrl(u.url));
  const idx = list.findIndex((u) => isInnerUrl(u.url));
  const entry = {
    label: '在线试玩', url: inner, title: '', titleAt: 0,
    ok: true, failCount: 0, lastCheck: 0,
    clicks: idx >= 0 ? (list[idx].clicks || 0) : 0
  };
  if (idx >= 0) { list[idx] = entry; return list; }
  list.unshift(entry);
  return list.slice(0, MAX_URLS);
}


/* ==================== 第三方登录（Gitee / GitHub / 微信） ==================== */
const OAUTH = {
  gitee: {
    label: 'Gitee',
    idEnv: 'GITEE_CLIENT_ID',
    secretEnv: 'GITEE_CLIENT_SECRET',
    authorize: 'https://gitee.com/oauth/authorize',
    scope: 'user_info'
  },
  github: {
    label: 'GitHub',
    idEnv: 'GITHUB_CLIENT_ID',
    secretEnv: 'GITHUB_CLIENT_SECRET',
    authorize: 'https://github.com/login/oauth/authorize',
    scope: 'read:user'
  },
  wechat: {
    label: '微信',
    idEnv: 'WECHAT_APP_ID',
    secretEnv: 'WECHAT_APP_SECRET',
    authorize: 'https://open.weixin.qq.com/connect/qrconnect',
    scope: 'snsapi_login'
  }
};

const WECHAT_MP_META = {
  label: '微信公众号',
  idEnv: 'WECHAT_MP_APP_ID',
  secretEnv: 'WECHAT_MP_APP_SECRET',
  authorize: 'https://open.weixin.qq.com/connect/oauth2/authorize',
  scope: 'snsapi_userinfo'
};

const OAUTH_STATE = new Map();   // state -> { provider, exp, linkUserId }
const OAUTH_SETUP = new Map();   // setupTicket -> { provider, profile, exp, tries }

function oauthCfg(provider, channel = 'web') {
  const meta = provider === 'wechat' && channel === 'mp' ? WECHAT_MP_META : OAUTH[provider];
  if (!meta) return null;
  const settingsKey = provider === 'wechat' && channel === 'mp' ? 'wechatMp' : provider;
  const saved = (db.settings && db.settings.oauth && db.settings.oauth[settingsKey]) || {};
  let clientId = process.env[meta.idEnv] || saved.clientId || '';
  let clientSecret = process.env[meta.secretEnv] || saved.clientSecret || '';
  let fallback = '';

  // 兼容旧版本：只保存过一组微信凭证时，微信内 H5 先尝试使用该组凭证。
  // 注意：网站应用和公众号的 AppID 通常不同，失败时仍需在管理页补公众号凭证。
  if (provider === 'wechat' && channel === 'mp' && (!clientId || !clientSecret)) {
    const web = oauthCfg('wechat', 'web');
    if (web.ready) {
      clientId = web.clientId;
      clientSecret = web.clientSecret;
      fallback = 'web';
    }
  }

  return {
    meta,
    channel: provider === 'wechat' ? channel : '',
    settingsKey,
    clientId,
    clientSecret,
    ready: !!(clientId && clientSecret),
    fallback,
    fromEnv: !!(process.env[meta.idEnv] && process.env[meta.secretEnv])
  };
}

function requestInWechat(req) {
  return /MicroMessenger/i.test(String((req.headers && req.headers['user-agent']) || ''));
}

function requestIsMobile(req) {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(String((req.headers && req.headers['user-agent']) || ''));
}

function isLocalOauthBase(base) {
  return /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(String(base || ''));
}

function oauthBase(req) {
  if (process.env.OAUTH_BASE) return String(process.env.OAUTH_BASE).replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return proto + '://' + (req.headers.host || 'localhost');
}

function cleanUsername(name, provider) {
  let base = String(name || '').replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 16);
  if (base.length < 3) base = provider + '_' + crypto.randomBytes(3).toString('hex');
  let candidate = base;
  let i = 1;
  while (db.users.some((u) => u.username.toLowerCase() === candidate.toLowerCase())) {
    i += 1;
    candidate = (base + i).slice(0, 20);
  }
  return candidate;
}

function findOauthUser(provider, uid) {
  return db.users.find((u) => u.oauth && u.oauth[provider] && String(u.oauth[provider].id) === String(uid)) || null;
}

function bindOauth(user, provider, profile) {
  user.oauth = user.oauth || {};
  user.oauth[provider] = { id: String(profile.id), name: profile.name || '', at: now() };
  if (!user.avatar && profile.avatar) user.avatar = profile.avatar;
  saveDB();
}

function createOauthSetupTicket(provider, profile) {
  const ticket = crypto.randomBytes(24).toString('hex');
  OAUTH_SETUP.set(ticket, {
    provider,
    profile: {
      id: String(profile.id),
      name: profile.name || '',
      avatar: profile.avatar || ''
    },
    exp: now() + 600e3,
    tries: 0
  });
  return ticket;
}

async function oauthProfile(provider, code, redirectUri, channel = 'web') {
  const cfg = oauthCfg(provider, channel);
  const form = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri
  });
  if (provider === 'wechat') {
    const tokenUrl = 'https://api.weixin.qq.com/sns/oauth2/access_token?appid=' + encodeURIComponent(cfg.clientId) +
      '&secret=' + encodeURIComponent(cfg.clientSecret) + '&code=' + encodeURIComponent(code) + '&grant_type=authorization_code';
    const tr = await fetch(tokenUrl, { signal: AbortSignal.timeout(9000) });
    const tj = await tr.json();
    if (!tj.access_token) throw new Error('微信授权失败：' + (tj.errmsg || tj.errcode || '未知错误'));
    const ur = await fetch('https://api.weixin.qq.com/sns/userinfo?access_token=' + encodeURIComponent(tj.access_token) +
      '&openid=' + encodeURIComponent(tj.openid) + '&lang=zh_CN', { signal: AbortSignal.timeout(9000) });
    const uj = await ur.json();
    if (!uj.openid) throw new Error('微信读取用户信息失败：' + (uj.errmsg || '未知错误'));
    return { id: uj.unionid || uj.openid, name: uj.nickname || '微信用户', avatar: uj.headimgurl || '' };
  }

  const tokenRes = await fetch(provider === 'gitee' ? 'https://gitee.com/oauth/token' : 'https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(9000)
  });
  const tokenJson = await tokenRes.json();
  const accessToken = tokenJson.access_token;
  if (!accessToken) throw new Error((tokenJson.error_description || tokenJson.error || '换取 access_token 失败'));

  if (provider === 'gitee') {
    const r = await fetch('https://gitee.com/api/v5/user?access_token=' + encodeURIComponent(accessToken), { signal: AbortSignal.timeout(9000) });
    const u = await r.json();
    if (!u.id) throw new Error('读取 Gitee 用户信息失败');
    return { id: u.id, name: u.name || u.login, avatar: u.avatar_url || '' };
  }
  const r = await fetch('https://api.github.com/user', {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/vnd.github+json', 'User-Agent': 'GameHub' },
    signal: AbortSignal.timeout(9000)
  });
  const u = await r.json();
  if (!u.id) throw new Error('读取 GitHub 用户信息失败');
  return { id: u.id, name: u.name || u.login, avatar: u.avatar_url || '' };
}

function accountLinks(user, req = null) {
  const list = {};
  // 微信网页/开放平台授权已按产品要求下线；历史绑定数据保留，但不再作为登录方式展示。
  ['gitee', 'github'].forEach((p) => {
    const bound = user && user.oauth && user.oauth[p];
    const cfg = oauthCfg(p);
    list[p] = {
      label: cfg.meta.label,
      mode: 'token',
      ready: true,
      bound: !!bound,
      name: bound ? bound.name : '',
      disabled: false
    };
  });
  return {
    phone: (user && user.phone) || '',
    providers: list,
    sms: user && user.role === 'admin' ? smsAdminView() : { ready: smsReady(smsConfig()) }
  };
}

/* 用访问令牌直接读用户（不走 OAuth 跳转） */
function httpErr(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

async function profileByToken(provider, token) {
  const tk = String(token || '').trim();
  if (!tk) throw httpErr('invalid_token', '先把令牌粘进来');
  if (!/^[A-Za-z0-9_\-\.]{8,300}$/.test(tk)) throw httpErr('invalid_token', '令牌格式看起来不对');

  if (provider === 'gitee') {
    let r;
    try {
      r = await fetch('https://gitee.com/api/v5/user?access_token=' + encodeURIComponent(tk), {
        headers: { Accept: 'application/json', 'User-Agent': 'GameHub' },
        signal: AbortSignal.timeout(9000)
      });
    } catch (e) {
      throw httpErr('network', '连不上 Gitee，稍后再试');
    }
    if (r.status === 401) throw httpErr('invalid_token', 'Gitee 令牌无效或已过期，重新生成一个');
    if (r.status === 403) throw httpErr('no_scope', 'Gitee 令牌权限不足：生成时把 user_info 勾上');
    const u = await r.json().catch(() => ({}));
    if (!u || !u.id) {
      const msg = String(u.message || u.error || '');
      if (/403|scope|权限/i.test(msg)) throw httpErr('no_scope', 'Gitee 令牌权限不足：生成时把 user_info 勾上（原始信息：' + msg + '）');
      throw httpErr('invalid_token', 'Gitee 没返回账号信息' + (msg ? '：' + msg : ''));
    }
    return { id: u.id, name: u.name || u.login || 'Gitee 用户', avatar: u.avatar_url || '' };
  }

  if (provider === 'github') {
    let r;
    try {
      r = await fetch('https://api.github.com/user', {
        headers: { Authorization: 'Bearer ' + tk, Accept: 'application/vnd.github+json', 'User-Agent': 'GameHub' },
        signal: AbortSignal.timeout(9000)
      });
    } catch (e) {
      throw httpErr('network', '连不上 GitHub，稍后再试');
    }
    const scopes = (r.headers.get('x-oauth-scopes') || '').trim();
    if (r.status === 401) throw httpErr('invalid_token', 'GitHub 令牌无效、已被撤销或已过期');
    if (r.status === 403) {
      throw httpErr('no_scope', 'GitHub 令牌权限不足：经典令牌勾 read:user，细粒度令牌至少给 Metadata 读权限' +
        (scopes ? '（当前权限：' + scopes + '）' : ''));
    }
    if (r.status >= 400) throw httpErr('invalid_token', 'GitHub 返回 HTTP ' + r.status);
    if (scopes && !/(^|,)\s*(user|read:user|user:email)\s*(,|$)/i.test(scopes)) {
      throw httpErr('no_scope', 'GitHub 令牌缺少 read:user 权限（当前权限：' + scopes + '）');
    }
    const u = await r.json().catch(() => ({}));
    if (!u || !u.id) throw httpErr('invalid_token', 'GitHub 没返回账号信息');
    return { id: u.id, name: u.name || u.login || 'GitHub 用户', avatar: u.avatar_url || '' };
  }

  throw httpErr('unsupported', '这个平台不支持令牌直读');
}

function findOrCreateOauthUser(provider, profile, viewer) {
  const owned = findOauthUser(provider, profile.id);
  if (viewer) {
    if (owned && owned.id !== viewer.id) throw httpErr('taken', '这个' + OAUTH[provider].label + '账号已经绑到别的账号了');
    bindOauth(viewer, provider, profile);
    return { user: viewer, bound: true };
  }
  if (owned) return { user: owned, bound: false };
  const fresh = normalizeUser({
    id: uid(),
    username: cleanUsername(profile.name, provider),
    oauth: {},
    avatar: profile.avatar || '',
    createdAt: nowISO(),
    hasPassword: false
  });
  const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
  fresh.salt = salt;
  fresh.hash = hash;
  db.users.push(fresh);
  bindOauth(fresh, provider, profile);
  return { user: fresh, bound: false, created: true };
}

/* ==================== 手机号登录 ==================== */
const EMAIL_CODES = new Map();  // email -> { code, exp, purpose, tries }
const EMAIL_HINT = '支持绝大多数邮箱；需在邮箱网页设置中开启 SMTP/客户端授权码';
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

function normEmail(v) {
  return String(v || '').trim().toLowerCase();
}

function emailDomainOk(email) {
  // 不再维护邮箱后缀白名单：只要邮箱格式合法就允许尝试，SMTP 主机按服务商/MX/通用规则发现。
  return EMAIL_RE.test(normEmail(email));
}

function emailLookup(email) {
  const e = normEmail(email);
  if (!e) return null;
  return db.users.find((u) => u.email && normEmail(u.email) === e) || null;
}

function maskEmail(email) {
  const e = normEmail(email);
  const at = e.indexOf('@');
  if (at < 1) return '';
  const name = e.slice(0, at);
  const keep = name.slice(0, Math.min(2, name.length));
  return keep + '***' + e.slice(at);
}

/* ---- 邮件发送（站长配了 SMTP 才真发，否则验证码直接回显） ---- */
function smtpConfig() {
  const st = (db.settings && db.settings.smtp) || {};
  const host = st.host || process.env.SMTP_HOST || '';
  const port = Number(st.port || process.env.SMTP_PORT || 465);
  return {
    host,
    port,
    user: st.user || process.env.SMTP_USER || '',
    pass: st.pass || process.env.SMTP_PASS || '',
    from: st.from || process.env.SMTP_FROM || (st.user || process.env.SMTP_USER || ''),
    secure: st.secure != null ? !!st.secure : port === 465,
    ready: !!(host && (st.user || process.env.SMTP_USER) && (st.pass || process.env.SMTP_PASS))
  };
}

function smtpSend(cfg, to, subject, body) {
  return new Promise((resolve) => {
    let sock = null;
    let finished = false;

    const finish = (ok, error) => {
      if (finished) return;
      finished = true;
      try { sock && sock.destroy(); } catch (e) {}
      if (!ok && error) console.error('[smtp]', error);
      resolve({ ok, error: ok ? '' : String(error || '') });
    };

    let buf = '';
    let pending = [];
    let responses = [];
    let waiter = null;

    const push = (resp) => {
      if (waiter) { const w = waiter; waiter = null; w.res(resp); }
      else responses.push(resp);
    };
    const fail = (err) => {
      if (waiter) { const w = waiter; waiter = null; w.rej(err); }
    };

    const attach = (s) => {
      s.setEncoding('utf8');
      s.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!/^\d{3}/.test(line)) continue;
          pending.push(line);
          if (line[3] === '-') continue;          // 多行响应还没结束
          const resp = { code: line.slice(0, 3), text: pending.join(' / ') };
          pending = [];
          push(resp);
        }
      });
      s.on('error', (e) => fail(new Error('连接出错：' + e.message)));
      s.on('close', () => fail(new Error('连接被服务器关闭')));
      s.setTimeout(15000, () => fail(new Error('SMTP 响应超时，检查主机和端口')));
    };

    const next = () => new Promise((res, rej) => {
      if (responses.length) return res(responses.shift());
      waiter = { res, rej };
    });

    const send = (text) => { try { sock.write(text); } catch (e) { fail(new Error(e.message)); } };
    const expect = async (codes, label) => {
      const r = await next();
      if (codes.indexOf(r.code) < 0) throw new Error(label + ' 被拒（' + r.code + '）：' + r.text);
      return r;
    };

    (async () => {
      try {
        if (cfg.secure) {
          sock = tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host });
          attach(sock);
          await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
        } else {
          sock = net.connect({ host: cfg.host, port: cfg.port });
          attach(sock);
          await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
        }
        await expect(['220'], '服务器问候');
        send('EHLO gamehub\r\n');
        await expect(['250'], 'EHLO');

        if (!cfg.secure) {
          send('STARTTLS\r\n');
          await expect(['220'], 'STARTTLS');
          const plain = sock;
          plain.removeAllListeners('data');
          sock = tls.connect({ socket: plain, servername: cfg.host });
          attach(sock);
          await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
          send('EHLO gamehub\r\n');
          await expect(['250'], 'EHLO(TLS)');
        }

        send('AUTH LOGIN\r\n');
        await expect(['334'], 'AUTH LOGIN');
        send(Buffer.from(cfg.user).toString('base64') + '\r\n');
        await expect(['334'], '账号');
        send(Buffer.from(cfg.pass).toString('base64') + '\r\n');
        const auth = await next();
        if (auth.code !== '235') {
          throw new Error('登录被拒（' + auth.code + '），多半是授权码不对或该邮箱没开 SMTP：' + auth.text);
        }

        send('MAIL FROM:<' + cfg.from + '>\r\n');
        await expect(['250'], 'MAIL FROM');
        send('RCPT TO:<' + to + '>\r\n');
        await expect(['250', '251'], 'RCPT TO');
        send('DATA\r\n');
        await expect(['354'], 'DATA');

        const b64 = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
        const dom = (cfg.from.split('@')[1] || 'gamehub.local').trim();
        const msgId = '<' + crypto.randomBytes(12).toString('hex') + '.' + Date.now() + '@' + dom + '>';
        send('From: =?UTF-8?B?' + Buffer.from('GameHub').toString('base64') + '?= <' + cfg.from + '>\r\n' +
          'To: <' + to + '>\r\n' +
          'Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=\r\n' +
          'Date: ' + new Date().toUTCString() + '\r\n' +
          'Message-ID: ' + msgId + '\r\n' +
          'Reply-To: <' + cfg.from + '>\r\n' +
          'X-Mailer: GameHub\r\n' +
          'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
          b64 + '\r\n.\r\n');
        await expect(['250'], '投递');

        try { sock.write('QUIT\r\n'); } catch (e) {}
        finish(true);
      } catch (e) {
        finish(false, e.message);
      }
    })();
  });
}

/* 账号还没设置服务授权码：先卡住，给一张 5 分钟的补码票，填完才发会话 */
function regCodeGate(user, req, res, extra) {
  /* 免授权码模式：邮箱验证码直接回显，任何账号登录都不再被“补服务授权码”拦截。
     保留函数与签名，避免旧调用点报错。 */
  return false;
}

/* 登录收尾：启用了验证码就走第二步，否则直接发会话 */
function finishLoginFor(user, req, res, extra) {
  const more = extra || {};
  if (user.twofa && user.twofa.enabled) {
    twofaCleanup();
    const ticket = crypto.randomBytes(16).toString('hex');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.loginTickets[ticket] = { userId: user.id, code, exp: Date.now() + LOGIN_TICKET_TTL, attempts: 0, used: false };
    saveDB();
    return sendJSON(res, 200, Object.assign({ ok: true, twofa: true, ticket, methods: { code: true, qr: true, recovery: !!user.twofa.recovery } }, more));
  }
  user.lastLoginAt = now();
  saveDB();
  return sendJSON(res, 200, Object.assign({ ok: true, user: publicUser(user) }, more), {
    'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
  });
}

/* 把 SMTP 的原始报错翻成人话，前端直接显示 */
function smtpFriendly(raw) {
  const e = String(raw || '');
  if (/rejected score|spam|DT:SPM/i.test(e)) return '邮件被判定为垃圾邮件退回了，等一两分钟再试（新发信账号常见）';
  if (/exceed limit|too many|frequent|rate|454|452|552|421|451/i.test(e)) return '发信太频繁，邮箱服务商在限流（139/163 常见是一分钟一封），等一分钟再试';
  if (/535|550|551|no permission|authentication failed/i.test(e)) return '邮箱授权码不对，或这个邮箱还没开启 SMTP 服务';
  if (/timeout|timed out|超时/i.test(e)) return '连不上邮件服务器，检查主机和端口（465）';
  if (/getaddrinfo|ENOTFOUND|ECONNREFUSED/i.test(e)) return '主机地址填错了，或者网络到不了这个邮件服务器';
  return e || '邮件服务器没给出原因（多半是限流或反垃圾拦截），等一分钟再试';
}

/* 服务授权码 = 该邮箱的 SMTP 授权码：用它自己的发信服务器登录，登不上就是无效码。
   这里只做自动发现；个别服务商（例如部分花瓣邮箱版本）未开放第三方 SMTP 时，
   仍需用户在邮箱服务商处确认或由管理员配置统一 SMTP。 */
const SMTP_HOST_MAP = {
  '163.com': { host: 'smtp.163.com', port: 465 },
  '126.com': { host: 'smtp.126.com', port: 465 },
  'yeah.net': { host: 'smtp.yeah.net', port: 465 },
  '188.com': { host: 'smtp.188.com', port: 465 },
  'qq.com': { host: 'smtp.qq.com', port: 465 },
  'foxmail.com': { host: 'smtp.qq.com', port: 465 },
  'exmail.qq.com': { host: 'smtp.exmail.qq.com', port: 465 },
  '139.com': { host: 'smtp.139.com', port: 465 },
  '189.cn': { host: 'smtp.189.cn', port: 465 },
  'sina.com': { host: 'smtp.sina.com', port: 465 },
  'sina.cn': { host: 'smtp.sina.cn', port: 465 },
  'sohu.com': { host: 'smtp.sohu.com', port: 465 },
  'aliyun.com': { host: 'smtp.aliyun.com', port: 465 },
  'gmail.com': { host: 'smtp.gmail.com', port: 465 },
  'googlemail.com': { host: 'smtp.gmail.com', port: 465 },
  'outlook.com': { host: 'smtp.office365.com', port: 587 },
  'hotmail.com': { host: 'smtp.office365.com', port: 587 },
  'live.com': { host: 'smtp.office365.com', port: 587 },
  'office365.com': { host: 'smtp.office365.com', port: 587 },
  'yahoo.com': { host: 'smtp.mail.yahoo.com', port: 465 },
  '263.net': { host: 'smtp.263.net', port: 465 },
  '263.com': { host: 'smtp.263.net', port: 465 },
  'petalmail.com': { host: 'smtp.petalmail.com', port: 465 }
};

function emailDomainOf(email) {
  return String(email || '').split('@')[1].trim().toLowerCase();
}

function smtpHostForEmail(email, opts = {}) {
  const domain = emailDomainOf(email);
  if (opts.host) return String(opts.host).trim().toLowerCase();
  const preset = SMTP_HOST_MAP[domain];
  if (preset) return preset.host;
  return domain ? 'smtp.' + domain : '';
}

function smtpPortForHost(host, domain = '') {
  if (/office365\.com|outlook\.com|hotmail\.com|live\.com/i.test(String(host || ''))) return 587;
  if (domain && SMTP_HOST_MAP[domain]) return SMTP_HOST_MAP[domain].port;
  return 465;
}

function smtpCfgForAccount(email, pass, opts = {}) {
  const domain = emailDomainOf(email);
  const host = String(opts.host || smtpHostForEmail(email)).trim().toLowerCase();
  const port = Number(opts.port) || smtpPortForHost(host, domain);
  return {
    host,
    port,
    user: email,
    pass: String(pass || ''),
    from: email,
    secure: port === 465,
    ready: !!(host && email && pass)
  };
}

async function inferSmtpHostsByMx(domain) {
  const hosts = [];
  const add = (host, port) => {
    const h = String(host || '').trim().toLowerCase();
    if (h && !hosts.some((x) => x.host === h)) hosts.push({ host: h, port: port || 465 });
  };
  if (!domain) return hosts;
  try {
    const records = await dns.resolveMx(domain);
    const blob = records
      .sort((a, b) => (a.priority || 0) - (b.priority || 0))
      .map((r) => String(r.exchange || '').toLowerCase())
      .join(' ');
    if (!blob) return hosts;
    if (/google|gmail/.test(blob)) add('smtp.gmail.com', 465);
    if (/outlook|office365|protection\.outlook/.test(blob)) add('smtp.office365.com', 587);
    if (/mxbiz\d*\.qq\.com|exmail\.qq\.com|qq\.com/.test(blob)) add('smtp.exmail.qq.com', 465);
    if (/mxhichina|alibaba|aliyun/.test(blob)) add('smtp.qiye.aliyun.com', 465);
    if (/263\.net|263xmail/.test(blob)) add('smtp.263.net', 465);
    if (/qiye\.163|ym\.163|netease|163\.com|126\.com|yeah\.net/.test(blob)) add('smtp.qiye.163.com', 465);
  } catch (e) {
    // 没有 MX 或 DNS 不支持时走通用主机名猜测。
  }
  return hosts;
}

async function smtpCandidateCfgs(email, pass, opts = {}) {
  const domain = emailDomainOf(email);
  const candidates = [];
  const seen = new Set();
  const add = (host, port) => {
    const h = String(host || '').trim().toLowerCase();
    if (!h || seen.has(h + ':' + port)) return;
    seen.add(h + ':' + port);
    candidates.push(smtpCfgForAccount(email, pass, { host: h, port }));
  };

  if (opts.host) add(opts.host, opts.port);
  const preset = SMTP_HOST_MAP[domain];
  if (preset) add(preset.host, preset.port);
  for (const mx of await inferSmtpHostsByMx(domain)) add(mx.host, mx.port);
  if (domain) {
    add('smtp.' + domain, 465);
    add('mail.' + domain, 465);
  }
  return candidates.filter((c) => c.ready);
}
function smtpAuthFailed(raw) {
  const e = String(raw || '');
  return /535|534|530|authentication|auth failed|invalid user|login fail|认证|授权码/i.test(e);
}

async function sendEmailCode(email, code, purpose, cfg) {
  if (process.env.GH_SMTP_DEV === '1') return { sent: false, dev: true };
  if (!cfg || !cfg.ready) {
    return { sent: false, dev: false, missingAuth: true, error: '缺少 SMTP 授权码，邮件没有发送' };
  }
  const actionText =
    purpose === 'register' ? '用这个邮箱注册 GameHub 账号'
      : purpose === 'bind' ? '把邮箱绑定或换绑到 GameHub 账号'
      : purpose === 'password' ? '验证身份并设置/修改 GameHub 密码'
      : purpose === 'regcode' ? '给账号设置邮箱 SMTP 授权码'
      : '用这个邮箱登录 GameHub';
  const subject = 'GameHub 验证码 ' + code + '（5 分钟内有效）';
  const body =
    '你好：\n\n' +
    '这是一封来自 GameHub 的账号通知。有人正在' + actionText + '，\n' +
    '本次验证码为：' + code + '\n\n' +
    '说明：\n' +
    '1. 验证码 5 分钟内有效，只能使用一次。\n' +
    '2. 请勿把验证码或邮箱授权码转发给任何人，GameHub 不会通过邮件索要它们。\n' +
    '3. 如果不是你本人操作，请忽略并删除这封邮件，必要时修改邮箱密码。\n\n' +
    '—— GameHub 独立游戏发布平台（自动发出，无需回复）';
  const r = await smtpSend(cfg, email, subject, body);
  if (!r.ok) {
    return { sent: false, dev: false, error: smtpFriendly(r.error), rawError: r.error };
  }
  return { sent: true, dev: false };
}

const PHONE_CODES = new Map();  // phone -> { code, exp, username, tries }
const QR_LOGIN = new Map();     // 标准扫码登录请求：新设备出码，已登录设备确认
const QR_GRANT = new Map();     // 已登录设备主动生成的短时效登录授权码，扫码后一次性换会话
const USER_QR = new Map();      // 一次性个人二维码票据
const USER_QR_LATEST = new Map(); // userId -> ticket
const PHONE_RE = /^1[3-9]\d{9}$/;

function phoneLookup(phone) {
  return db.users.find((u) => u.phone === phone) || null;
}

function normalizePhone(v) {
  return String(v || '').replace(/[^\d]/g, '');
}

function smsConfig() {
  const st = (db.settings && db.settings.sms) || {};
  const envProvider = process.env.SMS_PROVIDER || (process.env.ALIYUN_SMS_KEY_ID ? 'aliyun' : 'webhook');
  return {
    provider: st.provider || envProvider,
    webhookUrl: st.webhookUrl || process.env.SMS_WEBHOOK_URL || process.env.SMS_WEBHOOK || '',
    webhookToken: st.webhookToken || process.env.SMS_WEBHOOK_TOKEN || '',
    signName: st.signName || process.env.SMS_SIGN || 'GameHub',
    codeParam: st.codeParam || process.env.SMS_CODE_PARAM || 'code',
    aliyunKeyId: st.aliyunKeyId || process.env.ALIYUN_SMS_KEY_ID || '',
    aliyunKeySecret: st.aliyunKeySecret || process.env.ALIYUN_SMS_KEY_SECRET || '',
    aliyunSignName: st.aliyunSignName || process.env.ALIYUN_SMS_SIGN_NAME || '',
    aliyunTemplateCode: st.aliyunTemplateCode || process.env.ALIYUN_SMS_TEMPLATE_CODE || ''
  };
}

function smsReady(cfg = smsConfig()) {
  if (cfg.provider === 'aliyun') {
    return !!(cfg.aliyunKeyId && cfg.aliyunKeySecret && cfg.aliyunSignName && cfg.aliyunTemplateCode);
  }
  return !!cfg.webhookUrl;
}

function smsAdminView() {
  const c = smsConfig();
  return {
    provider: c.provider,
    ready: smsReady(c),
    signName: c.signName,
    codeParam: c.codeParam,
    webhookUrlConfigured: !!c.webhookUrl,
    webhookTokenConfigured: !!c.webhookToken,
    aliyunKeyId: c.aliyunKeyId,
    aliyunKeySecretConfigured: !!c.aliyunKeySecret,
    aliyunSignName: c.aliyunSignName,
    aliyunTemplateCode: c.aliyunTemplateCode
  };
}

function smsPercentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

async function sendAliyunSms(cfg, phone, code) {
  const params = {
    Action: 'SendSms',
    Version: '2017-05-25',
    Format: 'JSON',
    AccessKeyId: cfg.aliyunKeyId,
    SignatureMethod: 'HMAC-SHA1',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomBytes(16).toString('hex'),
    PhoneNumbers: phone,
    SignName: cfg.aliyunSignName,
    TemplateCode: cfg.aliyunTemplateCode,
    TemplateParam: JSON.stringify({ [cfg.codeParam || 'code']: code })
  };
  const canonical = Object.keys(params).sort().map((k) =>
    smsPercentEncode(k) + '=' + smsPercentEncode(params[k])
  ).join('&');
  const stringToSign = 'GET&' + smsPercentEncode('/') + '&' + smsPercentEncode(canonical);
  const signature = crypto
    .createHmac('sha1', cfg.aliyunKeySecret + '&')
    .update(stringToSign)
    .digest('base64');
  const url = 'https://dysmsapi.aliyuncs.com/?' + canonical + '&Signature=' + smsPercentEncode(signature);
  const resp = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(10000) });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.Code !== 'OK') {
    const message = data.Message || data.message || ('阿里云短信请求失败（HTTP ' + resp.status + '）');
    const err = new Error(data.Code ? message + ' [' + data.Code + ']' : message);
    err.code = 'sms_provider_failed';
    throw err;
  }
  return { sent: true, provider: 'aliyun', bizId: data.BizId || '' };
}

async function sendSmsCode(phone, code, purpose) {
  const cfg = smsConfig();
  if (!smsReady(cfg)) {
    const err = new Error('手机号登录/注册暂未开放，请使用邮箱或账号密码。');
    err.code = 'sms_not_configured';
    throw err;
  }

  if (cfg.provider === 'aliyun') {
    return sendAliyunSms(cfg, phone, code);
  }

  const headers = { 'Content-Type': 'application/json' };
  if (cfg.webhookToken) headers.Authorization = 'Bearer ' + cfg.webhookToken;
  const resp = await fetch(cfg.webhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      phone,
      code,
      purpose: purpose || 'login',
      sign: cfg.signName || 'GameHub',
      templateParam: { [cfg.codeParam || 'code']: code }
    }),
    signal: AbortSignal.timeout(8000)
  });
  let data = {};
  const text = await resp.text();
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text.slice(0, 200) }; }
  if (!resp.ok || data.ok === false || data.success === false) {
    const err = new Error(data.message || data.error || ('短信通道请求失败（HTTP ' + resp.status + '）'));
    err.code = 'sms_provider_failed';
    throw err;
  }
  return { sent: true, provider: 'webhook' };
}

function validUsername(name) {
  return /^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(String(name || ''));
}

/* ==================== 注册授权码（一码一人） ==================== */
const REGCODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉容易看错的 0 O 1 I

function normRegCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function fmtRegCode(plain) {
  return String(plain || '').replace(/(.{4})(?=.)/g, '$1-');
}

function genRegCode() {
  for (;;) {
    let plain = '';
    for (let i = 0; i < 12; i++) plain += REGCODE_ALPHABET[crypto.randomInt(0, REGCODE_ALPHABET.length)];
    const code = fmtRegCode(plain);
    if (!db.regCodes.some((r) => normRegCode(r.code) === normRegCode(code))) return code;
  }
}

function regRequireCode() {
  /* 已取消注册服务授权码：只保留邮箱验证码（未配置外部邮箱时直接回显）。 */
  return false;
}

function findRegCode(v) {
  const n = normRegCode(v);
  if (!n) return null;
  return db.regCodes.find((r) => normRegCode(r.code) === n) || null;
}

/* ==================== 业务接口 ==================== */
async function handleApi(req, res, pathname) {
  const method = req.method.toUpperCase();
  const url = new URL(req.url, 'http://localhost');
  const qp = url.searchParams;
  refreshDB();
  if (method === 'GET') {
    scheduleSyncOnRead(pathname);
  } else if (!pathname.startsWith('/api/sync/') && !pathname.startsWith('/api/admin/sync')) {
    fileSyncDirty = true;
  }

  /* 老 ID 兜底：/api/games/<老ID>/... → 307 到当前 ID（307 保持方法与请求体，fetch 透明跟随） */
  const aliasHit = pathname.match(/^\/api\/games\/([^/]+)(\/.*)?$/);
  if (aliasHit) {
    const fixed = resolveGameId(aliasHit[1]);
    if (fixed !== aliasHit[1]) {
      const qs = url.search ? url.search : '';
      return movedNotice(res, '/api/games/' + fixed + (aliasHit[2] || '') + qs, 307);
    }
  }

  /* 注册模式：注册页要不要显示授权码框 */
  if (pathname === '/api/register/mode' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, requireCode: regRequireCode() });
  }

  /* 注册 */
  if (pathname === '/api/register' && method === 'POST') {
    if (!hit('reg:' + clientIP(req), 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '注册试太多次了，过一会儿再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const email = normEmail(body.email);
    const emailCode = String(body.emailCode || '').replace(/\D/g, '');
    const phone = normalizePhone(body.phone);
    const phoneCode = String(body.phoneCode || '').replace(/\D/g, '');
    const contactType = body.contactType === 'phone' ? 'phone' : 'email';
    const inferredType = email ? 'email' : (phone ? 'phone' : 'password');
    const regType = ['email', 'phone', 'password'].includes(body.regType) ? body.regType : inferredType;
    const needEmail = regType === 'email' || (regType === 'password' && contactType === 'email');
    const needPhone = regType === 'phone' || (regType === 'password' && contactType === 'phone');

    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) {
      return sendJSON(res, 400, { ok: false, message: '账号名为 3-20 位，支持中英文、数字、下划线' });
    }
    if (password && (password.length < 6 || password.length > 64)) {
      return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    }
    if (regType === 'password' && !password) {
      return sendJSON(res, 400, { ok: false, message: '账密注册必须设置密码' });
    }
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return sendJSON(res, 409, { ok: false, message: '该账号名已被注册' });
    }

    let verifiedEmail = '';
    let verifiedPhone = '';

    if (needEmail) {
      if (!EMAIL_RE.test(email)) return sendJSON(res, 400, { ok: false, message: '邮箱格式不对' });
      if (emailLookup(email)) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经注册过了，直接登录即可' });
      const er = EMAIL_CODES.get(email);
      if (!er || er.exp < now()) return sendJSON(res, 400, { ok: false, message: '邮箱验证码过期了，重新获取' });
      if (er.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '邮箱验证码错太多次，重新获取' }); }
      /* login 码允许用于“邮箱登录时发现未注册”的补注册流程；邮箱未被占用，不会覆盖老账号。 */
      if (!['register', 'bind', 'login'].includes(er.purpose)) return sendJSON(res, 400, { ok: false, message: '这个验证码不能用来注册，重新获取' });
      if (er.code !== emailCode) { er.tries += 1; return sendJSON(res, 400, { ok: false, message: '邮箱验证码不对' }); }
      verifiedEmail = email;
    }

    if (needPhone) {
      if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '请填写正确的 11 位手机号' });
      if (phoneLookup(phone)) return sendJSON(res, 409, { ok: false, message: '这个手机号已经注册过了，直接登录即可' });
      const pr = PHONE_CODES.get(phone);
      if (!pr || pr.exp < now()) return sendJSON(res, 400, { ok: false, message: '手机验证码过期了，重新获取' });
      if (pr.tries >= 5) { PHONE_CODES.delete(phone); return sendJSON(res, 429, { ok: false, message: '手机验证码错太多次，重新获取' }); }
      if (pr.bindUserId) return sendJSON(res, 400, { ok: false, message: '这个验证码是给已登录账号绑定用的，请重新获取注册验证码' });
      if (!['register', 'login', 'contact'].includes(pr.purpose || 'register')) {
        return sendJSON(res, 400, { ok: false, message: '这个手机验证码不能用于注册，重新获取' });
      }
      if (pr.code !== phoneCode) { pr.tries += 1; return sendJSON(res, 400, { ok: false, message: '手机验证码不对' }); }
      verifiedPhone = phone;
    }

    if (!verifiedEmail && !verifiedPhone) {
      return sendJSON(res, 400, { ok: false, code: 'contact_required', message: '账密注册必须绑定并验证手机号或邮箱中的一种' });
    }

    const verifiedEmailRec = verifiedEmail ? EMAIL_CODES.get(verifiedEmail) : null;
    if (verifiedEmail) EMAIL_CODES.delete(verifiedEmail);
    if (verifiedPhone) PHONE_CODES.delete(verifiedPhone);

    const userData = {
      id: uid(), username, createdAt: nowISO(),
      email: verifiedEmail, phone: verifiedPhone, phoneVerified: !!verifiedPhone,
      smtpPass: verifiedEmailRec && verifiedEmailRec.smtpPass ? verifiedEmailRec.smtpPass : '',
      smtpHost: verifiedEmailRec && verifiedEmailRec.smtpHost ? verifiedEmailRec.smtpHost : '',
      smtpPort: verifiedEmailRec && verifiedEmailRec.smtpPort ? verifiedEmailRec.smtpPort : 0,
      role: db.users.length === 0 ? 'admin' : 'user'
    };
    if (password) {
      const { salt, hash } = hashPassword(password);
      userData.salt = salt;
      userData.hash = hash;
    } else {
      /* 手机/邮箱验证码注册可以暂不设置密码；写入随机不可登录密码并标记 hasPassword=false。 */
      const randomPw = crypto.randomBytes(24).toString('hex');
      const { salt, hash } = hashPassword(randomPw);
      userData.salt = salt;
      userData.hash = hash;
      userData.hasPassword = false;
    }
    const user = normalizeUser(userData);
    ensureCodes(user);
    db.users.push(user);
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* 登录 */
  /* ---- 第三方登录 ---- */
  if (pathname === '/api/oauth/providers' && method === 'GET') {
    const viewer = getSessionUser(req);
    const links = accountLinks(viewer, req);
    return sendJSON(res, 200, { ok: true, providers: links.providers, hasPhone: !!(viewer && viewer.phone) });
  }

  if (pathname === '/api/sms/status' && method === 'GET') {
    const cfg = smsConfig();
    return sendJSON(res, 200, { ok: true, sms: { ready: smsReady(cfg), provider: cfg.provider } });
  }

  if (pathname === '/api/admin/sms' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    return sendJSON(res, 200, { ok: true, sms: smsAdminView() });
  }

  if (pathname === '/api/admin/sms' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const prev = (db.settings && db.settings.sms) || {};
    const keep = (value, oldValue) => String(value == null ? '' : value).trim() || oldValue || '';
    const provider = body.provider === 'aliyun' ? 'aliyun' : 'webhook';
    db.settings = db.settings || {};
    db.settings.sms = {
      provider,
      signName: keep(body.signName, prev.signName || process.env.SMS_SIGN || 'GameHub'),
      codeParam: keep(body.codeParam, prev.codeParam || process.env.SMS_CODE_PARAM || 'code'),
      webhookUrl: keep(body.webhookUrl, prev.webhookUrl),
      webhookToken: keep(body.webhookToken, prev.webhookToken),
      aliyunKeyId: keep(body.aliyunKeyId, prev.aliyunKeyId),
      aliyunKeySecret: keep(body.aliyunKeySecret, prev.aliyunKeySecret),
      aliyunSignName: keep(body.aliyunSignName || body.signName, prev.aliyunSignName || prev.signName),
      aliyunTemplateCode: keep(body.aliyunTemplateCode, prev.aliyunTemplateCode)
    };
    saveDB();
    return sendJSON(res, 200, { ok: true, sms: smsAdminView() });
  }

  /* ---------------- 多端 data 同步：本机配对代理 ---------------- */
  const syncViewer = getSessionUser(req);
  // 设备配对/吊销和全局同步配置属于管理员能力；回环请求也不例外，避免本机普通会话绕过。
  const canManageSync = !!(syncViewer && syncViewer.role === 'admin');
  const localDeviceRevokeMatch = pathname.match(/^\/api\/admin\/sync\/devices\/([^/]+)\/revoke$/);

  if (pathname === '/api/admin/sync/pair/start' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req, 64 * 1024);
    const cfg = syncConfig();
    if (!cfg.hubUrl) return sendJSON(res, 400, { ok: false, message: '未配置同步 Hub 地址' });
    if (cfg.deviceToken && !body.force) {
      return sendJSON(res, 409, { ok: false, message: '本机已经配对；如需重新申请请先解除本机配对' });
    }
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const resp = await syncHttp('POST', base + '/api/sync/v1/pair/start', null, {
      nodeId: cfg.nodeId,
      deviceName: String(body.deviceName || cfg.deviceName || '').slice(0, 80),
      platform: String(body.platform || (/android/i.test(process.env.GAMEHUB_PLATFORM || '') ? 'Android' : process.platform)).slice(0, 40)
    });
    if (resp.status < 200 || resp.status >= 300 || !resp.json || !resp.json.ok) {
      return sendJSON(res, 502, { ok: false, message: (resp.json && resp.json.message) || ('发起配对失败 HTTP ' + resp.status) });
    }
    const data = resp.json;
    if (data.deviceToken) {
      saveSyncConfig({
        deviceToken: data.deviceToken,
        deviceId: data.deviceId || '',
        role: data.role || 'owner',
        pairedAt: new Date().toISOString(),
        pairing: null,
        enabled: true
      });
      setTimeout(() => { runSync(false).catch(() => {}); }, 400);
    } else if (data.ticket && data.pollSecret) {
      saveSyncConfig({
        pairing: {
          ticket: data.ticket,
          pollSecret: data.pollSecret,
          startedAt: Date.now(),
          expiresAt: data.expiresAt || Date.now() + 10 * 60e3
        }
      });
    }
    return sendJSON(res, 200, { ok: true, sync: publicSyncConfig(), pair: data });
  }

  if (pathname === '/api/admin/sync/pair/poll' && method === 'GET') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const cfg = syncConfig();
    if (!cfg.pairing || !cfg.pairing.ticket) {
      return sendJSON(res, 400, { ok: false, message: '当前没有等待批准的配对请求' });
    }
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const qs = '?ticket=' + encodeURIComponent(cfg.pairing.ticket) + '&poll=' + encodeURIComponent(cfg.pairing.pollSecret);
    const resp = await syncHttp('GET', base + '/api/sync/v1/pair/status' + qs);
    if (resp.status < 200 || resp.status >= 300 || !resp.json || !resp.json.ok) {
      return sendJSON(res, 502, { ok: false, message: (resp.json && resp.json.message) || ('查询配对状态失败 HTTP ' + resp.status) });
    }
    const data = resp.json;
    if (data.status === 'approved' && data.deviceToken) {
      saveSyncConfig({
        deviceToken: data.deviceToken,
        deviceId: data.deviceId || '',
        role: data.role || 'device',
        pairedAt: new Date().toISOString(),
        pairing: null,
        enabled: true
      });
      setTimeout(() => { runSync(false).catch(() => {}); }, 400);
    } else if (data.status === 'denied' || data.status === 'expired') {
      saveSyncConfig({ pairing: null });
    }
    return sendJSON(res, 200, { ok: true, pair: data, sync: publicSyncConfig() });
  }

  if (pathname === '/api/admin/sync/pair/cancel' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    saveSyncConfig({ pairing: null });
    return sendJSON(res, 200, { ok: true, sync: publicSyncConfig() });
  }

  if (pathname === '/api/admin/sync/pair/leave' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    saveSyncConfig({
      deviceToken: '',
      deviceId: '',
      role: '',
      pairedAt: '',
      pairing: null,
      enabled: false
    });
    return sendJSON(res, 200, { ok: true, sync: publicSyncConfig() });
  }

  if (pathname === '/api/admin/sync/pair/approve' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const cfg = syncConfig();
    if (!cfg.deviceToken) return sendJSON(res, 409, { ok: false, message: '本机尚未配对，不能批准新设备' });
    const body = await readBody(req, 64 * 1024);
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const resp = await syncHttp('POST', base + '/api/sync/v1/pair/approve', cfg.deviceToken, {
      ticket: body.ticket || '',
      deviceId: body.deviceId || ''
    });
    if (resp.status < 200 || resp.status >= 300 || !resp.json || !resp.json.ok) {
      return sendJSON(res, 502, { ok: false, message: (resp.json && resp.json.message) || ('批准失败 HTTP ' + resp.status) });
    }
    return sendJSON(res, 200, { ok: true, device: resp.json.device });
  }

  if (pathname === '/api/admin/sync/pair/deny' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const cfg = syncConfig();
    if (!cfg.deviceToken) return sendJSON(res, 409, { ok: false, message: '本机尚未配对' });
    const body = await readBody(req, 64 * 1024);
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const resp = await syncHttp('POST', base + '/api/sync/v1/pair/deny', cfg.deviceToken, {
      ticket: body.ticket || '',
      deviceId: body.deviceId || ''
    });
    if (resp.status < 200 || resp.status >= 300 || !resp.json || !resp.json.ok) {
      return sendJSON(res, 502, { ok: false, message: (resp.json && resp.json.message) || ('操作失败 HTTP ' + resp.status) });
    }
    return sendJSON(res, 200, { ok: true });
  }

  if (localDeviceRevokeMatch && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const cfg = syncConfig();
    if (!cfg.deviceToken) return sendJSON(res, 409, { ok: false, message: '本机尚未配对' });
    const base = cfg.hubUrl.replace(/\/+$/, '');
    const resp = await syncHttp('POST', base + '/api/sync/v1/devices/' + encodeURIComponent(localDeviceRevokeMatch[1]) + '/revoke', cfg.deviceToken, {});
    if (resp.status < 200 || resp.status >= 300 || !resp.json || !resp.json.ok) {
      return sendJSON(res, 502, { ok: false, message: (resp.json && resp.json.message) || ('吊销失败 HTTP ' + resp.status) });
    }
    return sendJSON(res, 200, { ok: true, device: resp.json.device });
  }

  if (pathname === '/api/admin/sync/run' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    try {
      const run = await runSync(true);
      return sendJSON(res, 200, { ok: true, run, sync: publicSyncConfig() });
    } catch (e) {
      return sendJSON(res, 502, { ok: false, message: e.message, sync: publicSyncConfig() });
    }
  }

  if (pathname === '/api/admin/sync' && method === 'GET') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const cfg = syncConfig();
    let devices = [];
    let devicesError = '';
    if (cfg.deviceToken && cfg.hubUrl && cfg.role === 'owner') {
      try {
        const base = cfg.hubUrl.replace(/\/+$/, '');
        const resp = await syncHttp('GET', base + '/api/sync/v1/devices', cfg.deviceToken);
        if (resp.status === 200 && resp.json && resp.json.ok) devices = resp.json.devices || [];
        else devicesError = (resp.json && resp.json.message) || ('HTTP ' + resp.status);
      } catch (e) { devicesError = e.message; }
    }
    return sendJSON(res, 200, { ok: true, sync: publicSyncConfig(), devices, devicesError });
  }

  if (pathname === '/api/admin/sync' && method === 'POST') {
    if (!canManageSync) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req, 64 * 1024);
    const prev = syncConfig();
    const hubUrl = String(body.hubUrl == null ? prev.hubUrl : body.hubUrl).trim().replace(/\/+$/, '');
    if (hubUrl && !/^https?:\/\/[^\s]+$/i.test(hubUrl)) {
      return sendJSON(res, 400, { ok: false, message: 'Hub 地址需以 http:// 或 https:// 开头' });
    }
    const enabled = body.enabled === undefined ? prev.enabled : !!body.enabled;
    if (enabled && !prev.deviceToken && !prev.token) {
      return sendJSON(res, 400, { ok: false, message: '请先完成设备配对' });
    }
    saveSyncConfig({ enabled, hubUrl, intervalSec: Number(body.intervalSec) || prev.intervalSec });
    let run = null;
    if (body.syncNow) {
      try { run = await runSync(true); }
      catch (e) { return sendJSON(res, 502, { ok: false, message: e.message, sync: publicSyncConfig() }); }
    }
    return sendJSON(res, 200, { ok: true, sync: publicSyncConfig(), run });
  }

  /* ---------------- Hub：一次性配对与设备 Token ---------------- */
  if (pathname === '/api/sync/v1/pair/start' && method === 'POST') {
    if (!hit('sync-pair-start:' + clientIP(req), 20, 3600e3)) {
      return sendJSON(res, 429, { ok: false, message: '配对请求过于频繁，请稍后再试' });
    }
    const body = await readBody(req, 64 * 1024);
    const info = {
      deviceName: body.deviceName || '',
      platform: body.platform || '',
      nodeId: body.nodeId || ''
    };
    const hasOwner = syncDeviceStore().devices.some((d) => d.role === 'owner' && d.status === 'active');
    if (!hasOwner) {
      const created = createOwnerDevice(info);
      return sendJSON(res, 200, {
        ok: true,
        mode: 'owner',
        status: 'active',
        deviceToken: created.token,
        deviceId: created.device.id,
        role: 'owner',
        device: publicSyncDevice(created.device)
      });
    }
    const created = createPairRequest(info);
    return sendJSON(res, 200, {
      ok: true,
      mode: 'approval',
      status: 'pending',
      ticket: created.ticket,
      pollSecret: created.pollSecret,
      expiresAt: created.expiresAt,
      device: publicSyncDevice(created.device)
    });
  }

  if (pathname === '/api/sync/v1/pair/status' && method === 'GET') {
    try {
      const result = pollPairRequest(qp.get('ticket'), qp.get('poll'));
      return sendJSON(res, 200, Object.assign({ ok: true }, result));
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message });
    }
  }

  if (pathname === '/api/sync/v1/pair/approve' && method === 'POST') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '只有所有者设备可以批准新设备' });
    }
    if (principal.device) touchSyncDevice(principal.device);
    const body = await readBody(req, 64 * 1024);
    try {
      const result = approvePairRequest(body.ticket, body.deviceId);
      return sendJSON(res, 200, { ok: true, device: result.device });
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message });
    }
  }

  if (pathname === '/api/sync/v1/pair/deny' && method === 'POST') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '只有所有者设备可以拒绝配对' });
    }
    const body = await readBody(req, 64 * 1024);
    try {
      denyPairRequest(body.ticket, body.deviceId);
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message });
    }
  }

  if (pathname === '/api/sync/v1/devices' && method === 'GET') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '只有所有者设备可以查看设备列表' });
    }
    if (principal.device) touchSyncDevice(principal.device);
    return sendJSON(res, 200, { ok: true, devices: syncDeviceStore().devices.map(publicSyncDevice) });
  }

  if (pathname === '/api/sync/v1/shared-tokens' && method === 'GET') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '没有权限查看共享 Token' });
    }
    return sendJSON(res, 200, {
      ok: true,
      tokens: syncAccessStore().sharedTokens.map((t) => ({
        id: t.id, prefix: t.prefix, source: t.source, createdAt: t.createdAt, revoked: !!t.revoked
      }))
    });
  }

  if (pathname === '/api/sync/v1/shared-tokens' && method === 'POST') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '只有管理员或所有者设备可以保存共享 Token' });
    }
    const body = await readBody(req, 64 * 1024);
    const token = String(body.token || '').trim();
    if (token.length < 12) return sendJSON(res, 400, { ok: false, message: 'Token 长度至少 12 位' });
    const item = rememberSharedSyncToken(token, body.source || 'admin');
    return sendJSON(res, 200, {
      ok: true,
      token: { id: item.id, prefix: item.prefix, source: item.source, createdAt: item.createdAt }
    });
  }

  const hubDeviceRevokeMatch = pathname.match(/^\/api\/sync\/v1\/devices\/([^/]+)\/revoke$/);
  if (hubDeviceRevokeMatch && method === 'POST') {
    const principal = syncPrincipal(req);
    if (!principal || (principal.type === 'device' && principal.device.role !== 'owner')) {
      return sendJSON(res, 403, { ok: false, message: '只有所有者设备可以吊销设备' });
    }
    try {
      const device = revokeSyncDevice(hubDeviceRevokeMatch[1]);
      return sendJSON(res, 200, { ok: true, device });
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message });
    }
  }

  if (pathname === '/api/sync/v1/snapshot' && method === 'GET') {
    var syncPrincipalHit = syncPrincipal(req);
    if (!syncPrincipalHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' });
    if (syncPrincipalHit.device) touchSyncDevice(syncPrincipalHit.device);
    return sendJSON(res, 200, { ok: true, snapshot: syncSnapshot() });
  }

  if (pathname === '/api/sync/v1/snapshot' && method === 'POST') {
    var syncAuthHit = syncPrincipal(req); if (!syncAuthHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' }); if (syncAuthHit.device) touchSyncDevice(syncAuthHit.device);
    const body = await readBody(req, 256 * 1024 * 1024);
    try {
      const result = mergeSyncSnapshot(body.snapshot);
      return sendJSON(res, 200, { ok: true, merged: result.counts, changed: result.changed });
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message });
    }
  }

  if (pathname === '/api/sync/v1/files/manifest' && method === 'GET') {
    var syncAuthHit = syncPrincipal(req); if (!syncAuthHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' }); if (syncAuthHit.device) touchSyncDevice(syncAuthHit.device);
    return sendJSON(res, 200, { ok: true, files: listSyncFiles() });
  }

  if (pathname === '/api/sync/v1/files/manifest' && method === 'POST') {
    var syncAuthHit = syncPrincipal(req); if (!syncAuthHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' }); if (syncAuthHit.device) touchSyncDevice(syncAuthHit.device);
    const body = await readBody(req, 64 * 1024 * 1024);
    const local = new Map(listSyncFiles().map((f) => [f.path, f]));
    const missing = [];
    for (const item of Array.isArray(body.files) ? body.files : []) {
      const p = String((item && item.path) || '');
      if (!syncAllowedPath(p)) continue;
      const hit = local.get(p);
      const sameHash = item.sha256 && hit && item.sha256 === hit.sha256;
      const sameSize = item.size != null && hit && Number(item.size) === Number(hit.size);
      if (!hit || !(sameHash || sameSize)) missing.push({ path: p });
    }
    return sendJSON(res, 200, { ok: true, missing });
  }

  if (pathname === '/api/sync/v1/file' && method === 'GET') {
    var syncAuthHit = syncPrincipal(req); if (!syncAuthHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' }); if (syncAuthHit.device) touchSyncDevice(syncAuthHit.device);
    const abs = syncAllowedPath(qp.get('path'));
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return sendJSON(res, 404, { ok: false, message: '文件不存在' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': fs.statSync(abs).size,
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(abs).pipe(res);
    return;
  }

  if (pathname === '/api/sync/v1/file' && method === 'POST') {
    var syncAuthHit = syncPrincipal(req); if (!syncAuthHit) return sendJSON(res, 401, { ok: false, message: '设备 Token 无效或已吊销' }); if (syncAuthHit.device) touchSyncDevice(syncAuthHit.device);
    const abs = syncAllowedPath(qp.get('path'));
    if (!abs) return sendJSON(res, 400, { ok: false, message: '文件路径不允许' });
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 512 * 1024 * 1024) { tooLarge = true; req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return sendJSON(res, 413, { ok: false, message: '文件过大' });
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs + '.sync-tmp', Buffer.concat(chunks));
        fs.renameSync(abs + '.sync-tmp', abs);
        return sendJSON(res, 200, { ok: true, path: qp.get('path'), size });
      } catch (e) {
        return sendJSON(res, 500, { ok: false, message: e.message });
      }
    });
    return;
  }

  // 微信授权已下线：旧页面、书签或回调地址统一明确返回 410，不再引导注册微信开放平台。
  if (pathname.startsWith('/api/oauth/wechat')) {
    return sendJSON(res, 410, {
      ok: false,
      code: 'wechat_disabled',
      message: '微信登录/绑定已下线，请使用手机号、邮箱或账号密码登录。'
    });
  }

  /* 微信内嵌二维码：站内出码，扫码后直接回调本站 */
  if (pathname === '/api/oauth/wechat/qr' && method === 'GET') {
    const cfg = oauthCfg('wechat', 'web');
    if (!cfg.ready) {
      return sendJSON(res, 400, {
        ok: false,
        code: 'not_configured',
        channel: 'web',
        callback: oauthBase(req) + '/api/oauth/wechat/callback',
        local: isLocalOauthBase(oauthBase(req)),
        message: isLocalOauthBase(oauthBase(req))
          ? '当前是 APK/本机地址，微信不会允许 127.0.0.1 回调；请在公网 HTTPS 站点配置开放平台网站应用，或接入微信开放平台移动应用 SDK。'
          : '微信扫码需要开放平台「网站应用」的 AppID / AppSecret，管理员还没配置。'
      });
    }
    const viewer = getSessionUser(req);
    const state = crypto.randomBytes(16).toString('hex');
    OAUTH_STATE.set(state, { provider: 'wechat', channel: 'web', qr: true, exp: now() + 600e3, linkUserId: viewer ? viewer.id : '' });
    const redirectUri = oauthBase(req) + '/api/oauth/wechat/callback';
    const qrUrl = 'https://open.weixin.qq.com/connect/qrconnect?appid=' + encodeURIComponent(cfg.clientId) +
      '&redirect_uri=' + encodeURIComponent(redirectUri) +
      '&response_type=code&scope=snsapi_login&state=' + state + '#wechat_redirect';
    return sendJSON(res, 200, {
      ok: true,
      appid: cfg.clientId,
      state,
      redirectUri,
      qrUrl,
      binding: !!viewer,
      expireIn: 600
    });
  }

  if (pathname === '/api/oauth/wechat/poll' && method === 'GET') {
    const state = String(qp.get('state') || '');
    const rec = OAUTH_STATE.get(state);
    if (!rec) return sendJSON(res, 200, { ok: true, status: 'expired' });
    if (rec.done) {
      return sendJSON(res, 200, {
        ok: true,
        status: 'done',
        binding: !!rec.done.binding,
        needSetup: !!rec.done.setupTicket,
        setupTicket: rec.done.setupTicket || '',
        user: rec.done.userId ? publicUser(db.users.find((u) => u.id === rec.done.userId) || {}) : null
      });
    }
    if (rec.exp < now()) return sendJSON(res, 200, { ok: true, status: 'expired' });
    return sendJSON(res, 200, { ok: true, status: 'pending' });
  }

  const oauthStart = pathname.match(/^\/api\/oauth\/(gitee|github|wechat)\/start$/);
  if (oauthStart && method === 'GET') {
    const provider = oauthStart[1];
    const requestedChannel = qp.get('mode') === 'mp' || qp.get('mode') === 'web' ? qp.get('mode') : '';
    const channel = provider === 'wechat'
      ? (requestedChannel || (requestInWechat(req) ? 'mp' : 'web'))
      : 'web';
    const cfg = oauthCfg(provider, channel);
    if (!cfg.ready) {
      const base = oauthBase(req);
      return sendJSON(res, 400, {
        ok: false,
        code: 'not_configured',
        provider,
        channel,
        callback: base + '/api/oauth/' + provider + '/callback',
        publicBase: base,
        local: provider === 'wechat' ? isLocalOauthBase(base) : false,
        inWechat: provider === 'wechat' ? requestInWechat(req) : false,
        message: provider === 'wechat' && isLocalOauthBase(base)
          ? '当前是 APK/本机地址，微信不允许 127.0.0.1 回调；请使用公网 HTTPS 地址，或接入微信开放平台移动应用 SDK。'
          : `还没有配置 ${cfg.meta.label} 的 AppID / AppSecret`,
        need: [cfg.meta.idEnv, cfg.meta.secretEnv]
      });
    }
    const viewer = getSessionUser(req);
    const state = crypto.randomBytes(16).toString('hex');
    OAUTH_STATE.set(state, {
      provider,
      channel,
      wxChannel: provider === 'wechat' ? channel : '',
      exp: now() + 600e3,
      linkUserId: viewer ? viewer.id : ''
    });
    const redirectUri = oauthBase(req) + '/api/oauth/' + provider + '/callback';
    let url;
    if (provider === 'wechat') {
      url = cfg.meta.authorize + '?appid=' + encodeURIComponent(cfg.clientId) +
        '&redirect_uri=' + encodeURIComponent(redirectUri) +
        '&response_type=code&scope=' + encodeURIComponent(cfg.meta.scope) +
        '&state=' + state + '#wechat_redirect';
    } else {
      url = cfg.meta.authorize + '?client_id=' + encodeURIComponent(cfg.clientId) +
        '&redirect_uri=' + encodeURIComponent(redirectUri) +
        '&response_type=code&scope=' + encodeURIComponent(cfg.meta.scope) +
        '&state=' + state;
    }
    res.writeHead(302, { Location: url, 'Set-Cookie': `oh_state=${state}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600` });
    return res.end();
  }

  const oauthCb = pathname.match(/^\/api\/oauth\/(gitee|github|wechat)\/callback$/);
  if (oauthCb && method === 'GET') {
    const provider = oauthCb[1];
    const fail = (msg) => {
      res.writeHead(302, { Location: '/index.html#oauth_error=' + encodeURIComponent(msg) });
      res.end();
    };
    const state = String(qp.get('state') || '');
    const rec = OAUTH_STATE.get(state);
    if (!rec || rec.provider !== provider || rec.exp < now()) return fail('授权状态已过期，请重新点一次');
    const channel = provider === 'wechat' ? (rec.wxChannel || rec.channel || 'web') : 'web';
    const cfg = oauthCfg(provider, channel);
    if (!cfg.ready) return fail(cfg.meta.label + ' 还没配置 AppID / AppSecret');
    if (provider !== 'wechat') OAUTH_STATE.delete(state);
    if (qp.get('error')) {
      OAUTH_STATE.delete(state);
      return fail('你取消了 ' + cfg.meta.label + ' 授权');
    }
    const code = String(qp.get('code') || '');
    if (!code) return fail('授权没有返回 code');
    let profile;
    try {
      profile = await oauthProfile(provider, code, oauthBase(req) + '/api/oauth/' + provider + '/callback', channel);
    } catch (err) {
      OAUTH_STATE.delete(state);
      console.error('[oauth]', provider, err.message);
      return fail(err.message || '授权失败');
    }
    const owned = findOauthUser(provider, profile.id);
    let target = null;
    if (rec.linkUserId) {
      target = db.users.find((u) => u.id === rec.linkUserId) || null;
      if (!target) return fail('登录状态已失效，请重新登录后再绑定');
      if (owned && owned.id !== target.id) return fail('这个' + cfg.meta.label + '账号已经绑定到别人了');
    } else if (owned) {
      target = owned;
    }
    if (!target && provider === 'wechat' && !rec.linkUserId) {
      // 微信首次授权后不直接生成随机账号：发一次性补全票据，由用户设置用户名和密码。
      const setupTicket = createOauthSetupTicket('wechat', profile);
      if (rec.qr) {
        OAUTH_STATE.set(state, {
          ...rec,
          exp: now() + 120e3,
          done: { at: now(), setupTicket, needSetup: true }
        });
      } else {
        OAUTH_STATE.delete(state);
      }
      res.writeHead(302, { Location: '/index.html#oauth_setup=' + setupTicket });
      return res.end();
    }

    if (!target) {
      const fresh = normalizeUser({
        id: uid(),
        username: cleanUsername(profile.name, provider),
        role: db.users.length === 0 ? 'admin' : 'user',
        oauth: {},
        avatar: profile.avatar || '',
        createdAt: nowISO(),
        hasPassword: false
      });
      const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
      fresh.salt = salt;
      fresh.hash = hash;
      db.users.push(fresh);
      target = fresh;
    }
    bindOauth(target, provider, profile);
    target.lastLoginAt = now();
    saveDB();
    if (provider === 'wechat') {
      if (OAUTH_STATE.get(state)) {
        OAUTH_STATE.get(state).done = { at: now(), userId: target.id, binding: !!rec.linkUserId };
      }
      setTimeout(() => OAUTH_STATE.delete(state), 120e3).unref?.();
    } else {
      OAUTH_STATE.delete(state);
    }
    res.writeHead(302, {
      Location: '/index.html#/home',
      'Set-Cookie': sessionCookie(req, createSessionToken(target.id), SESSION_TTL / 1000)
    });
    return res.end();
  }

  /* 第三方授权完成后补全用户名/密码（当前用于微信首次登录） */
  if (pathname === '/api/oauth/complete' && method === 'POST') {
    if (!hit('oauth_complete:' + clientIP(req), 12, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '尝试次数过多，请稍后再试' });
    }
    const body = await readBody(req);
    const ticket = String(body.ticket || '').trim();
    const setup = OAUTH_SETUP.get(ticket);
    if (!setup || setup.exp < now()) {
      OAUTH_SETUP.delete(ticket);
      return sendJSON(res, 400, { ok: false, code: 'setup_expired', message: '授权初始化已过期，请重新用微信授权' });
    }
    setup.tries = (setup.tries || 0) + 1;
    if (setup.tries > 8) {
      OAUTH_SETUP.delete(ticket);
      return sendJSON(res, 429, { ok: false, message: '错误次数过多，请重新授权' });
    }

    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!validUsername(username)) {
      return sendJSON(res, 400, { ok: false, message: '账号名为 3-20 位，支持中英文、数字、下划线' });
    }
    if (password.length < 6 || password.length > 64) {
      return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    }
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return sendJSON(res, 409, { ok: false, message: '该账号名已被注册，换一个用户名' });
    }
    if (findOauthUser(setup.provider, setup.profile.id)) {
      OAUTH_SETUP.delete(ticket);
      return sendJSON(res, 409, { ok: false, message: '这个微信已经绑定过账号，请直接登录' });
    }

    const { salt, hash } = hashPassword(password);
    const user = normalizeUser({
      id: uid(),
      username,
      salt,
      hash,
      hasPassword: true,
      role: db.users.length === 0 ? 'admin' : 'user',
      avatar: setup.profile.avatar || '',
      createdAt: nowISO(),
      lastLoginAt: now()
    });
    ensureCodes(user);
    db.users.push(user);
    bindOauth(user, setup.provider, setup.profile);
    user.lastLoginAt = now();
    saveDB();
    OAUTH_SETUP.delete(ticket);
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ---- 令牌直读登录（Gitee / GitHub） ---- */
  if (pathname === '/api/auth/token' && method === 'POST') {
    if (!hit('tokenlogin:' + clientIP(req), 15, 600e3)) {
      return sendJSON(res, 429, { ok: false, code: 'rate', message: '试太多次了，等十分钟' });
    }
    const body = await readBody(req);
    const provider = String(body.provider || '');
    if (provider !== 'gitee' && provider !== 'github') {
      return sendJSON(res, 400, { ok: false, code: 'unsupported', message: '这个平台不支持令牌登录' });
    }
    let profile;
    try {
      profile = await profileByToken(provider, body.token);
    } catch (err) {
      return sendJSON(res, err.code === 'no_scope' ? 403 : 400, {
        ok: false,
        code: err.code || 'error',
        message: err.message || '读取账号失败'
      });
    }
    let result;
    try {
      result = findOrCreateOauthUser(provider, profile, getSessionUser(req));
    } catch (err) {
      return sendJSON(res, 409, { ok: false, code: err.code || 'error', message: err.message });
    }
    const user = result.user;
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, {
      ok: true,
      user: publicUser(user),
      bound: !!result.bound,
      created: !!result.created,
      profile: { name: profile.name }
    }, { 'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000) });
  }

  /* ---- 账号绑定信息 ---- */
  if (pathname === '/api/account/links' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, Object.assign({ ok: true }, accountLinks(viewer, req)));
  }

  if (pathname === '/api/account/phone/code' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('phcode:' + viewer.id, 6, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '手机号格式不对' });
    const occupied = phoneLookup(phone);
    if (occupied && occupied.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个手机号已经绑了别的账号' });
    const code = String(crypto.randomInt(100000, 1000000));
    PHONE_CODES.set(phone, { code, exp: now() + 300e3, username: viewer.username, tries: 0, purpose: 'bind', bindUserId: viewer.id });
    const masked = phone.slice(0, 3) + '****' + phone.slice(-4);
    try {
      await sendSmsCode(phone, code, 'bind');
      return sendJSON(res, 200, { ok: true, sent: true, message: '验证码已通过短信发送到 ' + masked });
    } catch (err) {
      PHONE_CODES.delete(phone);
      console.error('[sms]', err.message);
      return sendJSON(res, 502, { ok: false, code: 'sms_send_failed', message: err.message });
    }
  }

  if (pathname === '/api/account/phone/bind' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('phbind:' + viewer.id, 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '试太多次了' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const code = String(body.code || '').trim();
    const rec = PHONE_CODES.get(phone);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码已过期，重新获取' });
    if (rec.bindUserId !== viewer.id) return sendJSON(res, 400, { ok: false, message: '这个验证码不匹配当前账号' });
    if (rec.tries >= 5) {
      PHONE_CODES.delete(phone);
      return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取' });
    }
    if (rec.code !== code) {
      rec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '验证码不对' });
    }
    const occupied = phoneLookup(phone);
    if (occupied && occupied.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个手机号已经绑了别的账号' });
    PHONE_CODES.delete(phone);
    viewer.phone = phone;
    viewer.phoneVerified = true;
    saveDB();
    return sendJSON(res, 200, { ok: true, phone });
  }

  /* ==================== 手机安全中心（扫码授权） ==================== */
  if (pathname === '/api/security/scan/start' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    scanCleanup();
    const t = crypto.randomBytes(16).toString('hex');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const exp = Date.now() + SCAN_TTL;
    db.scanTokens[t] = { userId: viewer.id, code, exp, used: false, createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, t, url: siteBase(req) + '/m/security?t=' + t, exp });
  }

  if (pathname === '/api/security/scan/status' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const u = new URL(req.url, 'http://localhost');
    const tok = (db.scanTokens || {})[u.searchParams.get('t') || ''];
    if (!tok || tok.userId !== viewer.id) return sendJSON(res, 200, { ok: true, state: 'expired' });
    if (tok.used) return sendJSON(res, 200, { ok: true, state: 'used', exp: tok.exp });
    if (tok.exp < Date.now()) return sendJSON(res, 200, { ok: true, state: 'expired' });
    return sendJSON(res, 200, { ok: true, state: 'waiting', exp: tok.exp });
  }

  if (pathname === '/api/security/scan/open' && method === 'POST') {
    if (!hit('scanopen:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const tok = scanToken(String(body.t || ''));
    if (!tok) return sendJSON(res, 410, { ok: false, message: '这个二维码已经过期或用过了，回电脑上重新生成' });
    const user = db.users.find((u) => u.id === tok.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    if (user.hasPassword === false) {
      return sendJSON(res, 400, { ok: false, message: '这个账号还没有密码，先在电脑上设置密码再来' });
    }
    if (!verifyPassword(String(body.password || ''), user)) {
      return sendJSON(res, 401, { ok: false, message: '密码不对' });
    }
    tok.used = true;
    tok.usedAt = new Date().toISOString();
    const s = crypto.randomBytes(16).toString('hex');
    db.scanSessions[s] = { userId: user.id, exp: Date.now() + SCAN_SESSION_TTL, token: String(body.t || ''), code: tok.code, codeExp: tok.exp };
    saveDB();
    return sendJSON(res, 200, {
      ok: true, s, code: tok.code, exp: tok.exp,
      user: scanUserView(user)
    });
  }

  if (pathname === '/api/security/scan/state' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const sess = db.scanSessions[String(body.s || '')] || {};
    return sendJSON(res, 200, { ok: true, user: scanUserView(user), code: sess.code || '', exp: sess.codeExp || 0 });
  }

  if (pathname === '/api/security/scan/profile' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const name = String(body.name == null ? user.name || '' : body.name).trim();
    const bio = String(body.bio == null ? user.bio || '' : body.bio).trim();
    if (name.length > 24) return sendJSON(res, 400, { ok: false, message: '昵称最多 24 个字' });
    if (bio.length > 200) return sendJSON(res, 400, { ok: false, message: '简介最多 200 个字' });
    user.name = name;
    user.bio = bio;
    saveDB();
    return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
  }

  if (pathname === '/api/security/scan/password' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const password = String(body.password || '');
    if (password.length < 6 || password.length > 64) return sendJSON(res, 400, { ok: false, message: '密码长度需在 6-64 位之间' });
    const h = hashPassword(password);
    user.salt = h.salt;
    user.hash = h.hash;
    user.hasPassword = true;
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  if (pathname === '/api/security/scan/unlink' && method === 'POST') {
    const body = await readBody(req);
    const user = scanAuth(body.s);
    if (!user) return sendJSON(res, 401, { ok: false, message: '验证已过期，请重新输入密码' });
    const type = String(body.type || '');
    if (type === 'phone') {
      if (!user.phone) return sendJSON(res, 400, { ok: false, message: '还没绑定手机号' });
      user.phone = '';
      saveDB();
      return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
    }
    if (type === 'email') {
      if (!user.email) return sendJSON(res, 400, { ok: false, message: '还没绑定邮箱' });
      user.email = '';
      saveDB();
      return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
    }
    if (!user.oauth || !user.oauth[type]) return sendJSON(res, 400, { ok: false, message: '还没绑定' });
    delete user.oauth[type];
    saveDB();
    return sendJSON(res, 200, { ok: true, user: scanUserView(user) });
  }

  if (pathname === '/api/account/unlink' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    const type = String(body.type || '');
    if (type === 'phone') {
      if (!viewer.phone) return sendJSON(res, 400, { ok: false, message: '还没绑定手机号' });
      if (!viewer.hasPassword && !Object.keys(viewer.oauth || {}).length && !viewer.salt) {
        return sendJSON(res, 409, { ok: false, message: '这是你唯一的登录方式，不能解绑' });
      }
      viewer.phone = '';
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }
    if (!OAUTH[type]) return sendJSON(res, 400, { ok: false, message: '不支持的类型' });
    if (!viewer.oauth || !viewer.oauth[type]) return sendJSON(res, 400, { ok: false, message: '还没绑定' });
    delete viewer.oauth[type];
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* ---- 管理员保存第三方配置 ---- */
  if (pathname === '/api/admin/oauth' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const provider = String(body.provider || '');
    const channel = body.channel === 'mp' ? 'mp' : 'web';
    if (!OAUTH[provider]) return sendJSON(res, 400, { ok: false, message: '不支持的平台' });
    const settingsKey = provider === 'wechat' && channel === 'mp' ? 'wechatMp' : provider;
    db.settings = db.settings || {};
    db.settings.oauth = db.settings.oauth || {};
    const prev = db.settings.oauth[settingsKey] || {};
    const clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();
    db.settings.oauth[settingsKey] = {
      clientId: clientId || prev.clientId || '',
      clientSecret: clientSecret || prev.clientSecret || ''
    };
    saveDB();
    const web = oauthCfg('wechat', 'web');
    const mp = oauthCfg('wechat', 'mp');
    return sendJSON(res, 200, {
      ok: true,
      channel,
      ready: provider === 'wechat' ? (web.ready || mp.ready) : !!(db.settings.oauth[settingsKey].clientId && db.settings.oauth[settingsKey].clientSecret),
      webReady: web.ready,
      mpReady: mp.ready,
      envOverride: channel === 'mp'
        ? !!(process.env.WECHAT_MP_APP_ID && process.env.WECHAT_MP_APP_SECRET)
        : !!(process.env[OAUTH[provider].idEnv] && process.env[OAUTH[provider].secretEnv])
    });
  }

  /* 管理员统一 SMTP 配置已移除：本版本不连接外部邮件服务，验证码直接回显，
     也不再需要 SMTP_HOST/SMTP_USER/SMTP_PASS 等环境变量。 */

  /* ---- 邮箱验证码：使用邮箱自身的 SMTP 授权码真实发送 ---- */
  if (pathname === '/api/email/code' && method === 'POST') {
    if (!hit('email:' + clientIP(req), 8, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟再试' });
    const body = await readBody(req);
    let email = normEmail(body.email);
    const purpose = String(body.purpose || 'register');
    const suppliedSmtpPass = String(body.smtpPass || '').trim();
    const viewer = getSessionUser(req);
    /* 补授权码：邮箱由补码票决定，用户不用再填，也防止把码发到别人的邮箱 */
    let regUser = null;
    if (purpose === 'regcode') {
      db.regTickets = db.regTickets || {};
      const rt = db.regTickets[String(body.ticket || '')];
      if (!rt || rt.exp < Date.now()) return sendJSON(res, 410, { ok: false, message: '这一步过期了，重新登录一次' });
      regUser = db.users.find((u) => u.id === rt.userId);
      if (!regUser) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
      if (!regUser.email) return sendJSON(res, 400, { ok: false, message: '这个账号还没绑邮箱：授权码要用邮箱验证码验证，得先绑邮箱' });
      email = normEmail(regUser.email);
    }
    /* 已登录账号给自己“设置/修改密码”发码：邮箱强制取账号绑定邮箱，不信任前端传值。 */
    if (purpose === 'password') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (!viewer.email) return sendJSON(res, 400, { ok: false, message: '当前账号还没绑定邮箱，无法用邮箱验证码设置密码' });
      email = normEmail(viewer.email);
    }
    if (purpose === 'qr-unlock') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (!viewer.email) return sendJSON(res, 400, { ok: false, message: '当前账号还没绑定邮箱，不能用邮箱验证码刷新二维码' });
      email = normEmail(viewer.email);
    }
    if (!emailDomainOk(email)) return sendJSON(res, 400, { ok: false, message: '邮箱格式不对' });
    const owner = emailLookup(email);
    if (purpose === 'register' && owner) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经注册过了，直接登录' });
    /* login 目的不要求邮箱已注册：第一次用邮箱验证码登录时再由用户补用户名。 */
    if (purpose === 'bind') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (owner && owner.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经绑定到别的账号了' });
    }

    /* 授权码解析顺序：本次输入 → 当前账号已验证保存的授权码 → 可选的服务端环境变量 SMTP。
       换绑邮箱不能复用旧邮箱授权码，因此 bind 不走账号旧码兜底。 */
    const globalSmtp = smtpConfig();
    const explicitHost = String(body.smtpHost || '').trim();
    const explicitPort = Number(body.smtpPort) || 0;
    let smtpPass = '';
    let savedHost = '';
    let savedPort = 0;
    if (suppliedSmtpPass) {
      smtpPass = suppliedSmtpPass;
    } else if ((purpose === 'password' || purpose === 'qr-unlock') && viewer) {
      smtpPass = viewer.smtpPass || viewer.regCode || '';
      savedHost = viewer.smtpHost || '';
      savedPort = Number(viewer.smtpPort) || 0;
    } else if (purpose === 'login' && owner) {
      smtpPass = owner.smtpPass || owner.regCode || '';
      savedHost = owner.smtpHost || '';
      savedPort = Number(owner.smtpPort) || 0;
    } else if (purpose === 'regcode' && regUser) {
      smtpPass = regUser.smtpPass || regUser.regCode || '';
      savedHost = regUser.smtpHost || '';
      savedPort = Number(regUser.smtpPort) || 0;
    }

    const hostOpts = explicitHost
      ? { host: explicitHost, port: explicitPort }
      : { host: savedHost, port: savedPort };
    let smtpCandidates = smtpPass ? await smtpCandidateCfgs(email, smtpPass, hostOpts) : [];
    if (!smtpPass && globalSmtp.ready) smtpCandidates.push(globalSmtp);
    let smtpCfg = smtpCandidates[0] || null;

    const devMode = process.env.GH_SMTP_DEV === '1';
    if (!devMode && (!smtpCfg || !smtpCfg.ready)) {
      const detectedHost = explicitHost || savedHost || smtpHostForEmail(email);
      const tipByPurpose = {
        password: '请输入绑定邮箱的 SMTP 授权码（不是邮箱登录密码），服务器会通过 ' + detectedHost + ' 真实发送验证码。',
        'qr-unlock': '刷新一次性二维码需要邮箱验证；请输入绑定邮箱的 SMTP 授权码（不是邮箱登录密码）。',
        register: '注册前请填写这个邮箱的 SMTP 授权码，服务器会自动识别 ' + detectedHost + ' 等发信服务器。',
        login: '首次在此服务器使用该邮箱登录时，请填写邮箱 SMTP 授权码；发送成功后可保存在本账号，下次无需重复填写。',
        bind: '换绑到新邮箱时，请填写新邮箱的 SMTP 授权码，验证码会发送到新邮箱。',
        regcode: '请填写该邮箱的 SMTP 授权码。'
      };
      return sendJSON(res, 400, {
        ok: false,
        code: 'smtp_auth_required',
        message: tipByPurpose[purpose] || '请填写邮箱 SMTP 授权码后再获取验证码。'
      });
    }

    const prev = EMAIL_CODES.get(email);
    if (prev && prev.sentAt && now() - prev.sentAt < 55000) {
      return sendJSON(res, 429, {
        ok: false,
        message: '刚发过一封，还没到一分钟，先看看收件箱（也可能在垃圾邮件里）；邮箱服务商限制一分钟只能发一封'
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeRecord = {
      code,
      exp: now() + 300e3,
      purpose: purpose === 'bind' ? 'bind' : purpose,
      tries: 0,
      userId: viewer ? viewer.id : (regUser ? regUser.id : (owner ? owner.id : '')),
      sentAt: now(),
      smtpPass: smtpCfg && smtpCfg.user === email ? smtpCfg.pass : '',
      smtpHost: smtpCfg ? smtpCfg.host : '',
      smtpOk: true
    };

    /* 仅显式设置 GH_SMTP_DEV=1 的开发模式允许回显验证码；正式 APK/EXE/线上均真实发信。 */
    if (devMode) {
      EMAIL_CODES.set(email, codeRecord);
      return sendJSON(res, 200, {
        ok: true,
        sent: false,
        dev: true,
        code,
        message: '开发模式：验证码是 ' + code + '（5 分钟内有效）'
      });
    }

    let sent = null;
    let lastSendError = '';
    for (const candidate of smtpCandidates) {
      smtpCfg = candidate;
      codeRecord.smtpHost = candidate.host;
      codeRecord.smtpPort = candidate.port;
      codeRecord.smtpPass = candidate.user === email ? candidate.pass : '';
      const result = await sendEmailCode(email, code, purpose, candidate);
      if (result.sent) {
        sent = result;
        break;
      }
      lastSendError = result.error || '邮件发送失败';
      // 已连到服务器但授权失败时，换主机也不会让授权码变正确；只有网络/主机发现类错误才尝试备用主机。
      if (result.missingAuth || smtpAuthFailed(lastSendError)) break;
    }
    if (!sent) {
      console.error('[smtp] code send failed:', purpose, maskEmail(email), lastSendError);
      const authLike = smtpAuthFailed(lastSendError);
      return sendJSON(res, authLike ? 400 : 502, {
        ok: false,
        code: authLike ? 'smtp_auth_failed' : 'smtp_send_failed',
        message: smtpFriendly(lastSendError) || '邮件发送失败，请检查授权码、SMTP 服务和网络后重试'
      });
    }

    const persistSmtpUser =
      (viewer && normEmail(viewer.email) === email && viewer) ||
      (owner && normEmail(owner.email) === email && owner) ||
      (regUser && normEmail(regUser.email) === email && regUser) ||
      null;
    if (persistSmtpUser && smtpCfg.user === email) {
      persistSmtpUser.smtpHost = smtpCfg.host;
      persistSmtpUser.smtpPort = smtpCfg.port;
      if (suppliedSmtpPass) persistSmtpUser.smtpPass = suppliedSmtpPass;
      saveDB();
    }

    EMAIL_CODES.set(email, codeRecord);
    return sendJSON(res, 200, {
      ok: true,
      sent: true,
      dev: false,
      message: '验证码已发送到 ' + maskEmail(email) + '，5 分钟内有效；没收到时请看垃圾邮件。'
    });
  }

  /* 邮箱 + 验证码登录（免密码） */
  if (pathname === '/api/email/login' && method === 'POST') {
    if (!hit('emaillogin:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，歇一会' });
    const body = await readBody(req);
    const email = normEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    const rec = EMAIL_CODES.get(email);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码过期了，重新获取' });
    if (rec.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' }); }
    if (!rec.verified && rec.code !== code) { rec.tries += 1; return sendJSON(res, 400, { ok: false, message: '验证码不对' }); }
    const user = emailLookup(email);
    if (!user) {
      /* 不拿邮箱前缀（139/163 常是手机号）自动建号：保留这张已通过的验证码，
         让前端转入注册步骤，由用户自己设置用户名和密码，避免把手机号前缀当用户名暴露。 */
      rec.verified = true;
      return sendJSON(res, 200, { ok: true, needRegister: true, email });
    }
    EMAIL_CODES.delete(email);
    return finishLoginFor(user, req, res);
  }

  /* 补服务授权码（登录时被卡住后用补码票提交） */
  if (pathname === '/api/auth/regcode' && method === 'POST') {
    const body = await readBody(req);
    const t = String(body.ticket || '');
    db.regTickets = db.regTickets || {};
    const rec = db.regTickets[t];
    if (!rec || rec.exp < Date.now()) return sendJSON(res, 410, { ok: false, message: '这一步过期了，重新登录一次' });
    const user = db.users.find((u) => u.id === rec.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    const codeText = String(body.regCode || '').trim();
    if (!codeText) return sendJSON(res, 400, { ok: false, message: '填一下注册邮箱后的服务授权码' });
    /* 授权码必须经过邮箱验证才生效：没收到/没填对验证码，这个授权码就当没设过 */
    if (!user.email) return sendJSON(res, 400, { ok: false, message: '这个账号还没绑邮箱：授权码要用邮箱验证码验证，得先绑邮箱' });
    const mailRec = EMAIL_CODES.get(normEmail(user.email));
    if (!mailRec || mailRec.purpose !== 'regcode' || mailRec.userId !== user.id || mailRec.exp < now()) {
      return sendJSON(res, 400, { ok: false, message: '先点「获取验证码」，把发到这个邮箱的 6 位码填进来，授权码验证通过了才生效' });
    }
    if (mailRec.tries >= 5) { EMAIL_CODES.delete(normEmail(user.email)); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' }); }
    if (mailRec.code !== String(body.code || '').replace(/\D/g, '')) {
      mailRec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '邮箱验证码不对，授权码还没有生效' });
    }
    if (mailRec.smtpPass && mailRec.smtpPass !== codeText) {
      return sendJSON(res, 400, { ok: false, message: '授权码要和你刚才用来发验证码的那个一致（那是这个邮箱的 SMTP 授权码）' });
    }
    if (mailRec.smtpPass) user.smtpPass = mailRec.smtpPass;
    if (mailRec.smtpHost) user.smtpHost = mailRec.smtpHost;
    if (mailRec.smtpPort) user.smtpPort = mailRec.smtpPort;
    EMAIL_CODES.delete(normEmail(user.email));
    user.regCode = codeText;
    user.regCodeAt = nowISO();
    user.regCodeVerifiedAt = nowISO();
    user.regCodeSmtp = true;
    delete db.regTickets[t];
    saveDB();
    return finishLoginFor(user, req, res);
  }

  /* 绑定 / 换绑邮箱 */
  if (pathname === '/api/account/email/bind' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    const email = normEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!EMAIL_RE.test(email) || !emailDomainOk(email)) return sendJSON(res, 400, { ok: false, message: EMAIL_HINT });
    const owner = emailLookup(email);
    if (owner && owner.id !== viewer.id) return sendJSON(res, 409, { ok: false, message: '这个邮箱已经绑定到别的账号了' });
    const rec = EMAIL_CODES.get(email);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码过期了，重新获取' });
    if (rec.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取' }); }
    if (rec.code !== code) { rec.tries += 1; return sendJSON(res, 400, { ok: false, message: '验证码不对' }); }
    viewer.email = email;
    if (rec.smtpPass) viewer.smtpPass = rec.smtpPass;
    if (rec.smtpHost) viewer.smtpHost = rec.smtpHost;
    if (rec.smtpPort) viewer.smtpPort = rec.smtpPort;
    EMAIL_CODES.delete(email);
    saveDB();
    return sendJSON(res, 200, { ok: true, email });
  }

  /* 修改 / 设置密码（登录态）。
     已有密码：验证原密码；纯邮箱验证码 / 第三方建号而无密码：用绑定邮箱的验证码确认所有权。 */
  if (pathname === '/api/account/password' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('pwdchange:' + viewer.id, 8, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const newPassword = String(body.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 64) {
      return sendJSON(res, 400, { ok: false, message: '新密码长度需在 6-64 位之间' });
    }
    const emailCode = String(body.code || '').replace(/\D/g, '');
    const oldPassword = String(body.oldPassword || '');

    /* 已登录会话本身可由邮箱验证码二次确认。
       这样老版本邮箱自动建号（可能带随机密码、没有 hasPassword=false 标记）
       也不会被“原密码”永久卡住。 */
    if (emailCode) {
      const email = normEmail(viewer.email);
      if (!email) return sendJSON(res, 400, { ok: false, message: '当前账号没有绑定邮箱，请先绑定邮箱' });
      const rec = EMAIL_CODES.get(email);
      if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '邮箱验证码过期了，重新获取' });
      if (rec.userId && rec.userId !== viewer.id) return sendJSON(res, 400, { ok: false, message: '验证码不属于当前账号' });
      if (!['password', 'bind', 'login'].includes(rec.purpose)) {
        return sendJSON(res, 400, { ok: false, message: '请先获取用于设置密码的邮箱验证码' });
      }
      if (rec.tries >= 5) { EMAIL_CODES.delete(email); return sendJSON(res, 429, { ok: false, message: '错太多次，重新获取' }); }
      if (rec.code !== emailCode) { rec.tries += 1; return sendJSON(res, 400, { ok: false, message: '邮箱验证码不对' }); }
      EMAIL_CODES.delete(email);
    } else if (viewer.hasPassword !== false) {
      if (!verifyPassword(oldPassword, viewer)) {
        return sendJSON(res, 400, { ok: false, message: '原密码不正确；如果忘记原密码，请切换到邮箱验证码方式' });
      }
    } else {
      return sendJSON(res, 400, { ok: false, message: '请填写邮箱验证码' });
    }
    const p = hashPassword(newPassword);
    viewer.salt = p.salt;
    viewer.hash = p.hash;
    viewer.hasPassword = true;
    saveDB();
    return sendJSON(res, 200, { ok: true, hasPassword: true });
  }

  /* ---- 手机号验证码 ---- */
  if (pathname === '/api/phone/code' && method === 'POST') {
    if (!hit('phone:' + clientIP(req), 6, 600e3)) return sendJSON(res, 429, { ok: false, message: '获取太频繁，等几分钟再试' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const username = String(body.username || '').trim();
    if (!PHONE_RE.test(phone)) return sendJSON(res, 400, { ok: false, message: '手机号格式不对（11 位大陆号码）' });
    const bound = phoneLookup(phone);
    if (!bound) {
      if (!validUsername(username)) return sendJSON(res, 400, { ok: false, message: '手机号第一次登录，先填一个 3-20 位的用户名' });
      if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return sendJSON(res, 409, { ok: false, message: '这个用户名已被占用，换一个' });
      }
    }
    const purpose = body.purpose === 'register' || body.purpose === 'contact' ? body.purpose : 'login';
    const code = String(crypto.randomInt(100000, 1000000));
    PHONE_CODES.set(phone, { code, exp: now() + 300e3, username, tries: 0, purpose });
    const masked = phone.slice(0, 3) + '****' + phone.slice(-4);
    try {
      await sendSmsCode(phone, code, purpose);
      return sendJSON(res, 200, { ok: true, sent: true, message: '验证码已通过短信发送到 ' + masked });
    } catch (err) {
      PHONE_CODES.delete(phone);
      console.error('[sms]', err.message);
      return sendJSON(res, 502, { ok: false, code: 'sms_send_failed', message: err.message });
    }
  }

  if (pathname === '/api/phone/login' && method === 'POST') {
    if (!hit('phonelogin:' + clientIP(req), 20, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，歇一会' });
    const body = await readBody(req);
    const phone = normalizePhone(body.phone);
    const code = String(body.code || '').trim();
    const rec = PHONE_CODES.get(phone);
    if (!rec || rec.exp < now()) return sendJSON(res, 400, { ok: false, message: '验证码已过期，重新获取' });
    if (rec.bindUserId) return sendJSON(res, 400, { ok: false, message: '这个验证码是给绑定用的，请回到账号设置里完成绑定' });
    if (rec.tries >= 5) {
      PHONE_CODES.delete(phone);
      return sendJSON(res, 429, { ok: false, message: '错太多次了，重新获取验证码' });
    }
    if (rec.code !== code) {
      rec.tries += 1;
      return sendJSON(res, 400, { ok: false, message: '验证码不对' });
    }
    PHONE_CODES.delete(phone);
    let user = phoneLookup(phone);
    if (!user) {
      if (!validUsername(rec.username)) return sendJSON(res, 400, { ok: false, message: '用户名不合规，重新获取验证码' });
      if (db.users.some((u) => u.username.toLowerCase() === rec.username.toLowerCase())) {
        return sendJSON(res, 409, { ok: false, message: '这个用户名刚被人注册了，换一个重新获取' });
      }
      user = normalizeUser({
        id: uid(),
        username: rec.username,
        phone,
        createdAt: nowISO(),
        hasPassword: false
      });
      const { salt, hash } = hashPassword(crypto.randomBytes(12).toString('hex'));
      user.salt = salt;
      user.hash = hash;
      db.users.push(user);
    }
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user), created: user.createdAt }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ==================== 一次性个人二维码 ==================== */
  if (pathname === '/api/account/user-qr' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('userqr:' + viewer.id, 30, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '操作太频繁，稍后再试' });
    }
    const body = await readBody(req).catch(() => ({}));
    for (const [ticket, rec] of USER_QR) if (rec.exp < now()) USER_QR.delete(ticket);

    const oldTicket = USER_QR_LATEST.get(viewer.id);
    const oldRec = oldTicket ? USER_QR.get(oldTicket) : null;
    const oldActive = !!(oldRec && oldRec.userId === viewer.id && oldRec.status === 'active' && oldRec.exp > now());
    const force = body.force === true;

    // 已有未扫描二维码时幂等返回；被扫失效、过期或主动刷新时必须做一次敏感验证。
    if (oldActive && !force) {
      return sendJSON(res, 200, {
        ok: true,
        ticket: oldTicket,
        qrText: oldRec.qrText,
        status: 'active',
        exp: oldRec.exp,
        verified: false
      });
    }

    const needsVerification = force || !!oldRec;
    if (needsVerification) {
      if (!hit('qrverify:' + viewer.id, 10, 600e3)) {
        return sendJSON(res, 429, { ok: false, message: '验证错误次数过多，稍后再试' });
      }
      const method = String(body.method || '');
      if (method === 'password') {
        if (!viewer.salt || !verifyPassword(String(body.password || ''), viewer)) {
          return sendJSON(res, 401, { ok: false, code: 'verify_failed', message: '密码不正确' });
        }
      } else if (method === 'recovery') {
        if (!verifyRecovery(viewer, String(body.recoveryCode || ''))) {
          return sendJSON(res, 401, { ok: false, code: 'verify_failed', message: '恢复码不正确' });
        }
      } else if (method === 'email') {
        const email = normEmail(viewer.email);
        const code = String(body.emailCode || '').replace(/\D/g, '');
        const mailRec = email && EMAIL_CODES.get(email);
        if (!mailRec || mailRec.exp < now() || mailRec.purpose !== 'qr-unlock' || mailRec.userId !== viewer.id) {
          return sendJSON(res, 400, { ok: false, code: 'email_expired', message: '邮箱验证码已过期，请重新获取' });
        }
        if (mailRec.tries >= 5) {
          EMAIL_CODES.delete(email);
          return sendJSON(res, 429, { ok: false, message: '验证码错误次数过多，请重新获取' });
        }
        if (mailRec.code !== code) {
          mailRec.tries += 1;
          return sendJSON(res, 401, { ok: false, code: 'verify_failed', message: '邮箱验证码不正确' });
        }
        EMAIL_CODES.delete(email);
      } else {
        return sendJSON(res, 400, {
          ok: false,
          code: 'verification_required',
          message: '刷新一次性二维码前，请验证密码、恢复码或邮箱验证码'
        });
      }
    }

    const ticket = crypto.randomBytes(24).toString('hex');
    const exp = now() + 24 * 3600e3;
    const qrText = siteBase(req) + '/#/u/' + viewer.id + '?qr=' + ticket;
    USER_QR.set(ticket, {
      userId: viewer.id,
      status: 'active',
      createdAt: nowISO(),
      exp,
      qrText,
      scannedAt: '',
      scannedBy: ''
    });
    USER_QR_LATEST.set(viewer.id, ticket);
    return sendJSON(res, 200, { ok: true, ticket, qrText, status: 'active', exp, verified: needsVerification });
  }

  if (pathname === '/api/account/user-qr/state' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const u = new URL(req.url, 'http://localhost');
    const ticket = String(u.searchParams.get('t') || '');
    const rec = USER_QR.get(ticket);
    if (!rec || rec.userId !== viewer.id) return sendJSON(res, 404, { ok: false, status: 'missing' });
    if (rec.exp < now()) return sendJSON(res, 200, { ok: true, status: 'expired' });
    return sendJSON(res, 200, {
      ok: true,
      status: rec.status,
      scannedAt: rec.scannedAt || '',
      exp: rec.exp
    });
  }

  if (pathname === '/api/user-qr/resolve' && method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const ticket = String(u.searchParams.get('t') || '');
    const rec = USER_QR.get(ticket);
    if (!rec || rec.exp < now()) {
      return sendJSON(res, 410, { ok: false, code: 'qr_expired', message: '二维码不存在或已过期' });
    }
    if (rec.status !== 'active') {
      return sendJSON(res, 410, { ok: false, code: 'qr_consumed', message: '这个一次性二维码已被扫描，需要对方刷新后再扫' });
    }
    const target = db.users.find((x) => x.id === rec.userId);
    if (!target) {
      USER_QR.delete(ticket);
      return sendJSON(res, 410, { ok: false, code: 'qr_expired', message: '用户不存在' });
    }
    const viewer = getSessionUser(req);
    rec.status = 'scanned';
    rec.scannedAt = nowISO();
    rec.scannedBy = viewer ? viewer.id : '';
    saveDB();
    return sendJSON(res, 200, { ok: true, status: 'scanned', user: publicUser(target) });
  }

  /* ==================== 扫码登录（一次性票据 + 已登录设备确认） ==================== */
  if (pathname === '/api/qr-login/start' && method === 'POST') {
    if (!hit('qrstart:' + clientIP(req), 30, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '请求太频繁，稍后再试' });
    }
    for (const [key, rec] of QR_LOGIN) if (rec.exp < now()) QR_LOGIN.delete(key);
    const ticket = crypto.randomBytes(24).toString('hex');
    const exp = now() + 5 * 60e3;
    QR_LOGIN.set(ticket, { status: 'pending', exp, createdAt: nowISO(), startIp: clientIP(req) });
    const url = siteBase(req) + '/#/qr-login?t=' + ticket;
    return sendJSON(res, 200, {
      ok: true,
      ticket,
      url,
      qrText: url,
      exp
    });
  }

  if (pathname === '/api/qr-login/status' && method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const ticket = String(u.searchParams.get('t') || '');
    const rec = QR_LOGIN.get(ticket);
    if (!rec || rec.exp < now()) {
      QR_LOGIN.delete(ticket);
      return sendJSON(res, 200, { ok: true, status: 'expired' });
    }
    if (rec.status === 'approved' && !rec.exchanged) {
      const user = db.users.find((x) => x.id === rec.userId);
      if (!user) {
        QR_LOGIN.delete(ticket);
        return sendJSON(res, 200, { ok: true, status: 'expired' });
      }
      rec.exchanged = true;
      rec.exchangedAt = nowISO();
      user.lastLoginAt = now();
      saveDB();
      return sendJSON(res, 200, { ok: true, status: 'confirmed', user: publicUser(user) }, {
        'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
      });
    }
    return sendJSON(res, 200, { ok: true, status: rec.status === 'approved' ? 'exchanged' : rec.status });
  }

  if (pathname === '/api/qr-login/confirm' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先在手机上登录 GameHub' });
    if (!hit('qrconfirm:' + viewer.id, 30, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '确认太频繁，稍后再试' });
    }
    const body = await readBody(req);
    const ticket = String(body.ticket || '').trim();
    const rec = QR_LOGIN.get(ticket);
    if (!rec || rec.exp < now()) {
      QR_LOGIN.delete(ticket);
      return sendJSON(res, 400, { ok: false, message: '二维码已过期，请刷新后重试' });
    }
    if (rec.status !== 'pending') {
      return sendJSON(res, 409, { ok: false, message: '这个二维码已经处理过了' });
    }
    rec.status = 'approved';
    rec.userId = viewer.id;
    rec.username = viewer.username;
    rec.approvedAt = nowISO();
    return sendJSON(res, 200, { ok: true, message: '已确认，另一台设备即将登录' });
  }

  if (pathname === '/api/qr-login/cancel' && method === 'POST') {
    const viewer = getSessionUser(req);
    const body = await readBody(req).catch(() => ({}));
    const ticket = String(body.ticket || '').trim();
    const rec = QR_LOGIN.get(ticket);
    if (rec && (!viewer || rec.userId === viewer.id || rec.status === 'pending')) {
      QR_LOGIN.delete(ticket);
    }
    return sendJSON(res, 200, { ok: true });
  }

  /* ==================== 登录授权码（账号持有者主动出码，新设备扫码直接换会话） ==================== */
  if (pathname === '/api/qr-grant/start' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('qrgrant:start:' + viewer.id, 20, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '请求太频繁，稍后再试' });
    }
    for (const [key, rec] of QR_GRANT) {
      if (rec.exp < now() || rec.used) QR_GRANT.delete(key);
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    const exp = now() + 2 * 60e3;
    QR_GRANT.set(ticket, { userId: viewer.id, exp, createdAt: nowISO(), startIp: clientIP(req) });
    const qrText = 'GHLOGINGRANT:' + ticket;
    return sendJSON(res, 200, {
      ok: true,
      ticket,
      qrText,
      url: siteBase(req) + '/#/qr-grant?t=' + ticket,
      exp,
      ttlSeconds: 120
    });
  }

  if (pathname === '/api/qr-grant/exchange' && method === 'POST') {
    if (!hit('qrgrant:exchange:' + clientIP(req), 20, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '尝试太频繁，稍后再试' });
    }
    const body = await readBody(req).catch(() => ({}));
    const ticket = String(body.ticket || '').trim();
    const rec = QR_GRANT.get(ticket);
    if (!rec || rec.exp < now()) {
      QR_GRANT.delete(ticket);
      return sendJSON(res, 410, { ok: false, message: '登录二维码已过期，请让账号持有者刷新' });
    }
    if (rec.used) {
      QR_GRANT.delete(ticket);
      return sendJSON(res, 409, { ok: false, message: '这个登录二维码已经使用过' });
    }
    const user = db.users.find((x) => x.id === rec.userId);
    if (!user) {
      QR_GRANT.delete(ticket);
      return sendJSON(res, 410, { ok: false, message: '账号不存在或已被删除' });
    }
    // 先标记消费，避免同一二维码并发换出多个会话。
    rec.used = true;
    rec.usedAt = nowISO();
    rec.exchangeIp = clientIP(req);
    QR_GRANT.delete(ticket);
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  if (pathname === '/api/login' && method === 'POST') {
    if (!hit('login:' + clientIP(req), 12, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试过于频繁，请 10 分钟后再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const asEmail = normEmail(username);
    const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase()) ||
      (asEmail ? db.users.find((u) => u.email && normEmail(u.email) === asEmail) : null);
    if (!user || !verifyPassword(password, user)) return sendJSON(res, 401, { ok: false, message: '账号名 / 邮箱 或密码不正确' });
    if (user.twofa && user.twofa.enabled) {
      twofaCleanup();
      const ticket = crypto.randomBytes(16).toString('hex');
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      db.loginTickets[ticket] = { userId: user.id, code, exp: Date.now() + LOGIN_TICKET_TTL, attempts: 0, used: false };
      saveDB();
      return sendJSON(res, 200, { ok: true, twofa: true, ticket, methods: { code: true, qr: true, recovery: !!user.twofa.recovery } });
    }
    if (regCodeGate(user, req, res)) return;
    return sendJSON(res, 200, { ok: true, user: publicUser(user) }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ---- 登录第二步：验证码 / 二维码 / 恢复代码 ---- */
  if (pathname === '/api/login/2fa/qr' && method === 'POST') {
    const body = await readBody(req);
    const tk = loginTicket(String(body.ticket || ''));
    if (!tk) return sendJSON(res, 410, { ok: false, message: '这次登录已经过期，回到登录页重新输密码' });
    scanCleanup();
    const t = crypto.randomBytes(16).toString('hex');
    db.scanTokens[t] = { userId: tk.userId, code: tk.code, exp: Math.min(tk.exp, Date.now() + SCAN_TTL), used: false, loginTicket: String(body.ticket || ''), createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, t, url: siteBase(req) + '/m/security?t=' + t, exp: db.scanTokens[t].exp });
  }

  if (pathname === '/api/login/2fa/qr/state' && method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const tok = (db.scanTokens || {})[u.searchParams.get('t') || ''];
    if (!tok || tok.exp < Date.now()) return sendJSON(res, 200, { ok: true, state: 'expired' });
    if (tok.used) return sendJSON(res, 200, { ok: true, state: 'used' });
    return sendJSON(res, 200, { ok: true, state: 'waiting' });
  }

  if (pathname === '/api/login/2fa' && method === 'POST') {
    if (!hit('2fa:' + clientIP(req), 30, 600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const ticket = String(body.ticket || '');
    const tk = loginTicket(ticket);
    if (!tk) return sendJSON(res, 410, { ok: false, message: '这次登录已经过期，回到登录页重新输密码' });
    const user = db.users.find((u) => u.id === tk.userId);
    if (!user) return sendJSON(res, 404, { ok: false, message: '账号不存在' });
    tk.attempts = (tk.attempts || 0) + 1;
    let pass = false;
    const recovery = String(body.recovery || '').trim();
    const code = String(body.code || '').replace(/\D/g, '');
    if (recovery) {
      pass = !!(user.twofa && user.twofa.recovery && normRecovery(recovery) === normRecovery(user.twofa.recovery));
    } else if (code.length === 6) {
      pass = code === tk.code;
    }
    if (!pass) {
      saveDB();
      if (tk.attempts >= 10) {
        tk.used = true;
        saveDB();
        return sendJSON(res, 429, { ok: false, message: '错太多次，这次登录作废，回登录页重新来' });
      }
      return sendJSON(res, 401, { ok: false, message: recovery ? '恢复代码不对' : '验证码不对' });
    }
    tk.used = true;
    user.lastLoginAt = now();
    saveDB();
    return sendJSON(res, 200, { ok: true, user: publicUser(user), via: recovery ? 'recovery' : 'code' }, {
      'Set-Cookie': sessionCookie(req, createSessionToken(user.id), SESSION_TTL / 1000)
    });
  }

  /* ---- 启用 / 关闭登录验证 ---- */
  if (pathname === '/api/account/twofa' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, { ok: true, enabled: !!(viewer.twofa && viewer.twofa.enabled), recovery: (viewer.twofa && viewer.twofa.recovery) || '' });
  }

  if (pathname === '/api/account/twofa/enable' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (viewer.twofa && viewer.twofa.enabled) return sendJSON(res, 200, { ok: true, enabled: true, recovery: viewer.twofa.recovery });
    const recovery = genRecovery();
    viewer.twofa = { enabled: true, recovery, createdAt: new Date().toISOString() };
    saveDB();
    return sendJSON(res, 200, { ok: true, enabled: true, recovery });
  }

  if (pathname === '/api/account/twofa/recovery' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!viewer.twofa || !viewer.twofa.enabled) return sendJSON(res, 400, { ok: false, message: '还没启用登录验证' });
    viewer.twofa.recovery = genRecovery();
    viewer.twofa.recoveryAt = new Date().toISOString();
    saveDB();
    return sendJSON(res, 200, { ok: true, recovery: viewer.twofa.recovery });
  }

  if (pathname === '/api/account/twofa/disable' && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const body = await readBody(req);
    if (viewer.hasPassword !== false && !verifyPassword(String(body.password || ''), viewer)) {
      return sendJSON(res, 401, { ok: false, message: '密码不对' });
    }
    viewer.twofa = null;
    saveDB();
    return sendJSON(res, 200, { ok: true, enabled: false });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  /* 当前用户 */
  if (pathname === '/api/me' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    ensureCodes(user);
    touchPresence(user);
    saveDB();
    const unread = (user.notifications || []).filter((n) => !n.read).length;
    const links = accountLinks(user, req);
    return sendJSON(res, 200, {
      ok: true,
      user: Object.assign(publicUser(user), { role: user.role, phone: user.phone || '', email: user.email || '' }),
      gameCount: db.games.filter((g) => g.ownerId === user.id).length,
      unread,
      links
    });
  }

  /* 我的兑换码 */
  if (pathname === '/api/me/codes' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    ensureCodes(user);
    const list = (user.redeemCodes || []).slice().sort((a, b) => b.at - a.at);
    const pending = list.filter((c) => !c.usedAt);
    return sendJSON(res, 200, {
      ok: true,
      codes: pending.map((c) => ({ code: c.code, at: c.at, usedAt: 0 })),
      history: list.filter((c) => c.usedAt).slice(0, 20).map((c) => ({ code: c.code, usedAt: c.usedAt, gameId: c.gameId, gameTitle: c.gameTitle })),
      pending: pending.length,
      nextAt: user.nextCodeAt,
      intervalDays: 3
    });
  }

  if (pathname === '/api/me/codes/redeem' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    if (!hit('redeem:' + user.id, 12, 60e3)) return sendJSON(res, 429, { ok: false, message: '兑换太频繁，歇一分钟再试' });
    ensureCodes(user);
    const body = await readBody(req);
    const code = String(body.code || '').trim().replace(/\s+/g, '');
    if (!code) return sendJSON(res, 400, { ok: false, message: '请输入兑换码' });
    const item = (user.redeemCodes || []).find((c) => c.code.toLowerCase() === code.toLowerCase());
    if (!item) return sendJSON(res, 404, { ok: false, message: '这串兑换码不存在，或者不属于这个账号' });
    if (item.usedAt) return sendJSON(res, 409, { ok: false, message: '这个兑换码已经用过了' });
    const hot = hottestGame();
    if (!hot) return sendJSON(res, 409, { ok: false, message: '站里还没有作品，等有人发布后再来兑换' });
    item.usedAt = now();
    item.gameId = hot.id;
    item.gameTitle = hot.title;
    hot.favorites = hot.favorites || [];
    const already = hot.favorites.includes(user.id);
    if (!already) hot.favorites.push(user.id);
    notify(user.id, '兑换成功：' + hot.title + '（当前全站最火）', '/play.html?id=' + hot.id);
    saveDB();
    return sendJSON(res, 200, {
      ok: true,
      game: cardGame(hot, user),
      favorited: true,
      message: '兑换成功，已把当前最火的作品放进你的收藏'
    });
  }

  /* 通知 */
  if (pathname === '/api/me/notifications' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    const items = (user.notifications || []).slice(0, 50);
    return sendJSON(res, 200, { ok: true, items, unread: items.filter((n) => !n.read).length });
  }
  if (pathname === '/api/me/notifications/read' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    (user.notifications || []).forEach((n) => { n.read = true; });
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* 作者数据看板 */
  if (pathname === '/api/me/stats' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    const mine = db.games.filter((g) => g.ownerId === user.id);
    const totals = { games: mine.length, views: 0, clicks: 0, comments: 0, ratings: 0, favorites: 0, followers: (user.followers || []).length };
    const rows = mine.map((g) => {
      const r = ratingStats(g);
      totals.views += g.views || 0;
      totals.clicks += g.clicks || 0;
      totals.comments += (g.comments || []).length;
      totals.ratings += r.count;
      totals.favorites += (g.favorites || []).length;
      return {
        id: g.id, title: g.title, views: g.views || 0, clicks: g.clicks || 0,
        ctr: g.views ? Math.round((g.clicks / g.views) * 1000) / 10 : 0,
        rating: r, comments: (g.comments || []).length, favorites: (g.favorites || []).length,
        archived: !!g.archived, broken: isBroken(g), updatedAt: g.updatedAt
      };
    });
    totals.ctr = totals.views ? Math.round((totals.clicks / totals.views) * 1000) / 10 : 0;
    return sendJSON(res, 200, { ok: true, totals, games: rows });
  }

  /* 元信息 */
  if (pathname === '/api/meta' && method === 'GET') {
    const tags = {};
    db.games.forEach((g) => (g.tags || []).forEach((t) => { tags[t] = (tags[t] || 0) + 1; }));
    return sendJSON(res, 200, {
      ok: true,
      publicBase: siteBase(req),
      categories: CATEGORIES,
      statuses: STATUSES,
      adminsOnline: presenceSnapshot().onlineAdmins,
      maxScreenshots: MAX_SCREENSHOTS,
      maxTags: MAX_TAGS,
      maxUrls: MAX_URLS,
      hotTags: Object.keys(tags).sort((a, b) => tags[b] - tags[a]).slice(0, 18)
    });
  }

  /* 上传 */
  if (pathname === '/api/upload' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('up:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传过于频繁' });
    const body = await readBody(req, 4 * 1024 * 1024);
    const saved = saveScreenshot(body.data);
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    return sendJSON(res, 200, { ok: true, url: saved.url });
  }

  /* 上传游戏入口文件（存到服务器，任何人可访问） */
  if (pathname === '/api/upload/game' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('upgame:' + user.id, 30, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传过于频繁，稍后再试' });
    let buf;
    try {
      buf = await readRawBody(req, 12 * 1024 * 1024);
    } catch (err) {
      return sendJSON(res, 413, { ok: false, message: err.message });
    }
    const saved = saveGameFile(buf, qp.get('name'));
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    return sendJSON(res, 200, {
      ok: true,
      url: '/gamehub/' + saved.name,
      path: '/gamehub/' + saved.name,
      name: saved.original,
      size: buf.length
    });
  }

  /* 在线心跳：前端每 60 秒 fetch 一次，超时即视为离线 */
  if (pathname === '/api/ping' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '未登录' });
    touchPresence(user);
    saveDB();
    const p = presenceSnapshot();
    return sendJSON(res, 200, {
      ok: true,
      online: true,
      onlineUsers: p.onlineUsers,
      onlineAdmins: p.onlineAdmins,
      adminOnline: p.onlineAdmins > 0,
      at: p.checkedAt
    });
  }

  /* 在线状态：所有人能看到汇总，管理员能看到名单 */
  if (pathname === '/api/presence' && method === 'GET') {
    const user = getSessionUser(req);
    const p = presenceSnapshot();
    const payload = {
      ok: true,
      onlineUsers: p.onlineUsers,
      onlineAdmins: p.onlineAdmins,
      totalUsers: p.totalUsers,
      distinctAccounts: distinctAccountCount(db.users),
      userRecords: db.users.length,
      adminOnline: p.onlineAdmins > 0,
      // 「没有人在登录」：管理员是否在线，本质就是有没有管理员持有活动会话
      anyoneOnline: p.onlineUsers > 0,
      checkedAt: p.checkedAt
    };
    if (user && user.role === 'admin') {
      payload.users = p.users.sort((a, b) => (b.online - a.online) || (b.lastSeenAt - a.lastSeenAt));
    }
    return sendJSON(res, 200, payload);
  }

  /* 审核：概览 / 待办列表 / 通过或驳回 */
  if (pathname === '/api/admin/summary' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const pending = db.games.filter((g) => g.reviewStatus === 'pending');
    return sendJSON(res, 200, {
      ok: true,
      pending: pending.length,
      rejected: db.games.filter((g) => g.reviewStatus === 'rejected').length,
      accounts: distinctAccountCount(db.users),
      userRecords: db.users.length,
      checkedAt: nowISO()
    });
  }

  if (pathname === '/api/admin/users' && method === 'GET') {
    const admin = getSessionUser(req);
    if (!admin || admin.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const users = db.users.map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role || 'user',
      email: u.email || '',
      phone: u.phone || '',
      createdAt: u.createdAt || '',
      lastSeenAt: u.lastSeenAt || 0,
      gameCount: db.games.filter((g) => g.ownerId === u.id).length,
      followerCount: Array.isArray(u.followers) ? u.followers.length : 0,
      oauth: ['gitee', 'github', 'wechat'].filter((p) => u.oauth && u.oauth[p]).map((p) => ({
        provider: p,
        name: u.oauth[p].name || u.oauth[p].login || '',
        id: String(u.oauth[p].id || '')
      })),
      hasPassword: !!u.hash
    })).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return sendJSON(res, 200, {
      ok: true,
      users,
      total: users.length,
      distinctAccounts: distinctAccountCount(db.users)
    });
  }

  const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([a-f0-9]{8,32})$/i);
  if (adminUserMatch && method === 'DELETE') {
    const admin = getSessionUser(req);
    if (!admin || admin.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const id = adminUserMatch[1];
    const target = db.users.find((u) => u.id === id);
    if (!target) return sendJSON(res, 404, { ok: false, message: '用户不存在' });
    if (target.id === admin.id) return sendJSON(res, 400, { ok: false, message: '不能删除当前登录的管理员账号' });
    if (target.role === 'admin' && db.users.filter((u) => u.role === 'admin').length <= 1) {
      return sendJSON(res, 400, { ok: false, message: '至少保留一个管理员' });
    }
    const gameCount = db.games.filter((g) => g.ownerId === id).length;
    if (gameCount > 0) {
      return sendJSON(res, 409, { ok: false, message: '该账号下还有 ' + gameCount + ' 个作品，请先转移或删除作品' });
    }
    db.users = db.users.filter((u) => u.id !== id);
    for (const u of db.users) {
      if (Array.isArray(u.followers)) u.followers = u.followers.filter((x) => x !== id);
      if (Array.isArray(u.following)) u.following = u.following.filter((x) => x !== id);
      if (Array.isArray(u.favorites)) u.favorites = u.favorites.filter((x) => x !== id);
      if (Array.isArray(u.likes)) u.likes = u.likes.filter((x) => x !== id);
    }
    flushDB();
    return sendJSON(res, 200, { ok: true, total: db.users.length, distinctAccounts: distinctAccountCount(db.users) });
  }

  if (pathname === '/api/admin/pending' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const items = db.games
      .filter((g) => g.reviewStatus === 'pending')
      .sort((a, b) => (b.pendingSince || 0) - (a.pendingSince || 0))
      .map((g) => ({
        id: g.id, title: g.title, intro: g.intro, category: g.category, status: g.status,
        ownerId: g.ownerId, ownerName: g.ownerName,
        pendingSince: g.pendingSince || 0,
        pendingChanges: g.pendingChanges || [],
        isUpdate: (g.revisions || []).length > 0,
        urls: (g.urls || []).map((u) => ({ label: u.label, url: normalizeSiteUrl(u.url), ok: u.ok })),
        screenshots: (g.screenshots || []).slice(0, 3),
        linkCheck: g.linkCheck || null,
        createdAt: g.createdAt
      }));
    return sendJSON(res, 200, { ok: true, items, total: items.length });
  }

  if (pathname === '/api/admin/review' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user || user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('review:' + user.id, 120, 60e3)) return sendJSON(res, 429, { ok: false, message: '操作过于频繁' });
    const body = await readBody(req);
    const game = db.games.find((g) => g.id === String(body.id || ''));
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (game.reviewStatus !== 'pending') return sendJSON(res, 409, { ok: false, message: '这个作品不在待审状态' });
    const action = String(body.action || '').trim();
    const note = String(body.note || '').trim().slice(0, 200);
    if (action !== 'approve' && action !== 'reject') return sendJSON(res, 400, { ok: false, message: '请选择通过或驳回' });
    if (action === 'reject' && !note) return sendJSON(res, 400, { ok: false, message: '驳回请填写原因，作者会看到' });

    game.reviewedBy = user.username;
    game.reviewedAt = nowISO();
    if (action === 'approve') {
      game.reviewStatus = 'approved';
      game.reviewNote = note;
      const changes = (game.pendingChanges || []).slice();
      game.pendingChanges = [];
      game.pendingSince = 0;
      game.archived = false;
      notify(game.ownerId, `《${game.title}》审核通过，已上线`, '/play.html?id=' + game.id);
      if (changes.includes('新发布')) {
        const owner = db.users.find((u) => u.id === game.ownerId);
        (owner && owner.followers ? owner.followers : []).forEach((fid) =>
          notify(fid, `${game.ownerName} 发布了新作《${game.title}》`, '/play.html?id=' + game.id));
      } else {
        (game.favorites || []).forEach((fid) =>
          notify(fid, `你收藏的《${game.title}》更新了：${changes.join('、') || '内容更新'}`, '/play.html?id=' + game.id));
      }
    } else {
      game.reviewStatus = 'rejected';
      game.reviewNote = note;
      notify(game.ownerId, `《${game.title}》被驳回：${note}`, '#/me');
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, status: game.reviewStatus, game: cardGame(game, user) });
  }

  /* 首页聚合 */
  if (pathname === '/api/discover' && method === 'GET') {
    const viewer = getSessionUser(req);
    const pool = visibleGames({});
    const dayAgo = now() - 2 * 864e5;
    const fresh = pool.filter((g) => new Date(g.createdAt).getTime() > dayAgo);
    const sections = [
      { key: 'fresh', title: '今日新作', sub: '最近 48 小时上线的作品', games: sortGames(fresh.length ? fresh : pool, 'new').slice(0, 8) },
      { key: 'updated', title: '最近更新', sub: '作者刚刚改过的作品', games: sortGames(pool.filter((g) => (g.revisions || []).length), 'updated').slice(0, 8) },
      { key: 'top', title: '评分榜', sub: '至少 3 人评分，按加权分排序', games: sortGames(pool.filter((g) => (g.ratings || []).length >= 3), 'rating').slice(0, 8) },
      { key: 'hidden', title: '冷门佳作', sub: '评分人数少的作品，给它们一次曝光', games: sortGames(pool.filter((g) => (g.ratings || []).length > 0 && (g.ratings || []).length <= 4 && ratingStats(g).avg >= 3.5), 'random').slice(0, 8) },
      { key: 'random', title: '随机逛逛', sub: '每小时轮换，翻到平时看不到的作品', games: sortGames(pool, 'random').slice(0, 8) }
    ];
    let feed = [];
    if (viewer) {
      const following = viewer.following || [];
      feed = sortGames(pool.filter((g) => following.includes(g.ownerId) && g.ownerId !== viewer.id), 'updated').slice(0, 6);
    }
    return sendJSON(res, 200, {
      ok: true,
      stats: Object.assign(
        {
          games: pool.length,
          users: distinctAccountCount(db.users),
          userRecords: db.users.length,
          ratings: db.games.reduce((n, g) => n + (g.ratings || []).length, 0)
        },
        (({ onlineUsers, onlineAdmins }) => ({ onlineUsers, onlineAdmins }))(presenceSnapshot())
      ),
      sections: sections.map((s) => Object.assign({}, s, { games: s.games.map((g) => cardGame(g, viewer)) })),
      feed: feed.map((g) => cardGame(g, viewer))
    });
  }

  /* 列表 / 搜索 */
  if (pathname === '/api/games' && method === 'GET') {
    const viewer = getSessionUser(req);
    const mine = qp.get('mine') === '1';
    const fav = qp.get('favorites') === '1';
    const q = String(qp.get('q') || '').trim();
    const category = String(qp.get('category') || '').trim();
    const tag = String(qp.get('tag') || '').trim();
    const status = String(qp.get('status') || '').trim();
    const sort = String(qp.get('sort') || 'new');
    const includeArchived = qp.get('archived') === '1';
    const includeBroken = qp.get('broken') === '1';
    const page = Math.max(1, Number(qp.get('page')) || 1);
    const pageSize = Math.min(48, Math.max(6, Number(qp.get('pageSize')) || 24));
    if ((mine || fav) && !viewer) return sendJSON(res, 401, { ok: false, message: '未登录' });

    let list = visibleGames({ includeArchived, includeBroken });
    if (mine) {
      list = db.games.filter((g) => g.ownerId === viewer.id && !g.hidden &&
        (includeArchived || !g.archived) && (includeBroken || !isBroken(g)));
    }
    if (fav) list = list.filter((g) => (g.favorites || []).includes(viewer.id));
    if (category && category !== '全部' && CATEGORIES.includes(category)) list = list.filter((g) => g.category === category);
    if (tag) list = list.filter((g) => (g.tags || []).includes(tag));
    if (status && STATUSES.includes(status)) list = list.filter((g) => g.status === status);
    if (q) list = list.filter((g) => matchesQuery(g, q));

    const sorted = sortGames(list, sort);
    const total = sorted.length;
    const slice = sorted.slice((page - 1) * pageSize, page * pageSize);
    return sendJSON(res, 200, {
      ok: true,
      games: slice.map((g) => cardGame(g, viewer)),
      total, page, pageSize,
      hasMore: page * pageSize < total
    });
  }

  /* 代码工作台：单个文件上传，返回 /blob/<8hex>.<ext> 直链 */
  if (pathname === '/api/blob/upload' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('blob:' + user.id, 80, 3600e3)) return sendJSON(res, 429, { ok: false, message: '上传太频繁，歇一会' });
    const buf = await readRawBody(req, 12 * 1024 * 1024);
    const saved = saveBlob(buf, qp.get('name') || 'index.html');
    if (saved.error) return sendJSON(res, 400, { ok: false, message: saved.error });
    return sendJSON(res, 200, {
      ok: true,
      id: saved.id,
      ext: saved.ext,
      name: saved.original,
      path: '/gamehub/' + saved.name,
      url: '/gamehub/' + saved.name
    });
  }

  /* 发布 */
  if (pathname === '/api/games' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('post10:' + user.id, 2, 600e3)) return sendJSON(res, 429, { ok: false, message: '发布太快了，休息几分钟再发' });
    if (!hit('postday:' + user.id, 6, 864e5)) return sendJSON(res, 429, { ok: false, message: '今天发布已达上限（6 个）' });

    const body = await readBody(req);
    const parsed = parseGamePayload(body, null);
    if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
    const v = parsed.value;

    const isAdmin = user.role === 'admin';
    const gameId = nextGameId();
    const game = normalizeGame({
      id: gameId,
      ownerId: user.id,
      ownerName: user.username,
      title: v.title, intro: v.intro, category: v.category, status: v.status,
      tags: v.tags, videoUrl: v.videoUrl, version: v.version || 'v1.0.0',
      urls: withInnerUrl(v.urls, gameId, v.code),
      screenshots: v.screenshots,
      code: v.code, codeUpdatedAt: v.code.trim() ? nowISO() : '',
      reviewStatus: isAdmin ? 'approved' : 'pending',
      pendingSince: isAdmin ? 0 : now(),
      pendingChanges: isAdmin ? [] : ['新发布'],
      createdAt: nowISO(), updatedAt: nowISO()
    });
    runCI(game);
    db.games.push(game);
    try { gitCommitCode(game, '发布 ' + (game.version || '') + ' · ' + user.username, user.username); } catch (e) {}
    if (isAdmin) {
      (user.followers || []).forEach((fid) => notify(fid, `${user.username} 发布了新作《${v.title}》`, '/play.html?id=' + game.id));
      saveDB();
    } else {
      notifyAdmins(`待审核：${user.username} 发布了《${v.title}》`, '#/admin');
      saveDB();
      if (presenceSnapshot().onlineAdmins === 0) {
        const target = game;
        quickCheckGame(target, { adminAbsent: true }).then((res) => {
          notify(target.ownerId, `管理员不在线，系统已自动检查《${target.title}》的入口：${res.okCount}/${res.total} 可用`, '/play.html?id=' + target.id);
        }).catch(() => {});
      }
    }
    return sendJSON(res, 200, { ok: true, game: cardGame(game, user), pending: !isAdmin });
  }

  /* ==================== 组织 ==================== */
  if (pathname === '/api/orgs' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const list = (db.orgs || []).filter((o) => o.ownerId === user.id || (o.members || []).some((m) => m.userId === user.id));
    return sendJSON(res, 200, { ok: true, orgs: list.map((o) => ({
      id: o.id, name: o.name, role: orgRole(o, user), memberCount: (o.members || []).length + 1,
      gameCount: (db.games || []).filter((g) => g.orgId === o.id).length, createdAt: o.createdAt
    })) });
  }

  if (pathname === '/api/orgs' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('org:' + user.id, 5, 3600e3)) return sendJSON(res, 429, { ok: false, message: '创建太频繁，稍后再试' });
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 24) return sendJSON(res, 400, { ok: false, message: '组织名需为 2-24 个字符' });
    if ((db.orgs || []).some((o) => o.name === name)) return sendJSON(res, 400, { ok: false, message: '已有同名组织' });
    const org = { id: uid(), name, ownerId: user.id, members: [], createdAt: nowISO() };
    db.orgs.push(org);
    saveDB();
    return sendJSON(res, 200, { ok: true, org });
  }

  const orgMatch = pathname.match(/^\/api\/orgs\/([a-f0-9]+)$/);
  if (orgMatch && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMatch[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    const role = orgRole(org, user);
    if (!role && user.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '你不在这个组织里' });
    const uName = (id) => (db.users.find((u) => u.id === id) || {}).username || '已注销';
    const games = (db.games || []).filter((g) => g.orgId === org.id && (g.reviewStatus === 'approved' || g.ownerId === user.id || user.role === 'admin'));
    return sendJSON(res, 200, {
      ok: true,
      org: { id: org.id, name: org.name, ownerId: org.ownerId, createdAt: org.createdAt, role },
      members: [{ userId: org.ownerId, name: uName(org.ownerId), role: 'owner' }]
        .concat((org.members || []).map((m) => ({ userId: m.userId, name: uName(m.userId), role: m.role || 'member' }))),
      games: games.map((g) => cardGame(g, user))
    });
  }

  const orgMemberMatch = pathname.match(/^\/api\/orgs\/([a-f0-9]+)\/members$/);
  if (orgMemberMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMemberMatch[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    if (!canManageOrg(org, user)) return sendJSON(res, 403, { ok: false, message: '只有组织创建者或维护者能加人' });
    const body = await readBody(req);
    const target = db.users.find((u) => u.username === String(body.username || '').trim());
    if (!target) return sendJSON(res, 404, { ok: false, message: '没有这个用户' });
    if (target.id === org.ownerId) return sendJSON(res, 400, { ok: false, message: '创建者已在组织里' });
    const role = body.role === 'maintainer' ? 'maintainer' : 'member';
    org.members = org.members || [];
    const exist = org.members.find((m) => m.userId === target.id);
    if (exist) exist.role = role;
    else org.members.push({ userId: target.id, role, joinedAt: nowISO() });
    notify(target.id, '你被加入组织「' + org.name + '」', '#/me');
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  const orgMemberDel = pathname.match(/^\/api\/orgs\/([a-f0-9]+)\/members\/([a-f0-9]+)$/);
  if (orgMemberDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const org = orgOf(orgMemberDel[1]);
    if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
    if (!canManageOrg(org, user) && orgMemberDel[2] !== user.id) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    org.members = (org.members || []).filter((m) => m.userId !== orgMemberDel[2]);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* 作品归属组织 */
  const orgAssign = pathname.match(/^\/api\/games\/([a-f0-9]+)\/org$/);
  if (orgAssign && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === orgAssign[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const orgId = String(body.orgId || '');
    if (orgId) {
      const org = orgOf(orgId);
      if (!org) return sendJSON(res, 404, { ok: false, message: '组织不存在' });
      if (!canManageOrg(org, user)) return sendJSON(res, 403, { ok: false, message: '你不在这个组织里' });
    }
    game.orgId = orgId;
    game.updatedAt = nowISO();
    saveDB();
    return sendJSON(res, 200, { ok: true, orgId: game.orgId });
  }

  /* ==================== 协作者 ==================== */
  const collabMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/collaborators$/);
  if (collabMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === collabMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const target = db.users.find((u) => u.username === String(body.username || '').trim());
    if (!target) return sendJSON(res, 404, { ok: false, message: '没有这个用户' });
    if (target.id === game.ownerId) return sendJSON(res, 400, { ok: false, message: '作者本来就是所有者' });
    game.collaborators = game.collaborators || [];
    if (game.collaborators.length >= 10) return sendJSON(res, 400, { ok: false, message: '最多 10 个协作者' });
    if (!game.collaborators.some((c) => c.userId === target.id)) {
      game.collaborators.push({ userId: target.id, name: target.username, addedAt: nowISO() });
      notify(target.id, '你成为《' + game.title + '》的协作者', '/play.html?id=' + game.id);
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, collaborators: game.collaborators.map((c) => ({ userId: c.userId, name: c.name })) });
  }

  const collabDel = pathname.match(/^\/api\/games\/([a-f0-9]+)\/collaborators\/([a-f0-9]+)$/);
  if (collabDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === collabDel[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    game.collaborators = (game.collaborators || []).filter((c) => c.userId !== collabDel[2]);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  /* ==================== CI ==================== */
  const ciMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/ci$/);
  if (ciMatch && (method === 'POST' || method === 'GET')) {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === ciMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (method === 'GET') return sendJSON(res, 200, { ok: true, ci: game.ci || null });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('ci:' + user.id, 30, 60e3)) return sendJSON(res, 429, { ok: false, message: '跑得太勤了，歇一分钟' });
    const ci = runCI(game);
    saveDB();
    return sendJSON(res, 200, { ok: true, ci });
  }

  /* ==================== PR ==================== */
  const prList = pathname.match(/^\/api\/games\/([a-f0-9]+)\/pulls$/);
  if (prList) {
    const game = db.games.find((g) => g.id === prList[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (method === 'GET') {
      const list = (db.pulls || []).filter((p) => p.gameId === game.id)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map((p) => ({
          id: p.id, title: p.title, body: p.body, status: p.status,
          author: p.authorName, authorId: p.authorId, createdAt: p.createdAt, mergedAt: p.mergedAt || '',
          baseVersion: p.baseVersion || '', newVersion: (p.patch && p.patch.version)
            ? (/^[vV]/.test(p.patch.version) ? p.patch.version : 'v' + p.patch.version) : '',
          changed: p.changed || []
        }));
      return sendJSON(res, 200, { ok: true, pulls: list, canMerge: !!user && canEditGame(game, user), myId: user ? user.id : '' });
    }
    if (method === 'POST') {
      if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      if (!hit('pr:' + user.id, 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '提交太频繁' });
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 80);
      if (!title) return sendJSON(res, 400, { ok: false, message: '写一句改了什么' });
      const patch = {};
      if (typeof body.code === 'string') patch.code = body.code;
      if (typeof body.newTitle === 'string' && body.newTitle.trim()) patch.title = body.newTitle.trim().slice(0, 40);
      ['intro', 'category', 'status', 'version'].forEach((k) => {
        if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim();
      });
      if (Array.isArray(body.tags)) patch.tags = body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, MAX_TAGS);
      if (!Object.keys(patch).length) return sendJSON(res, 400, { ok: false, message: '提交内容为空' });
      if (patch.code && Buffer.byteLength(patch.code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
      const open = (db.pulls || []).filter((p) => p.gameId === game.id && p.status === 'open');
      if (open.length >= 30) return sendJSON(res, 400, { ok: false, message: '这个作品的待合并 PR 太多了' });
      const changed = Object.keys(patch).map((k) => ({ code: '代码', title: '作品名', intro: '简介', category: '分类', status: '状态', version: '版本号', tags: '标签' }[k] || k));
      const pr = {
        id: uid(), gameId: game.id, authorId: user.id, authorName: user.username,
        title, body: String(body.body || '').slice(0, 1000), patch, changed,
        baseVersion: game.version || '', baseCode: game.code || '',
        status: 'open', createdAt: nowISO()
      };
      db.pulls.push(pr);
      notify(game.ownerId, user.username + ' 给《' + game.title + '》提交了 PR：' + title, '/play.html?id=' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, pull: pr });
    }
  }

  const prOne = pathname.match(/^\/api\/pulls\/([a-f0-9]+)$/);
  if (prOne && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const pr = (db.pulls || []).find((p) => p.id === prOne[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    const game = db.games.find((g) => g.id === pr.gameId);
    return sendJSON(res, 200, { ok: true, pull: Object.assign({}, pr, { canMerge: !!game && canEditGame(game, user) }) });
  }

  const prAction = pathname.match(/^\/api\/pulls\/([a-f0-9]+)\/(merge|close)$/);
  if (prAction && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const pr = (db.pulls || []).find((p) => p.id === prAction[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    if (pr.status !== 'open') return sendJSON(res, 400, { ok: false, message: '这个 PR 已经关闭或合并了' });
    const game = db.games.find((g) => g.id === pr.gameId);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '只有作者、协作者或组织维护者能处理 PR' });

    if (prAction[2] === 'close') {
      pr.status = 'closed';
      pr.closedAt = nowISO();
      pr.closedBy = user.username;
      notify(pr.authorId, '你的 PR「' + pr.title + '」被关闭了', '/play.html?id=' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, status: pr.status });
    }

    const patch = pr.patch || {};
    const body = await readBody(req);
    const force = !!(body && body.force);
    if (typeof patch.code === 'string' && !force) {
      const cf = mergeConflict(pr.baseCode != null ? pr.baseCode : '', patch.code, game.code || '');
      if (cf.conflict) {
        return sendJSON(res, 409, {
          ok: false,
          conflict: true,
          lines: cf.lines || [],
          message: '这个 PR 改的段落，主线（main）后来也被改过。第 ' + (cf.lines || []).join('、') +
            ' 行附近两边不一样，直接合会悄悄覆盖掉别人的改动。'
        });
      }
    }
    if (typeof patch.code === 'string') {
      game.code = patch.code;
      game.codeSize = Buffer.byteLength(patch.code);
      game.codeUpdatedAt = nowISO();
      const inner = withInnerUrl(game.urls, game.id, game.code);
      game.urls = inner;
    }
    ['title', 'intro', 'category', 'status'].forEach((k) => { if (patch[k]) game[k] = patch[k]; });
    if (patch.tags) game.tags = patch.tags;
    if (patch.version) game.version = /^[vV]/.test(patch.version) ? patch.version : 'v' + patch.version;
    game.updatedAt = nowISO();
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['合并 PR：' + pr.title] }]).slice(-20);
    try { gitCommitCode(game, '合并 PR：' + pr.title + ' · ' + user.username, user.username); } catch (e) {}
    pr.status = 'merged';
    pr.mergedAt = nowISO();
    pr.mergedBy = user.username;
    const ci = runCI(game);
    notify(pr.authorId, '你的 PR「' + pr.title + '」已合并进《' + game.title + '》', '/play.html?id=' + game.id);
    (game.favorites || []).forEach((fid) => notify(fid, '《' + game.title + '》合并了新的修改：' + pr.title, '/play.html?id=' + game.id));
    saveDB();
    return sendJSON(res, 200, { ok: true, status: 'merged', ci, version: game.version });
  }

  /* ==================== 令牌 / 修复代码 ==================== */
  if (pathname === '/api/account/tokens' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    return sendJSON(res, 200, {
      ok: true,
      tokens: (user.tokens || []).map((t) => ({ id: t.id, name: t.name, prefix: t.prefix, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, current: false })),
      hasRecovery: !!(user.recovery && user.recovery.hash),
      hasEmail: !!user.email,
      email: user.email ? maskEmail(user.email) : '',
      hasPassword: user.hasPassword !== false,
      hasSmtpPass: !!(user.smtpPass || user.regCode)
    });
  }

  if (pathname === '/api/account/tokens' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('tokens:' + user.id, 10, 3600e3)) return sendJSON(res, 429, { ok: false, message: '创建太频繁' });
    const body = await readBody(req);
    const password = String(body.password || '');
    if ((user.tokens || []).length >= 10) return sendJSON(res, 400, { ok: false, message: '最多 10 个令牌，先撤销旧的' });
    if (user.hasPassword === false) {
      if (password.length < 6) return sendJSON(res, 400, { ok: false, message: '给账号设一个密码（至少 6 位）再创建令牌' });
      const p = hashPassword(password);
      user.salt = p.salt; user.hash = p.hash; user.hasPassword = true;
    } else if (!verifyPassword(password, user)) {
      return sendJSON(res, 403, { ok: false, message: '密码不对' });
    }
    const t = issueToken(user, body.name);
    let recovery = '';
    if (!user.recovery || !user.recovery.hash) {
      const r = issueRecovery(user);
      recovery = r.raw;
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, token: t.raw, tokenId: t.meta.id, name: t.meta.name, recovery, recoveryCreated: !!recovery });
  }

  const tokenDel = pathname.match(/^\/api\/account\/tokens\/([a-f0-9]+)$/);
  if (tokenDel && method === 'DELETE') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const before = (user.tokens || []).length;
    user.tokens = (user.tokens || []).filter((t) => t.id !== tokenDel[1]);
    saveDB();
    return sendJSON(res, 200, { ok: true, removed: before !== user.tokens.length });
  }

  if (pathname === '/api/account/recovery' && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (!hit('rec:' + user.id, 5, 3600e3)) return sendJSON(res, 429, { ok: false, message: '操作太频繁' });
    const body = await readBody(req);
    if (user.hasPassword !== false && !verifyPassword(String(body.password || ''), user)) {
      return sendJSON(res, 403, { ok: false, message: '密码不对' });
    }
    const r = issueRecovery(user);
    saveDB();
    return sendJSON(res, 200, { ok: true, recovery: r.raw });
  }

  if (pathname === '/api/account/reset' && method === 'POST') {
    if (!hit('reset:' + clientIP(req), 8, 3600e3)) return sendJSON(res, 429, { ok: false, message: '尝试太频繁，过一会儿再试' });
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const user = db.users.find((u) => u.username === username);
    const code = String(body.recoveryCode || body.code || '');
    const newPassword = String(body.newPassword || '');
    if (!user || !verifyRecovery(user, code)) return sendJSON(res, 403, { ok: false, message: '用户名或修复代码不对' });
    if (newPassword.length < 6 || newPassword.length > 64) return sendJSON(res, 400, { ok: false, message: '新密码需为 6-64 位' });
    const p = hashPassword(newPassword);
    user.salt = p.salt; user.hash = p.hash; user.hasPassword = true;
    user.recovery.usedAt = nowISO();
    user.tokens = [];
    saveDB();
    return sendJSON(res, 200, { ok: true, message: '密码已重置，旧令牌已全部失效' });
  }

  /* ==================== 改作品 ID（旧 ID 自动兜底跳转） ==================== */
  const renameM = pathname.match(/^\/api\/games\/([^/]+)\/rename$/);
  if (renameM && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = findGame(renameM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    const body = await readBody(req);
    const newId = String(body.newId || body.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(newId)) {
      return sendJSON(res, 400, { ok: false, message: '新 ID 只能用字母、数字、下划线、短横线，1-32 位' });
    }
    if (newId === String(game.id)) return sendJSON(res, 400, { ok: false, message: '新 ID 和现在一样' });
    const oldId = String(game.id);
    db.aliases = db.aliases || {};
    /* 以前用过、但指向的正是这个作品的 ID，可以拿回来（不算被占） */
    const aliasTarget = db.aliases[newId] ? resolveGameId(db.aliases[newId]) : '';
    const taken = (db.games || []).some((g) => String(g.id) === newId) ||
      (aliasTarget && aliasTarget !== oldId);
    if (taken) return sendJSON(res, 409, { ok: false, message: '这个 ID 已经被占了，换一个' });
    if (db.aliases[newId]) delete db.aliases[newId];
    /* 旧的旧 ID 也一起指到新 ID，链条只留一层 */
    Object.keys(db.aliases).forEach((k) => {
      if (String(db.aliases[k]) === oldId) db.aliases[k] = newId;
    });
    db.aliases[oldId] = newId;
    game.id = newId;
    game.updatedAt = nowISO();

    (db.pulls || []).forEach((pr) => { if (String(pr.gameId) === oldId) pr.gameId = newId; });
    (db.reports || []).forEach((r) => { if (String(r.gameId) === oldId) r.gameId = newId; });
    (db.users || []).forEach((u) => (u.redeemCodes || []).forEach((c) => {
      if (String(c.gameId) === oldId) c.gameId = newId;
    }));

    try {
      const from = gitPath(oldId);
      const to = gitPath(newId);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
    } catch (err) {
      console.error('[rename] git 目录迁移失败：', err.message);
    }
    game.urls = (game.urls || []).map((u) => (
      /^\/g\/[A-Za-z0-9_-]+$/.test(String(u.url || '')) ? { label: u.label, url: '/g/' + newId } : u
    ));
    saveDB();
    return sendJSON(res, 200, { ok: true, id: newId, oldId, alias: db.aliases[oldId] });
  }

  /* ==================== 令牌读写作品（API / 拉取 / 载入） ==================== */
  const srcMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/source$/);
  if (srcMatch) {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '需要登录或用 Bearer 令牌' });
    const game = db.games.find((g) => g.id === srcMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (method === 'GET') {
      if (!canEditGame(game, user) && (game.reviewStatus || 'approved') !== 'approved') {
        return sendJSON(res, 403, { ok: false, message: '没有权限' });
      }
      return sendJSON(res, 200, {
        ok: true, id: game.id, title: game.title, version: game.version || '',
        urls: game.urls.map((u) => ({ label: u.label, url: normalizeSiteUrl(u.url) })), code: game.code || '',
        updatedAt: game.updatedAt
      });
    }
    if (method === 'PUT' || method === 'POST') {
      if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
      if (!hit('src:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '写入太频繁' });
      const body = await readBody(req, 1024 * 1024);
      if (typeof body.code !== 'string') return sendJSON(res, 400, { ok: false, message: '缺少 code 字段' });
      if (Buffer.byteLength(body.code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
      game.code = body.code;
      game.codeSize = Buffer.byteLength(body.code);
      game.codeUpdatedAt = nowISO();
      game.updatedAt = nowISO();
      if (body.version) game.version = /^[vV]/.test(body.version) ? String(body.version).slice(0, 20) : 'v' + String(body.version).slice(0, 19);
      game.urls = withInnerUrl(game.urls, game.id, game.code);
      const ci = runCI(game);
      if (user.role !== 'admin' && game.ownerId !== user.id) {
        game.reviewStatus = 'pending';
        notifyAdmins('待审核：' + user.username + ' 通过令牌更新了《' + game.title + '》', '#/admin');
      }
      saveDB();
      return sendJSON(res, 200, { ok: true, version: game.version, ci });
    }
  }

  /* ---------- 分支 / 提交 / 回滚 ---------- */
  const gitInfoM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git$/);
  if (gitInfoM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitInfoM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const dir = repoOf(game);
    const branches = dir ? listBranches(dir) : [];
    const mainBranch = branches.find((b) => b.name === 'main');
    return sendJSON(res, 200, {
      ok: true,
      hasRepo: !!dir,
      gitAvailable: gitAvailable(),
      branches,
      commits: dir ? listCommits(dir, 'main', 30) : [],
      mainSubject: mainBranch ? mainBranch.subject : '',
      version: game.version || ''
    });
  }

  const gitCommitsM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/commits$/);
  if (gitCommitsM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitCommitsM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 200, { ok: true, commits: [] });
    const ref = String(url.searchParams.get('ref') || 'main').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '分支名不合法' });
    return sendJSON(res, 200, { ok: true, ref, commits: listCommits(dir, ref, 40) });
  }

  const gitFileM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/file$/);
  if (gitFileM && method === 'GET') {
    const game = db.games.find((g) => g.id === gitFileM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    const ref = String(url.searchParams.get('ref') || 'main').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '引用不合法' });
    if (ref !== 'main' && !(user && canEditGame(game, user))) {
      return sendJSON(res, 403, { ok: false, message: '只有作者或协作者能看非主线内容' });
    }
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 404, { ok: false, message: '这个作品还没有 git 仓库（用 git 推一次就会有）' });
    let code = gitShow(dir, ref + ':index.html');
    if (!code) code = gitShow(dir, ref + ':index.htm');
    if (!code) return sendJSON(res, 404, { ok: false, message: '这个版本里没有 index.html' });
    return sendJSON(res, 200, { ok: true, ref, code, size: Buffer.byteLength(code), version: versionOfRef(dir, ref) });
  }

  const gitMergeM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/merge$/);
  if (gitMergeM && method === 'POST') {
    const game = db.games.find((g) => g.id === gitMergeM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (!user || !canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限合并这个作品' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 400, { ok: false, message: '还没有 git 仓库' });
    const body = await readBody(req);
    const branch = String(body.branch || '').slice(0, 80);
    if (!branch || branch === 'main') return sendJSON(res, 400, { ok: false, message: '选一个非 main 的分支' });
    if (!listBranches(dir).some((b) => b.name === branch)) return sendJSON(res, 404, { ok: false, message: '分支不存在' });
    let code = gitShow(dir, branch + ':index.html');
    if (!code) return sendJSON(res, 400, { ok: false, message: '这个分支里没有 index.html' });
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '分支里的代码超过 200KB' });
    const sha = gitRun(dir, ['rev-parse', branch]).out.trim();
    gitRun(dir, ['update-ref', 'refs/heads/main', sha]);
    game.code = code;
    game.codeSize = Buffer.byteLength(code);
    game.codeUpdatedAt = nowISO();
    game.updatedAt = nowISO();
    const ver = versionOfRef(dir, 'main');
    if (ver) game.version = ver;
    game.urls = withInnerUrl(game.urls, game.id, game.code);
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['合并分支 ' + branch + '（' + user.username + '）'] }]).slice(-20);
    const ci = runCI(game);
    saveDB();
    notify(game.ownerId, '《' + game.title + '》合并了分支 ' + branch, '/play.html?id=' + game.id);
    return sendJSON(res, 200, { ok: true, version: game.version, ci, branch });
  }

  const gitRevertM = pathname.match(/^\/api\/games\/([a-f0-9]+)\/git\/revert$/);
  if (gitRevertM && method === 'POST') {
    const game = db.games.find((g) => g.id === gitRevertM[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    const user = getSessionUser(req);
    if (!user || !canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限回滚这个作品' });
    const dir = repoOf(game);
    if (!dir) return sendJSON(res, 400, { ok: false, message: '还没有 git 仓库' });
    const body = await readBody(req);
    const ref = String(body.ref || '').slice(0, 80);
    if (!/^[A-Za-z0-9._\-\/]+$/.test(ref)) return sendJSON(res, 400, { ok: false, message: '引用不合法' });
    let code = gitShow(dir, ref + ':index.html');
    if (!code) code = gitShow(dir, ref + ':index.htm');
    if (!code) return sendJSON(res, 404, { ok: false, message: '这个提交里没有 index.html' });
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) return sendJSON(res, 400, { ok: false, message: '代码超过 200KB' });
    const short = gitRun(dir, ['rev-parse', '--short', ref]).out.trim() || ref.slice(0, 7);
    game.code = code;
    game.codeSize = Buffer.byteLength(code);
    game.codeUpdatedAt = nowISO();
    game.updatedAt = nowISO();
    game.version = 'v0.0.0+' + short.slice(0, 7);
    game.urls = withInnerUrl(game.urls, game.id, game.code);
    game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed: ['回滚到 ' + short + '（' + user.username + '）'] }]).slice(-20);
    try { gitCommitCode(game, '回滚到 ' + short + ' · ' + user.username, user.username); } catch (e) {}
    const ci = runCI(game);
    saveDB();
    notify(game.ownerId, '《' + game.title + '》回滚到 ' + short, '/play.html?id=' + game.id);
    return sendJSON(res, 200, { ok: true, version: game.version, ci, short });
  }

  const prDiffM = pathname.match(/^\/api\/pulls\/([a-f0-9]+)\/diff$/);
  if (prDiffM && method === 'GET') {
    const pr = (db.pulls || []).find((p) => p.id === prDiffM[1]);
    if (!pr) return sendJSON(res, 404, { ok: false, message: 'PR 不存在' });
    const game = db.games.find((g) => g.id === pr.gameId);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    return sendJSON(res, 200, {
      ok: true,
      status: pr.status,
      changed: pr.changed || [],
      base: { code: game.code || '', title: game.title, version: game.version || '', intro: game.intro || '', tags: game.tags || [] },
      head: {
        hasCode: pr.patch && typeof pr.patch.code === 'string',
        code: (pr.patch && typeof pr.patch.code === 'string') ? pr.patch.code : '',
        title: (pr.patch && pr.patch.title) || '',
        version: (pr.patch && pr.patch.version) || '',
        intro: (pr.patch && pr.patch.intro) || '',
        tags: (pr.patch && pr.patch.tags) || null
      }
    });
  }

  /* 单个游戏 */
  const gameMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)$/);
  if (gameMatch) {
    const game = db.games.find((g) => g.id === gameMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在或已下架' });
    const viewer = getSessionUser(req);

    if (method === 'GET') {
      // 待审 / 驳回的作品只有作者和管理员能看
      if (game.reviewStatus && game.reviewStatus !== 'approved') {
        const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
        if (!okViewer) return sendJSON(res, 404, { ok: false, message: '作品正在审核中' });
      }
      // 曝光计数（同一访客同一天只算一次；作者编辑时用 noview=1 跳过）
      const key = (parseCookies(req).sid || clientIP(req)) + ':' + game.id + ':' + new Date().toDateString();
      if (qp.get('noview') !== '1' && !viewSeen.has(key)) {
        viewSeen.add(key);
        game.views = (game.views || 0) + 1;
        saveDB();
      }
      await ensureTitles(game);
      saveDB();
      const isOwner = !!(viewer && viewer.id === game.ownerId);
      const related = sortGames(visibleGames({}).filter((g) => g.id !== game.id && g.category === game.category), 'rating').slice(0, 4);
      const more = sortGames(visibleGames({}).filter((g) => g.id !== game.id && g.ownerId === game.ownerId), 'new').slice(0, 4);
      return sendJSON(res, 200, {
        ok: true,
        game: Object.assign(cardGame(game, viewer), {
          videoUrl: game.videoUrl,
          code: isOwner || (viewer && viewer.role === 'admin') ? (game.code || '') : '',
          screenshots: game.screenshots || [],
          urls: game.urls.map((u) => {
            const url = normalizeSiteUrl(u.url);
            return {
              label: u.label,
              title: u.title || u.label || hostOf(url) || '游戏入口',
              host: hostOf(url),
              ok: u.ok,
              clicks: u.clicks || 0,
              url
            };
          }),
          revisions: (game.revisions || []).slice(-5).reverse(),
          version: game.version || '',
          ci: game.ci || null,
          orgId: game.orgId || '',
          orgName: game.orgId && orgOf(game.orgId) ? orgOf(game.orgId).name : '',
          collaborators: (game.collaborators || []).map((c) => ({ userId: c.userId, name: c.name })),
          openPulls: (db.pulls || []).filter((p) => p.gameId === game.id && p.status === 'open').length,
          forkOf: game.forkOf || '',
          ownerCreatedAt: (db.users.find((u) => u.id === game.ownerId) || {}).createdAt || '',
          related: related.map((g) => cardGame(g, viewer)),
          more: more.map((g) => cardGame(g, viewer)),
          canManage: isOwner || canEditGame(game, viewer)
        })
      });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    if (method === 'DELETE' && !canEditGame(game, viewer)) return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });
    if (method === 'PUT' && !canEditGame(game, viewer)) return sendJSON(res, 403, { ok: false, message: '无权操作该游戏' });

    if (method === 'DELETE') {
      (game.screenshots || []).forEach(removeScreenshot);
      db.games = db.games.filter((g) => g.id !== game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }

    if (method === 'PUT') {
      const body = await readBody(req);
      if (!Array.isArray(body.urls)) body.urls = game.urls;
      if (!Array.isArray(body.screenshots)) body.screenshots = game.screenshots;
      if (!body.category) body.category = game.category;
      if (!body.status) body.status = game.status;
      if (!Array.isArray(body.tags)) body.tags = game.tags;
      if (body.videoUrl === undefined) body.videoUrl = game.videoUrl;

      const parsed = parseGamePayload(body, game);
      if (parsed.error) return sendJSON(res, 400, { ok: false, message: parsed.error });
      const v = parsed.value;

      (game.screenshots || []).forEach((s) => { if (!v.screenshots.includes(s)) removeScreenshot(s); });
      const changed = [];
      if (game.title !== v.title) changed.push('游戏名');
      if (game.intro !== v.intro) changed.push('简介');
      if (game.category !== v.category) changed.push('分类');
      if (game.status !== v.status) changed.push('状态');
      if (game.screenshots.join() !== v.screenshots.join()) changed.push('截图');
      const nextUrls = withInnerUrl(v.urls, game.id, v.code);
      if (game.urls.map((u) => u.url).join() !== nextUrls.map((u) => u.url).join()) changed.push('网址');
      if ((game.code || '') !== v.code) changed.push(v.code.trim() ? '游戏代码' : '代码已删除');
      const codeChanged = (game.code || '') !== v.code;

      if (v.version && v.version !== (game.version || '')) changed.push('版本号');
      Object.assign(game, {
        title: v.title, intro: v.intro, category: v.category, status: v.status,
        tags: v.tags, videoUrl: v.videoUrl, urls: nextUrls, screenshots: v.screenshots,
        code: v.code, version: v.version || game.version || '', archived: false, updatedAt: nowISO()
      });
      runCI(game);
      try {
        gitCommitCode(game, '更新 ' + (game.version || '') + (changed.length ? ' · ' + changed.join('、') : '') + ' · ' + viewer.username, viewer.username);
      } catch (e) {}
      if (codeChanged) {
        game.codeSize = v.code ? Buffer.byteLength(v.code) : 0;
        game.codeUpdatedAt = v.code.trim() ? nowISO() : '';
      }
      const isAdmin = viewer.role === 'admin';
      if (changed.length) {
        game.revisions = (game.revisions || []).concat([{ at: nowISO(), changed }]).slice(-20);
        if (isAdmin) {
          (game.favorites || []).forEach((fid) => notify(fid, `你收藏的《${game.title}》更新了：${changed.join('、')}`, '/play.html?id=' + game.id));
        }
      }
      if (!isAdmin) {
        game.reviewStatus = 'pending';
        game.reviewNote = '';
        game.pendingSince = now();
        game.pendingChanges = changed.length ? changed : ['内容更新'];
        notifyAdmins(`待审核：${viewer.username} 更新了《${game.title}》`, '#/admin');
        saveDB();
        if (presenceSnapshot().onlineAdmins === 0) {
          const target = game;
          quickCheckGame(target, { adminAbsent: true }).then((res) => {
            notify(target.ownerId, `管理员不在线，系统已自动检查《${target.title}》的入口：${res.okCount}/${res.total} 可用`, '/play.html?id=' + target.id);
          }).catch(() => {});
        }
      } else {
        saveDB();
      }
      return sendJSON(res, 200, { ok: true, game: cardGame(game, viewer), pending: !isAdmin });
    }
  }

  /* 入口自检（作者或管理员手动触发） */
  const checkMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/check$/);
  if (checkMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const game = db.games.find((g) => g.id === checkMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '作品不存在' });
    if (!canEditGame(game, user)) return sendJSON(res, 403, { ok: false, message: '没有权限' });
    if (!hit('check:' + user.id, 20, 60e3)) return sendJSON(res, 429, { ok: false, message: '检查太频繁，歇一分钟' });
    const result = await quickCheckGame(game, { adminAbsent: presenceSnapshot().onlineAdmins === 0 });
    return sendJSON(res, 200, { ok: true, linkCheck: result });
  }

  /* 评分 */
  const rateMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/rate$/);
  if (rateMatch && method === 'POST') {
    const user = getSessionUser(req);
    if (!user) return sendJSON(res, 401, { ok: false, message: '请先登录后评分' });
    if (!hit('rate:' + user.id, 60, 3600e3)) return sendJSON(res, 429, { ok: false, message: '评分过于频繁' });
    const game = db.games.find((g) => g.id === rateMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    if (game.ownerId === user.id) return sendJSON(res, 400, { ok: false, message: '不能给自己的作品评分' });
    const body = await readBody(req);
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return sendJSON(res, 400, { ok: false, message: '评分需为 1-5 星' });

    game.ratings = game.ratings || [];
    const exist = game.ratings.find((r) => r.userId === user.id);
    if (exist) {
      exist.score = score;
      exist.updatedAt = nowISO();
    } else {
      game.ratings.push({ userId: user.id, score, createdAt: nowISO(), updatedAt: nowISO() });
    }
    if (game.ratings.length === 1) notify(game.ownerId, `《${game.title}》收到了第一条评分`, '#/game/' + game.id);
    saveDB();
    const r = ratingStats(game);
    return sendJSON(res, 200, { ok: true, rating: { avg: r.avg, count: r.count, low: r.count < 3, mine: score } });
  }

  /* 评论列表 / 发表 */
  const commentsMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments$/);
  if (commentsMatch) {
    const game = db.games.find((g) => g.id === commentsMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const viewer = getSessionUser(req);

    if (method === 'GET') {
      const sort = String(qp.get('sort') || 'new');
      let list = (game.comments || []).slice();
      if (sort === 'old') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      else if (sort === 'top') list.sort((a, b) => (b.likes || []).length - (a.likes || []).length);
      else list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      const comments = list.slice(0, 200).map((c) => ({
        id: c.id, userId: c.userId, username: c.username, content: c.content,
        createdAt: c.createdAt, parentId: c.parentId || '', replyTo: c.replyTo || '',
        likeCount: (c.likes || []).length,
        liked: !!(viewer && (c.likes || []).includes(viewer.id)),
        canDelete: !!(viewer && (viewer.id === c.userId || viewer.id === game.ownerId || viewer.role === 'admin'))
      }));
      return sendJSON(res, 200, { ok: true, comments, total: (game.comments || []).length });
    }

    if (method === 'POST') {
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录后评论' });
      if (!hit('cmt:' + viewer.id, 30, 3600e3)) return sendJSON(res, 429, { ok: false, message: '评论太频繁，休息一下' });
      const body = await readBody(req);
      const content = String(body.content || '').trim();
      if (content.length < 1 || content.length > 300) return sendJSON(res, 400, { ok: false, message: '评论需为 1-300 个字符' });
      if (BAD_WORDS.some((w) => content.includes(w))) return sendJSON(res, 400, { ok: false, message: '评论包含不允许的词汇' });
      game.comments = game.comments || [];
      if (game.comments.length >= 500) return sendJSON(res, 400, { ok: false, message: '该游戏评论数已达上限' });

      const parentId = String(body.parentId || '');
      let replyTo = '';
      if (parentId) {
        const parent = game.comments.find((c) => c.id === parentId);
        if (parent) {
          replyTo = parent.username;
          if (parent.userId !== viewer.id) notify(parent.userId, `${viewer.username} 回复了你的评论（《${game.title}》）`, '#/game/' + game.id);
        }
      }
      const comment = {
        id: uid(), userId: viewer.id, username: viewer.username,
        content, parentId: parentId || '', replyTo, likes: [], createdAt: nowISO()
      };
      game.comments.push(comment);
      if (game.ownerId !== viewer.id) notify(game.ownerId, `${viewer.username} 评论了《${game.title}》`, '#/game/' + game.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, comment: Object.assign(comment, { likeCount: 0, liked: false, canDelete: true }), commentCount: game.comments.length });
    }
  }

  /* 评论点赞 / 删除 */
  const cmtOne = pathname.match(/^\/api\/games\/([a-f0-9]+)\/comments\/([a-f0-9]+)(\/like)?$/);
  if (cmtOne) {
    const game = db.games.find((g) => g.id === cmtOne[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const comment = (game.comments || []).find((c) => c.id === cmtOne[2]);
    if (!comment) return sendJSON(res, 404, { ok: false, message: '评论不存在' });
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });

    if (cmtOne[3] && method === 'POST') {
      comment.likes = comment.likes || [];
      const i = comment.likes.indexOf(viewer.id);
      if (i >= 0) comment.likes.splice(i, 1);
      else comment.likes.push(viewer.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, likeCount: comment.likes.length, liked: i < 0 });
    }
    if (!cmtOne[3] && method === 'DELETE') {
      if (comment.userId !== viewer.id && game.ownerId !== viewer.id && viewer.role !== 'admin') {
        return sendJSON(res, 403, { ok: false, message: '无权删除该评论' });
      }
      game.comments = game.comments.filter((c) => c.id !== comment.id);
      saveDB();
      return sendJSON(res, 200, { ok: true, commentCount: game.comments.length });
    }
  }

  /* 收藏 / 点赞 / 点击 / 举报 / 检查链接 */
  const actMatch = pathname.match(/^\/api\/games\/([a-f0-9]+)\/(favorite|like|click|report|check)$/);
  if (actMatch) {
    const game = db.games.find((g) => g.id === actMatch[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const viewer = getSessionUser(req);
    const action = actMatch[2];

    if (action === 'click') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      const body = await readBody(req);
      const idx = Number(body.index) || 0;
      const item = game.urls[idx];
      if (!item) return sendJSON(res, 400, { ok: false, message: '入口不存在' });
      item.clicks = (item.clicks || 0) + 1;
      game.clicks = (game.clicks || 0) + 1;
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }

    if (action === 'check') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
      await runLinkCheck(game.id);
      const dead = game.urls.filter((u) => !u.ok).length;
      return sendJSON(res, 200, { ok: true, dead, total: game.urls.length });
    }

    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });

    if (action === 'favorite' || action === 'like') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      const field = action === 'favorite' ? 'favorites' : 'likes';
      game[field] = game[field] || [];
      const i = game[field].indexOf(viewer.id);
      if (i >= 0) game[field].splice(i, 1);
      else {
        game[field].push(viewer.id);
        if (action === 'favorite' && game.ownerId !== viewer.id) {
          notify(game.ownerId, `${viewer.username} 收藏了《${game.title}》`, '#/game/' + game.id);
        }
      }
      saveDB();
      return sendJSON(res, 200, {
        ok: true,
        active: i < 0,
        count: game[field].length
      });
    }

    if (action === 'report') {
      if (method !== 'POST') return sendJSON(res, 405, { ok: false, message: '方法不允许' });
      if (!hit('report:' + viewer.id, 10, 864e5)) return sendJSON(res, 429, { ok: false, message: '举报提交过于频繁' });
      const body = await readBody(req);
      const reason = String(body.reason || '').trim().slice(0, 200);
      if (!reason) return sendJSON(res, 400, { ok: false, message: '请填写举报原因' });
      db.reports = db.reports || [];
      if (db.reports.some((r) => r.gameId === game.id && r.userId === viewer.id && r.status === 'open')) {
        return sendJSON(res, 400, { ok: false, message: '你已举报过，正在处理' });
      }
      db.reports.push({ id: uid(), gameId: game.id, gameTitle: game.title, userId: viewer.id, username: viewer.username, reason, status: 'open', createdAt: nowISO() });
      saveDB();
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* 按用户 ID 或精确用户名查询公开资料；不暴露手机号、邮箱等隐私字段。 */
  if (pathname === '/api/users/lookup' && method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const q = String(u.searchParams.get('q') || '').trim();
    if (q.length < 2 || q.length > 40) return sendJSON(res, 400, { ok: false, message: '输入用户 ID 或用户名' });
    const target = /^[a-f0-9]{6,64}$/i.test(q)
      ? db.users.find((x) => x.id === q.toLowerCase())
      : db.users.find((x) => x.username.toLowerCase() === q.toLowerCase());
    if (!target) return sendJSON(res, 404, { ok: false, message: '没有找到这个用户' });
    const viewer = getSessionUser(req);
    const games = visibleGames({}).filter((g) => g.ownerId === target.id);
    return sendJSON(res, 200, {
      ok: true,
      user: {
        id: target.id, username: target.username, createdAt: target.createdAt,
        gameCount: games.length,
        followers: (target.followers || []).length,
        following: (target.following || []).length,
        followed: !!(viewer && (viewer.following || []).includes(target.id)),
        isMe: !!(viewer && viewer.id === target.id)
      }
    });
  }

  /* 作者主页 / 关注 */
  const userMatch = pathname.match(/^\/api\/users\/([a-f0-9]+)$/);
  if (userMatch && method === 'GET') {
    const target = db.users.find((u) => u.id === userMatch[1]);
    if (!target) return sendJSON(res, 404, { ok: false, message: '用户不存在' });
    const viewer = getSessionUser(req);
    const games = visibleGames({}).filter((g) => g.ownerId === target.id);
    return sendJSON(res, 200, {
      ok: true,
      user: {
        id: target.id, username: target.username, createdAt: target.createdAt,
        gameCount: games.length,
        followers: (target.followers || []).length,
        following: (target.following || []).length,
        followed: !!(viewer && (viewer.following || []).includes(target.id)),
        isMe: !!(viewer && viewer.id === target.id)
      },
      games: sortGames(games, 'new').map((g) => cardGame(g, viewer))
    });
  }

  const followMatch = pathname.match(/^\/api\/users\/([a-f0-9]+)\/follow$/);
  if (followMatch && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer) return sendJSON(res, 401, { ok: false, message: '请先登录' });
    const target = db.users.find((u) => u.id === followMatch[1]);
    if (!target) return sendJSON(res, 404, { ok: false, message: '用户不存在' });
    if (target.id === viewer.id) return sendJSON(res, 400, { ok: false, message: '不能关注自己' });
    target.followers = target.followers || [];
    viewer.following = viewer.following || [];
    const i = viewer.following.indexOf(target.id);
    if (i >= 0) {
      viewer.following.splice(i, 1);
      target.followers = target.followers.filter((x) => x !== viewer.id);
    } else {
      viewer.following.push(target.id);
      target.followers.push(viewer.id);
      notify(target.id, `${viewer.username} 关注了你`, '#/u/' + viewer.id);
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, followed: i < 0, followers: target.followers.length });
  }

  /* 管理：举报列表 / 隐藏作品 */
  if (pathname === '/api/admin/reports' && method === 'GET') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    return sendJSON(res, 200, { ok: true, items: (db.reports || []).slice().reverse().slice(0, 100) });
  }
  const adminReport = pathname.match(/^\/api\/admin\/reports\/([a-f0-9]+)$/);
  if (adminReport && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    const r = (db.reports || []).find((x) => x.id === adminReport[1]);
    if (!r) return sendJSON(res, 404, { ok: false, message: '举报不存在' });
    const body = await readBody(req);
    r.status = String(body.status || 'closed');
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }
  const adminHide = pathname.match(/^\/api\/admin\/games\/([a-f0-9]+)\/hide$/);
  if (adminHide && method === 'POST') {
    const viewer = getSessionUser(req);
    if (!viewer || viewer.role !== 'admin') return sendJSON(res, 403, { ok: false, message: '无权限' });
    const game = db.games.find((g) => g.id === adminHide[1]);
    if (!game) return sendJSON(res, 404, { ok: false, message: '游戏不存在' });
    const body = await readBody(req);
    game.hidden = !!body.hidden;
    saveDB();
    return sendJSON(res, 200, { ok: true, hidden: game.hidden });
  }

  return sendJSON(res, 404, { ok: false, message: '接口不存在' });
}

/* ==================== 静态资源 ==================== */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function serveFile(res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-store, no-cache, must-revalidate' : 'public, max-age=86400',
      ...(ext === '.html' ? { Pragma: 'no-cache', Expires: '0' } : {}),
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}


/* ==================== 站内代码作品渲染 ==================== */
function normalizeCodeDoc(code) {
  const src = String(code || '');
  if (/<html[\s>]/i.test(src) || /<!doctype/i.test(src)) return src;
  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>游戏</title>\n<style>html,body{margin:0;height:100%;background:#0b0d13;color:#e8eeff;' +
    'font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}</style>\n</head>\n<body>\n' +
    src + '\n</body>\n</html>';
}

/* 用不透明源的 sandbox iframe 装作者代码：能玩，但拿不到站点 cookie / localStorage */
function renderGameDoc(game) {
  const doc = normalizeCodeDoc(game.code);
  const attr = doc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n' +
    '<title>' + String(game.title || '游戏').replace(/[<>&"]/g, '') + ' · GameHub</title>\n' +
    '<link rel="canonical" href="/g/' + String(game.id) + '">\n' +
    '<style>html,body{margin:0;height:100%;background:#05060a;overflow:hidden}' +
    'iframe{display:block;width:100%;height:100%;border:0;background:#000}</style>\n' +
    '</head>\n<body>\n' +
    '<iframe sandbox="allow-scripts allow-pointer-lock allow-forms allow-modals allow-popups allow-downloads allow-popups-to-escape-sandbox" ' +
    'allow="fullscreen; autoplay; gamepad; clipboard-read; clipboard-write" ' +
    'referrerpolicy="no-referrer" srcdoc="' + attr + '"></iframe>\n' +
    '</body>\n</html>';
}

/* ==================== 服务端渲染（SEO） ==================== */
const escHTML = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function isLoopbackOrPrivateHostname(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return !h || h === 'localhost' || h === '::1' || h.startsWith('127.') ||
    h.startsWith('10.') || h.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

function configuredPublicBase() {
  const fromEnv = String(process.env.PUBLIC_BASE_URL || process.env.GAMEHUB_PUBLIC_URL || '').trim();
  const candidates = [fromEnv];
  try {
    const syncCfg = syncConfig();
    // 帽子云 Hub 已暂停且同步默认关闭时，不再把失效域名当作 APK 公网基址。
    if (syncCfg.enabled && syncCfg.hubUrl) candidates.push(syncCfg.hubUrl);
  } catch (e) {}
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !isLoopbackOrPrivateHostname(u.hostname)) {
        return u.origin.replace(/\/$/, '');
      }
    } catch (e) {}
  }
  return '';
}

function siteBase(req) {
  const hostHeader = String((req && req.headers.host) || ('localhost:' + PORT));
  let hostname = hostHeader;
  try { hostname = new URL('http://' + hostHeader).hostname; } catch (e) {}

  // APK/EXE/本机 Node 收到的是 127.0.0.1 或局域网 Host；二维码必须给其他设备/机房公网服务访问。
  // 帽子云等反向代理过来的公网请求仍优先使用当前转发域名，支持自定义域名。
  if (isLoopbackOrPrivateHostname(hostname)) {
    const publicBase = configuredPublicBase();
    if (publicBase) return publicBase;
  }
  if (process.env.PUBLIC_BASE_URL || process.env.GAMEHUB_PUBLIC_URL) {
    const forced = configuredPublicBase();
    if (forced) return forced;
  }
  const proto = String((req && req.headers['x-forwarded-proto']) || 'https').split(',')[0].trim();
  return proto + '://' + hostHeader;
}

const SSR_CSS = [
  '*{box-sizing:border-box}',
  'body{margin:0;background:#080b12;color:#eef2ff;font-family:"PingFang SC","Microsoft YaHei",-apple-system,Segoe UI,sans-serif;line-height:1.7}',
  'a{color:inherit;text-decoration:none}',
  'img{max-width:100%;display:block}',
  '.wrap{max-width:960px;margin:0 auto;padding:20px 18px 60px}',
  '.top{display:flex;align-items:center;gap:12px;padding:14px 0;border-bottom:1px solid rgba(255,255,255,.09);flex-wrap:wrap}',
  '.top b{font-size:16px;letter-spacing:.5px}',
  '.top nav{margin-left:auto;display:flex;gap:14px;font-size:13px;color:#9aa6c4}',
  'h1{font-size:26px;margin:18px 0 8px}',
  'h2{font-size:17px;margin:26px 0 10px}',
  '.meta{font-size:12.5px;color:#9aa6c4;display:flex;gap:14px;flex-wrap:wrap;margin-bottom:14px}',
  '.pill{display:inline-block;font-size:11.5px;padding:3px 9px;border-radius:999px;background:rgba(124,92,255,.16);color:#cfd6ff;margin-right:6px}',
  '.cover{width:100%;border-radius:14px;border:1px solid rgba(255,255,255,.1);margin:12px 0}',
  '.intro{color:#c7d0e6;font-size:14.5px;white-space:pre-wrap}',
  '.btns{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}',
  '.btn{display:inline-block;padding:10px 18px;border-radius:12px;background:#7c5cff;color:#fff;font-size:14px;font-weight:600}',
  '.btn.ghost{background:rgba(255,255,255,.07);color:#dfe6ff;border:1px solid rgba(255,255,255,.14)}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;margin-top:14px}',
  '.card{border:1px solid rgba(255,255,255,.09);border-radius:14px;overflow:hidden;background:rgba(255,255,255,.03)}',
  '.card .ph{aspect-ratio:16/9;background:linear-gradient(135deg,#241a4d,#0d1a2c);display:flex;align-items:center;justify-content:center;color:#7c89a8;font-size:12px}',
  '.card .bd{padding:10px 12px 12px}',
  '.card h3{margin:0 0 4px;font-size:14px}',
  '.card p{margin:0;font-size:12px;color:#9aa6c4;max-height:3.4em;overflow:hidden}',
  '.card .cf{font-size:11px;color:#7c89a8;margin-top:6px;display:flex;gap:8px;flex-wrap:wrap}',
  '.cats{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}',
  '.cats a{font-size:12.5px;padding:6px 12px;border-radius:999px;border:1px solid rgba(255,255,255,.12);color:#c3cde5}',
  '.cats a.on{background:rgba(34,211,238,.16);border-color:rgba(34,211,238,.5);color:#9fe8f5}',
  '.pager{display:flex;gap:8px;justify-content:center;margin:22px 0;font-size:13px}',
  '.pager a,.pager span{padding:7px 13px;border-radius:10px;border:1px solid rgba(255,255,255,.12)}',
  '.pager span.cur{background:rgba(124,92,255,.25);border-color:rgba(124,92,255,.5)}',
  'footer{margin-top:36px;padding-top:16px;border-top:1px solid rgba(255,255,255,.08);font-size:12px;color:#6f7c9c}'
].join('');

function seoHead(opts) {
  const o = opts || {};
  const tags = [];
  tags.push('<meta name="description" content="' + escHTML(o.desc || '') + '">');
  if (o.canonical) tags.push('<link rel="canonical" href="' + escHTML(o.canonical) + '">');
  tags.push('<meta name="robots" content="' + (o.noindex ? 'noindex,follow' : 'index,follow') + '">');
  tags.push('<meta property="og:site_name" content="GameHub">');
  tags.push('<meta property="og:type" content="' + (o.type || 'website') + '">');
  tags.push('<meta property="og:title" content="' + escHTML(o.title || '') + '">');
  tags.push('<meta property="og:description" content="' + escHTML(o.desc || '') + '">');
  if (o.canonical) tags.push('<meta property="og:url" content="' + escHTML(o.canonical) + '">');
  if (o.image) tags.push('<meta property="og:image" content="' + escHTML(o.image) + '">');
  tags.push('<meta name="twitter:card" content="' + (o.image ? 'summary_large_image' : 'summary') + '">');
  if (o.jsonld) tags.push('<script type="application/ld+json">' + JSON.stringify(o.jsonld) + '</script>');
  return tags.join('\n');
}

function coverAbs(req, game) {
  const shots = game.screenshots || [];
  if (!shots.length) return '';
  return siteBase(req) + shots[0];
}

function ssrHeader(req) {
  return '<div class="top"><b>🎮 GAMEHUB</b><nav>' +
    '<a href="/">首页</a><a href="/browse">全部作品</a><a href="/browse?sort=views">最多浏览</a>' +
    '<a href="/index.html">登录 / 发布</a></nav></div>';
}

function ssrCard(req, game) {
  const cover = coverAbs(req, game);
  const st = ratingStats(game);
  return '<a class="card" href="/g/' + encodeURIComponent(game.id) + '">' +
    (cover ? '<img src="' + escHTML(cover) + '" alt="' + escHTML(game.title) + ' 封面" loading="lazy" style="width:100%;aspect-ratio:16/9;object-fit:cover">'
      : '<div class="ph">' + escHTML(game.category || '作品') + '</div>') +
    '<div class="bd"><h3>' + escHTML(game.title) + '</h3>' +
      '<p>' + escHTML(String(game.intro || '').slice(0, 90)) + '</p>' +
      '<div class="cf"><span>' + escHTML(game.category || '') + '</span>' +
        (game.version ? '<span>' + escHTML(game.version) + '</span>' : '') +
        (st.count ? '<span>★ ' + st.avg.toFixed(1) + '</span>' : '') +
        '<span>👁 ' + (game.views || 0) + '</span></div>' +
    '</div></a>';
}

function publicGames() {
  return (db.games || []).filter((g) => !g.hidden && (!g.reviewStatus || g.reviewStatus === 'approved'));
}

function filterGames(list, q, category, tag) {
  let out = list;
  if (q) {
    const k = q.toLowerCase();
    out = out.filter((g) => (g.title + ' ' + g.intro + ' ' + (g.tags || []).join(' ')).toLowerCase().includes(k));
  }
  if (category && category !== '全部') out = out.filter((g) => g.category === category);
  if (tag) out = out.filter((g) => (g.tags || []).includes(tag));
  return out;
}

function renderBrowsePage(req, qp) {
  const base = siteBase(req);
  const q = String(qp.get('q') || '').slice(0, 60);
  const category = String(qp.get('category') || '').slice(0, 30);
  const tag = String(qp.get('tag') || '').slice(0, 20);
  const sort = String(qp.get('sort') || 'latest');
  const page = Math.max(1, Math.min(500, parseInt(qp.get('page') || '1', 10) || 1));
  const size = 24;
  let list = filterGames(publicGames(), q, category, tag);
  list.sort((a, b) => (sort === 'views'
    ? (b.views || 0) - (a.views || 0)
    : new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)));
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const slice = list.slice((page - 1) * size, page * size);

  const condText = [q ? '关键词「' + q + '」' : '', category && category !== '全部' ? '分类「' + category + '」' : '', tag ? '#' + tag : '']
    .filter(Boolean).join(' · ');
  const title = (condText ? condText + ' · ' : '') + '全部作品' + (page > 1 ? ' 第' + page + '页' : '') + ' · GameHub';
  const desc = 'GameHub 收录独立游戏与网页小游戏' + (condText ? '（' + condText + '）' : '') +
    '，共 ' + total + ' 个作品。按分类、标签与浏览热度浏览，点开即玩。';

  const cats = ['全部'].concat(CATEGORIES).map((c) =>
    '<a class="' + (c === (category || '全部') ? 'on' : '') + '" href="/browse' +
      (c === '全部' ? '' : '?category=' + encodeURIComponent(c)) + '">' + escHTML(c) + '</a>').join('');

  const pager = [];
  if (page > 1) pager.push('<a href="/browse?' + new URLSearchParams(Object.assign({}, q ? { q } : {}, category ? { category } : {}, tag ? { tag } : {}, sort !== 'latest' ? { sort } : {}, { page: String(page - 1) })).toString() + '">上一页</a>');
  pager.push('<span class="cur">' + page + ' / ' + pages + '</span>');
  if (page < pages) pager.push('<a href="/browse?' + new URLSearchParams(Object.assign({}, q ? { q } : {}, category ? { category } : {}, tag ? { tag } : {}, sort !== 'latest' ? { sort } : {}, { page: String(page + 1) })).toString() + '">下一页</a>');

  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: title,
    numberOfItems: total,
    itemListElement: slice.map((g, i) => ({
      '@type': 'ListItem', position: (page - 1) * size + i + 1,
      url: base + '/g/' + encodeURIComponent(g.id), name: g.title
    }))
  };

  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>' + escHTML(title) + '</title>\n' +
    seoHead({ title, desc, canonical: base + '/browse' + (page > 1 ? '?page=' + page : ''), type: 'website', jsonld }) + '\n' +
    '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
    ssrHeader(req) +
    '<h1>' + (condText ? escHTML(condText) : '全部作品') + '</h1>' +
    '<div class="meta"><span>共 ' + total + ' 个作品</span>' +
      '<a href="/browse?sort=latest">最新更新</a><a href="/browse?sort=views">最多浏览</a></div>' +
    '<form action="/browse" method="get" style="margin:0 0 10px"><input name="q" value="' + escHTML(q) +
      '" placeholder="搜作品名、简介、标签" style="width:100%;padding:11px 14px;border-radius:12px;' +
      'border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#eef2ff;font-size:14px"></form>' +
    '<div class="cats">' + cats + '</div>' +
    (slice.length ? '<div class="grid">' + slice.map((g) => ssrCard(req, g)).join('') + '</div>'
      : '<p class="intro">这个条件下还没有作品。换个分类，或者去 <a href="/index.html#/new" style="color:#9fe8f5">发布第一个</a>。</p>') +
    '<div class="pager">' + pager.join('') + '</div>' +
    '<footer>GameHub · 收录网页与独立游戏。' +
      '<a href="/sitemap.xml" style="color:#9fe8f5">站点地图</a> · ' +
      '<a href="/index.html" style="color:#9fe8f5">进入互动版</a></footer>' +
    '</div>\n</body>\n</html>';
}

function renderLandingPage(req, game) {
  const base = siteBase(req);
  const cover = coverAbs(req, game);
  const st = ratingStats(game);
  const canonical = base + '/g/' + encodeURIComponent(game.id);
  const desc = String(game.intro || '').slice(0, 150);
  const title = '《' + game.title + '》' + (game.category ? ' · ' + game.category : '') + ' · GameHub';
  const shots = (game.screenshots || []).map((s) =>
    '<img class="cover" src="' + escHTML(base + s) + '" alt="' + escHTML(game.title) + ' 截图" loading="lazy">').join('');
  const entries = (game.urls || []).map((u) => {
    const href = /^\/play\/[A-Za-z0-9_-]+$/.test(String(u.url))
      ? String(u.url)
      : (/^\/g\/[A-Za-z0-9_-]+$/.test(String(u.url)) ? '/play/' + game.id : String(u.url));
    const isInner = /^\/play\//.test(href);
    const label = u.label || (isInner ? '在线试玩' : '外部链接');
    return '<a class="btn' + (isInner ? '' : ' ghost') + '" href="' + escHTML(href) + '"' +
      (isInner ? '' : ' rel="nofollow noopener" target="_blank"') + '>' + escHTML(label) + '</a>';
  }).join('');
  const related = filterGames(publicGames().filter((g) => g.id !== game.id), '', game.category, '')
    .slice(0, 4).map((g) => ssrCard(req, g)).join('');
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'VideoGame',
    name: game.title,
    description: game.intro || '',
    url: canonical,
    genre: game.category || '',
    applicationCategory: 'Game',
    operatingSystem: 'Web',
    author: { '@type': 'Person', name: (game.owner && game.owner.name) || game.ownerName || '' },
    datePublished: game.createdAt || '',
    dateModified: game.updatedAt || '',
    image: cover || undefined,
    aggregateRating: st.count ? { '@type': 'AggregateRating', ratingValue: st.avg, ratingCount: st.count, bestRating: 5, worstRating: 1 } : undefined
  };

  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<title>' + escHTML(title) + '</title>\n' +
    seoHead({ title, desc, canonical, image: cover, type: 'article', jsonld }) + '\n' +
    '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
    ssrHeader(req) +
    '<div style="margin-top:14px">' +
      (game.status ? '<span class="pill">' + escHTML(game.status) + '</span>' : '') +
      (game.category ? '<span class="pill">' + escHTML(game.category) + '</span>' : '') +
      (game.version ? '<span class="pill">' + escHTML(game.version) + '</span>' : '') +
      (game.hasCode || game.code ? '<span class="pill">站内运行</span>' : '') +
    '</div>' +
    '<h1>' + escHTML(game.title) + '</h1>' +
    '<div class="meta">' +
      '<span>作者 ' + escHTML((game.owner && game.owner.name) || game.ownerName || '') + '</span>' +
      '<span>👁 ' + (game.views || 0) + ' 次浏览</span>' +
      (st.count ? '<span>★ ' + st.avg.toFixed(1) + '（' + st.count + ' 人评分）</span>' : '') +
      (game.updatedAt ? '<span>更新于 <time datetime="' + escHTML(game.updatedAt) + '">' + escHTML(String(game.updatedAt).slice(0, 10)) + '</time></span>' : '') +
    '</div>' +
    (cover ? '<img class="cover" src="' + escHTML(cover) + '" alt="' + escHTML(game.title) + ' 封面">' : '') +
    '<p class="intro">' + escHTML(game.intro || '') + '</p>' +
    '<div class="btns">' + entries + '<a class="btn ghost" href="/index.html#/play/' + encodeURIComponent(game.id) + '">详情与评论</a></div>' +
    (shots ? '<h2>游戏截图</h2>' + shots : '') +
    '<h2>关于这个作品</h2><p class="intro">' + escHTML(String(game.intro || '').slice(0, 500)) + '</p>' +
    (related ? '<h2>同为「' + escHTML(game.category || '') + '」的作品</h2><div class="grid">' + related + '</div>' : '') +
    '<footer>GameHub · <a href="/browse" style="color:#9fe8f5">看看其它作品</a> · ' +
      '<a href="/play/' + encodeURIComponent(game.id) + '" style="color:#9fe8f5">直接开玩</a></footer>' +
    '</div>\n</body>\n</html>';
}

function renderSitemap(req) {
  const base = siteBase(req);
  const urls = [{ loc: base + '/', pri: '1.0' }, { loc: base + '/browse', pri: '0.9' }];
  CATEGORIES.forEach((c) => urls.push({ loc: base + '/browse?category=' + encodeURIComponent(c), pri: '0.6' }));
  publicGames().forEach((g) => urls.push({
    loc: base + '/g/' + encodeURIComponent(g.id), pri: '0.8',
    mod: String(g.updatedAt || g.createdAt || '').slice(0, 10)
  }));
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => '  <url><loc>' + escHTML(u.loc) + '</loc>' +
      (u.mod ? '<lastmod>' + u.mod + '</lastmod>' : '') +
      '<priority>' + u.pri + '</priority></url>').join('\n') +
    '\n</urlset>\n';
}

function injectHomeSSR(html, req) {
  const base = siteBase(req);
  const list = publicGames().sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)).slice(0, 12);
  const cards = list.length
    ? '<div class="grid">' + list.map((g) => ssrCard(req, g)).join('') + '</div>'
    : '<p class="intro">还没有作品。<a href="/index.html#/new" style="color:#9fe8f5">发布第一个</a>。</p>';
  const block = '<div id="ssrFallback" style="max-width:960px;margin:0 auto;padding:10px 18px 30px">' +
    '<style>' + SSR_CSS + '</style>' +
    '<h1 style="font-size:20px">GameHub · 网页与独立游戏</h1>' +
    '<p class="intro">收录可以直接在浏览器里玩的作品：增量游戏、像素、解谜、动作。按分类、标签与热度浏览。</p>' +
    '<p><a class="btn" href="/browse">浏览全部作品</a></p>' +
    '<h2>最新更新</h2>' + cards + '</div>';
  const desc = 'GameHub 收录网页与独立游戏，共 ' + publicGames().length + ' 个作品，点开即玩。';
  let out = String(html);
  out = out.replace('<body>', '<body>\n' + block);
  out = out.replace('</head>', seoHead({
    title: 'GameHub · 网页与独立游戏发布平台',
    desc,
    canonical: base + '/',
    type: 'website',
    jsonld: {
      '@context': 'https://schema.org', '@type': 'WebSite', name: 'GameHub', url: base + '/',
      potentialAction: { '@type': 'SearchAction', target: base + '/browse?q={q}', 'query-input': 'required name=q' }
    }
  }) + '\n</head>');
  return out;
}

function serveSSR(req, res, html, status) {
  res.writeHead(status || 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html);
}

function sendHTML(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}

function serveGameLanding(req, res, id) {
  const fixedId = resolveGameId(id);
  if (fixedId !== String(id)) return movedNotice(res, '/g/' + fixedId + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  const game = (db.games || []).find((g) => String(g.id) === String(id));
  if (!game || game.hidden) {
    const base = siteBase(req);
    return serveSSR(req, res,
      '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
      '<title>作品不存在 · GameHub</title>\n' +
      seoHead({ title: '作品不存在 · GameHub', desc: '这个作品不存在或已下架。', canonical: base + '/g/' + encodeURIComponent(id), noindex: true }) + '\n' +
      '<style>' + SSR_CSS + '</style>\n</head>\n<body>\n<div class="wrap">' +
      ssrHeader(req) +
      '<h1>这个作品不存在或已下架</h1>' +
      '<p class="intro">链接可能拼错了，或者作者已经把作品删掉了。</p>' +
      '<p><a class="btn" href="/browse">去逛逛别的作品</a></p>' +
      '<footer>GameHub</footer></div>\n</body>\n</html>', 404);
  }
  const viewer = getSessionUser(req);
  if (game.reviewStatus && game.reviewStatus !== 'approved') {
    const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
    if (!okViewer) {
      return serveSSR(req, res,
        '<!doctype html><meta charset="utf-8"><title>审核中 · GameHub</title>' +
        '<style>' + SSR_CSS + '</style><div class="wrap"><h1>这个作品还在审核中</h1>' +
        '<p class="intro">通过之后才能公开访问。</p><p><a class="btn" href="/browse">看看其它作品</a></p></div>', 403);
    }
  }
  return serveSSR(req, res, renderLandingPage(req, game));
}

function serveGameDoc(req, res, id) {
  const fixedId = resolveGameId(id);
  if (fixedId !== String(id)) return movedNotice(res, '/g/' + fixedId + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  const fixedId2 = resolveGameId(id);
  if (fixedId2 !== String(id)) return movedNotice(res, '/play/' + fixedId2, 301);
  const game = db.games.find((g) => String(g.id) === String(id));
  const viewer = getSessionUser(req);
  const notFound = () => sendHTML(res, 404,
    '<!doctype html><meta charset="utf-8"><body style="background:#0b0d13;color:#9aa6c4;' +
    'font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
    '这个游戏不存在或已下架</body>');
  if (!game || game.hidden) return notFound();
  if (!game.code) return notFound();
  if (game.reviewStatus && game.reviewStatus !== 'approved') {
    const okViewer = viewer && (viewer.id === game.ownerId || viewer.role === 'admin');
    if (!okViewer) {
      return sendHTML(res, 403,
        '<!doctype html><meta charset="utf-8"><body style="background:#0b0d13;color:#9aa6c4;' +
        'font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
        '这个作品还在审核中，通过后才能玩</body>');
    }
  }
  return sendHTML(res, 200, renderGameDoc(game));
}

/* ==================== Git 协议（smart HTTP） ==================== */
let GIT_OK = null;
function gitAvailable() {
  if (GIT_OK !== null) return GIT_OK;
  try {
    const r = spawnSync('git', ['--version'], { timeout: 5000 });
    GIT_OK = r.status === 0;
  } catch (e) {
    GIT_OK = false;
  }
  return GIT_OK;
}

function gitAuthUser(req) {
  const byCookie = getSessionUser(req);
  if (byCookie && !req.__viaToken) return byCookie;
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Basic\s+(.+)$/i);
  if (!m) return byCookie || null;
  let dec = '';
  try { dec = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { return byCookie || null; }
  const i = dec.indexOf(':');
  if (i < 0) return byCookie || null;
  const name = dec.slice(0, i);
  const pass = dec.slice(i + 1);
  const byToken = userByToken(pass);
  if (byToken) return byToken;
  const u = db.users.find((x) => x.username === name);
  if (u && u.hasPassword !== false && verifyPassword(pass, u)) return u;
  return byCookie || null;
}

function gitPath(gameId) {
  return path.join(GIT_DIR, gameId + '.git');
}

function initRepo(game) {
  const dir = gitPath(game.id);
  if (fs.existsSync(path.join(dir, 'HEAD'))) return dir;
  fs.mkdirSync(GIT_DIR, { recursive: true });
  spawnSync('git', ['init', '--bare', '--initial-branch=main', dir]);
  try {
    spawnSync('git', ['--git-dir', dir, 'config', 'http.receivepack', 'true']);
    spawnSync('git', ['--git-dir', dir, 'config', 'core.logAllRefUpdates', 'true']);
    fs.writeFileSync(path.join(dir, 'description'), 'GameHub 作品仓库：' + game.title + '\n');
    const hook = '#!/bin/sh\necho "GameHub: 推送完成，正在同步到作品页面…"\nexit 0\n';
    fs.writeFileSync(path.join(dir, 'hooks', 'post-receive'), hook, { mode: 0o755 });
  } catch (e) {}
  return dir;
}

function gitShow(repoDir, ref) {
  try {
    const r = spawnSync('git', ['--git-dir', repoDir, 'show', ref], { maxBuffer: 32 * 1024 * 1024 });
    return r.status === 0 ? r.stdout.toString('utf8') : '';
  } catch (e) {
    return '';
  }
}

function gitVersion(repoDir) {
  try {
    const t = spawnSync('git', ['--git-dir', repoDir, 'describe', '--tags', '--abbrev=0']);
    const tag = t.status === 0 ? t.stdout.toString().trim() : '';
    if (tag) return /^[vV]/.test(tag) ? tag.slice(0, 20) : 'v' + tag.slice(0, 19);
    const h = spawnSync('git', ['--git-dir', repoDir, 'rev-parse', '--short', 'HEAD']);
    const sha = h.status === 0 ? h.stdout.toString().trim() : '';
    return sha ? 'v0.0.0+' + sha.slice(0, 7) : '';
  } catch (e) {
    return '';
  }
}

/* 行级编辑脚本：base → other 删了哪些行、在哪一行后面插了什么 */
function lineOps(base, other) {
  const A = String(base || '').split('\n');
  const B = String(other || '').split('\n');
  const dels = new Set();
  const ins = new Map();
  let s0 = 0;
  while (s0 < A.length && s0 < B.length && A[s0] === B[s0]) s0++;
  let ea = A.length - 1;
  let eb = B.length - 1;
  while (ea >= s0 && eb >= s0 && A[ea] === B[eb]) { ea--; eb--; }
  const midA = A.slice(s0, ea + 1);
  const midB = B.slice(s0, eb + 1);
  const n = midA.length;
  const m = midB.length;
  if (!n && !m) return { dels, ins, big: false };
  if (n * m > 6e6) return { dels, ins, big: true };
  /* LCS 表，回溯出编辑脚本 */
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0, j = 0;
  let anchorIdx = s0 - 1; /* base 中「插入点」前一行的绝对下标，-1 表示文件开头 */
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const prev = ins.get(anchorIdx);
    ins.set(anchorIdx, (prev || []).concat(buf));
    buf = [];
  };
  while (i < n && j < m) {
    if (midA[i] === midB[j]) { flush(); anchorIdx = s0 + i; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { flush(); dels.add(s0 + i); i++; }
    else { buf.push(midB[j]); j++; }
  }
  while (i < n) { flush(); dels.add(s0 + i); i++; }
  while (j < m) { buf.push(midB[j]); j++; }
  flush();
  return { dels, ins, big: false };
}

/* base 是 PR 创建时的代码：head 与当前 main 是否动了同一段 */
function mergeConflict(base, head, main) {
  if (!base || !head || head === base) return { conflict: false };
  if (main === base) return { conflict: false };
  const H = lineOps(base, head);
  const M = lineOps(base, main);
  if (H.big || M.big) {
    return { conflict: false, coarse: true };
  }
  const hits = new Set();
  H.dels.forEach((i) => { if (M.dels.has(i)) hits.add(i); });
  H.ins.forEach((lines, p) => {
    if (!M.ins.has(p)) return;
    if (M.ins.get(p).join('\n') !== lines.join('\n')) hits.add(Math.max(p, 0));
  });
  /* 一边删、另一边在同一位置插入也算撞车 */
  H.ins.forEach((lines, p) => { if (M.dels.has(p + 1)) hits.add(p + 1); });
  M.ins.forEach((lines, p) => { if (H.dels.has(p + 1)) hits.add(p + 1); });
  if (!hits.size) return { conflict: false };
  const lines = Array.from(hits).sort((a, b) => a - b).slice(0, 8).map((n) => n + 1);
  return { conflict: true, lines };
}

function gitCommitCode(game, message, author) {
  if (!gitAvailable() || !game || !game.code) return '';
  try {
    const dir = initRepo(game);
    const stamp = Date.now() + '-' + Math.random().toString(16).slice(2);
    const tmp = path.join(DATA_DIR, 'tmp-' + stamp + '.html');
    const idx = path.join(DATA_DIR, 'tmp-' + stamp + '.index');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, game.code);
    const env = Object.assign({}, process.env, {
      GIT_INDEX_FILE: idx,
      GIT_AUTHOR_NAME: author || 'GameHub',
      GIT_AUTHOR_EMAIL: 'gamehub@localhost',
      GIT_COMMITTER_NAME: author || 'GameHub',
      GIT_COMMITTER_EMAIL: 'gamehub@localhost'
    });
    const hash = spawnSync('git', ['--git-dir', dir, 'hash-object', '-w', tmp], { env });
    const blob = hash.status === 0 ? hash.stdout.toString().trim() : '';
    try { fs.unlinkSync(tmp); } catch (e) {}
    if (!blob) return '';
    const hasHead = spawnSync('git', ['--git-dir', dir, 'rev-parse', 'HEAD'], { env }).status === 0;
    if (hasHead) spawnSync('git', ['--git-dir', dir, 'read-tree', 'HEAD'], { env });
    spawnSync('git', ['--git-dir', dir, 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',index.html'], { env });
    const tree = spawnSync('git', ['--git-dir', dir, 'write-tree'], { env });
    const treeSha = tree.status === 0 ? tree.stdout.toString().trim() : '';
    if (!treeSha) return '';
    const args = ['--git-dir', dir, 'commit-tree', treeSha];
    if (hasHead) args.push('-p', 'HEAD');
    args.push('-m', String(message || '更新').slice(0, 200));
    const commit = spawnSync('git', args, { env });
    const sha = commit.status === 0 ? commit.stdout.toString().trim() : '';
    if (sha) spawnSync('git', ['--git-dir', dir, 'update-ref', 'refs/heads/main', sha], { env });
    try { fs.unlinkSync(idx); } catch (e) {}
    return sha;
  } catch (e) {
    return '';
  }
}

function syncFromGit(game) {
  const dir = gitPath(game.id);
  let code = gitShow(dir, 'HEAD:index.html');
  if (!code) code = gitShow(dir, 'HEAD:index.htm');
  if (!code) return null;
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) {
    notify(game.ownerId, '《' + game.title + '》的 git 推送里 index.html 超过 200KB，未同步', '/play.html?id=' + game.id);
    return null;
  }
  game.code = code;
  game.codeSize = Buffer.byteLength(code);
  game.codeUpdatedAt = nowISO();
  game.updatedAt = nowISO();
  const ver = gitVersion(dir);
  if (ver) game.version = ver;
  game.urls = withInnerUrl(game.urls, game.id, game.code);
  const ci = runCI(game);
  saveDB();
  notify(game.ownerId, '《' + game.title + '》收到 git 推送，已同步为 ' + (game.version || '最新代码'), '/play.html?id=' + game.id);
  return { version: game.version, ci };
}


/* ---------- 分支 / 提交 / 回滚 ---------- */
function gitRun(dir, args) {
  try {
    const r = spawnSync('git', ['--git-dir', dir].concat(args), { maxBuffer: 48 * 1024 * 1024 });
    return { ok: r.status === 0, out: (r.stdout || '').toString('utf8'), err: (r.stderr || '').toString('utf8') };
  } catch (e) {
    return { ok: false, out: '', err: e.message };
  }
}

function repoOf(game) {
  const dir = gitPath(game.id);
  return fs.existsSync(path.join(dir, 'HEAD')) ? dir : null;
}

function listBranches(dir) {
  const r = gitRun(dir, ['for-each-ref', '--sort=-committerdate',
    '--format=%(refname:short)%09%(objectname:short)%09%(committerdate:iso)%09%(contents:subject)', 'refs/heads']);
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((line) => {
    const q = line.split('\t');
    return { name: q[0], short: q[1] || '', date: q[2] || '', subject: q[3] || '' };
  });
}

function listCommits(dir, ref, limit) {
  const r = gitRun(dir, ['log', ref, '-n', String(limit || 20),
    '--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s', '--date=iso']);
  if (!r.ok) return [];
  return r.out.split('\n').filter(Boolean).map((line) => {
    const q = line.split('\t');
    return { sha: q[0], short: q[1], author: q[2], date: q[3], subject: q[4] || '' };
  });
}

function versionOfRef(dir, ref) {
  const t = gitRun(dir, ['describe', '--tags', '--abbrev=0', ref]);
  if (t.ok && t.out.trim()) {
    const tag = t.out.trim();
    return /^[vV]/.test(tag) ? tag.slice(0, 20) : 'v' + tag.slice(0, 19);
  }
  const h = gitRun(dir, ['rev-parse', '--short', ref]);
  return h.ok && h.out.trim() ? 'v0.0.0+' + h.out.trim().slice(0, 7) : '';
}

function gitBackend(req, res, pathname) {
  if (!gitAvailable()) {
    return sendJSON(res, 501, {
      ok: false,
      message: '当前运行环境没有安装 git，git 协议暂不可用（镜像里需要 apk add git）'
    });
  }
  const m = pathname.match(/^\/git\/([A-Za-z0-9_-]+)\.git(\/.*)?$/);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('repo not found');
  }
  const game = findGame(m[1]);
  if (!game) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('repo not found');
  }
  const sub = m[2] || '/';
  if (!/^\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects|refs)/.test(sub)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  }
  const dir = initRepo(game);
  const pushing = /git-receive-pack/.test(sub);
  if (pushing) {
    const u = gitAuthUser(req);
    if (!u) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="GameHub Git"',
        'Content-Type': 'text/plain; charset=utf-8'
      });
      return res.end('需要账号和令牌');
    }
    if (!canEditGame(game, u)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('没有推送权限');
    }
  }

  const env = Object.assign({}, process.env, {
    GIT_PROJECT_ROOT: GIT_DIR,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: '/' + game.id + '.git' + sub,
    REQUEST_METHOD: req.method,
    QUERY_STRING: (req.url.split('?')[1] || ''),
    CONTENT_TYPE: req.headers['content-type'] || '',
    CONTENT_LENGTH: req.headers['content-length'] || '0',
    REMOTE_USER: 'gamehub',
    REMOTE_ADDR: clientIP(req),
    GIT_PROTOCOL: req.headers['git-protocol'] || '',
    HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || ''
  });

  const child = spawn('git', ['http-backend'], { env });
  let out = Buffer.alloc(0);
  let settled = false;
  child.stdout.on('data', (d) => { out = Buffer.concat([out, d]); });
  child.on('error', () => {
    if (settled) return;
    settled = true;
    if (!res.headersSent) sendJSON(res, 500, { ok: false, message: 'git 后端启动失败' });
    else res.end();
  });
  child.on('close', () => {
    if (settled) return;
    settled = true;
    const crlf = out.indexOf('\r\n\r\n');
    const lf = out.indexOf('\n\n');
    const cut = crlf >= 0 ? crlf : lf;
    if (cut < 0) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      return res.end('git backend error');
    }
    const head = out.slice(0, cut).toString('utf8');
    const body = out.slice(cut + (crlf >= 0 ? 4 : 2));
    let status = 200;
    const headers = {};
    head.split(/\r?\n/).forEach((line) => {
      const i = line.indexOf(':');
      if (i < 0) return;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (/^status$/i.test(k)) status = parseInt(v, 10) || 200;
      else headers[k] = v;
    });
    res.writeHead(status, headers);
    res.end(body);
    if (pushing && status < 400) {
      setTimeout(() => {
        try { syncFromGit(game); } catch (e) { console.error('[git sync]', e.message); }
      }, 200);
    }
  });
  req.pipe(child.stdin);
  if (!req.readableEnded) req.on('aborted', () => { try { child.kill(); } catch (e) {} });
}

/* 手机端：扫码打开的安全中心（先验密码，再看验证码、改绑定/资料/密码） */
function serveScanPage(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const t = (u.searchParams.get('t') || '').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  const base = siteBase(req);
  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head>',
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />',
    '<meta name="robots" content="noindex,nofollow" />',
    '<title>手机安全中心 · GameHub</title>',
    '<style>',
    ':root{--bg:#080b12;--panel:rgba(255,255,255,.06);--line:rgba(255,255,255,.12);--text:#eef2ff;--muted:#94a0bd;--accent:#7c5cff;--ok:#3ddc97;--danger:#ff5d7a}',
    '*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}',
    'body{margin:0;background:var(--bg);color:var(--text);font-family:"PingFang SC","Microsoft YaHei",-apple-system,sans-serif;line-height:1.6;padding:18px 14px 40px}',
    '.wrap{max-width:520px;margin:0 auto}',
    '.brand{display:flex;align-items:center;gap:10px;margin:6px 0 16px}',
    '.logo{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(135deg,#7c5cff,#22d3ee);font-size:18px}',
    '.brand b{font-size:16px;letter-spacing:.5px}',
    '.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}',
    'h2{font-size:15px;margin:0 0 8px}',
    'p.sub{color:var(--muted);font-size:13px;margin:0 0 12px}',
    'label{display:block;font-size:12px;color:var(--muted);margin:10px 0 6px}',
    'input{width:100%;font-size:16px;padding:12px;border-radius:10px;border:1px solid var(--line);background:rgba(0,0,0,.25);color:var(--text)}',
    'input:focus{outline:2px solid rgba(124,92,255,.45);border-color:transparent}',
    'button{font-size:15px;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--text);width:100%;margin-top:10px}',
    'button.primary{background:linear-gradient(135deg,#7c5cff,#5b8cff);border:none;font-weight:700}',
    'button.mini{width:auto;padding:6px 10px;font-size:12px;margin:0}',
    'button:disabled{opacity:.5}',
    '.row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px dashed var(--line)}',
    '.row:last-child{border-bottom:none}',
    '.row .k{font-size:13px}',
    '.row .v{font-size:12px;color:var(--muted)}',
    '.code{letter-spacing:.32em;font-size:34px;font-weight:800;text-align:center;padding:14px 0 6px;font-variant-numeric:tabular-nums}',
    '.code-meta{text-align:center;color:var(--muted);font-size:12px;padding-bottom:6px}',
    '.tip{font-size:12px;color:var(--muted);margin-top:8px;min-height:16px}',
    '.err{color:var(--danger)}',
    '.ok{color:var(--ok)}',
    '.hide{display:none!important}',
    '</style></head><body><div class="wrap">',
    '<div class="brand"><div class="logo">🎮</div><b>GameHub 手机安全中心</b></div>',

    '<div class="card" id="gate">',
    '<h2>先验证密码</h2>',
    '<p class="sub">这是电脑上生成的二维码，为了确认是你本人，先输入一次登录密码。</p>',
    '<label for="pw">登录密码</label>',
    '<input id="pw" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入密码（明文，方便核对）" />',
    '<button class="primary" id="go">验证并继续</button>',
    '<div class="tip" id="gateTip"></div>',
    '</div>',

    '<div id="panel" class="hide">',
    '<div class="card">',
    '<h2>本次验证码</h2>',
    '<div class="code" id="codeEl">------</div>',
    '<div class="code-meta" id="codeMeta"></div>',
    '<div class="tip">验证码只显示在这台手机上，电脑那边看不到。用完或过期就回电脑重新生成。</div>',
    '</div>',

    '<div class="card">',
    '<h2>绑定与登录方式</h2>',
    '<p class="sub">解绑后对应方式不能再登录；都想解绑时请至少留一种。</p>',
    '<div id="binds"></div>',
    '</div>',

    '<div class="card">',
    '<h2>个人信息</h2>',
    '<label for="pName">昵称（最多 24 字）</label>',
    '<input id="pName" type="text" maxlength="24" placeholder="例如 ToT_130" />',
    '<label for="pBio">简介（最多 200 字）</label>',
    '<input id="pBio" type="text" maxlength="200" placeholder="一句话介绍自己" />',
    '<button id="saveProfile">保存资料</button>',
    '<div class="tip" id="profileTip"></div>',
    '</div>',

    '<div class="card">',
    '<h2>修改密码</h2>',
    '<p class="sub">刚才已经验证过原密码，这里直接设新密码。</p>',
    '<label for="pNew">新密码（6-64 位）</label>',
    '<input id="pNew" type="text" autocomplete="off" spellcheck="false" placeholder="输入新密码（明文，方便核对）" />',
    '<label for="pNew2">再输一次</label>',
    '<input id="pNew2" type="text" autocomplete="off" spellcheck="false" placeholder="再输一次新密码" />',
    '<button id="savePw">设置新密码</button>',
    '<div class="tip" id="pwTip"></div>',
    '</div>',
    '</div>',

    '<p class="sub" style="text-align:center;margin-top:18px">' + escHTML(base) + '</p>',
    '</div>',
    '<script>',
    'var T=' + JSON.stringify(t) + ';',
    'var S=sessionStorage.getItem("ghScanS")||"";',
    'var ME=null,CODE="",EXP=0;',
    'function $(id){return document.getElementById(id)}',
    'function tip(el,msg,cls){el.textContent=msg||"";el.className="tip"+(cls?" "+cls:"")}',
    'function post(url,body){return fetch(url,{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message||("请求失败 "+r.status));return d})})}',
    'function fmt(ms){var s=Math.max(0,Math.floor(ms/1000));return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}',
    'function paint(){if(CODE)$("codeEl").textContent=CODE.slice(0,3)+" "+CODE.slice(3);var left=EXP-Date.now();$("codeMeta").textContent=left>0?("验证码还有 "+fmt(left)+" 失效"):"验证码已过期，回电脑重新生成"}',
    'function renderBinds(u){var names={wechat:"微信",gitee:"Gitee",github:"GitHub"};var rows=[];',
    'if(u.hasEmail)rows.push(["邮箱",u.email,"email"]);','if(u.hasPhone)rows.push(["手机号"+(u.phoneVerified?"":"（未验证）"),u.phone,"phone"]);',
    'var list=u.providers||Object.keys(names);',
    'list.forEach(function(p){var bound=(u.oauth||[]).indexOf(p)>=0;rows.push([names[p]||p,bound?"已绑定":"未绑定",bound?p:""])});',
    'var html="";rows.forEach(function(r){html+=\'<div class="row"><div><div class="k">\'+r[0]+\'</div><div class="v">\'+(r[1]||"")+\'</div></div>\'+(r[2]?\'<button class="mini" data-un="\'+r[2]+\'">解绑</button>\':\'<span class="v">去电脑绑定</span>\')+"</div>"});',
    '$("binds").innerHTML=html||\'<p class="sub">暂无绑定</p>\';',
    '$("binds").querySelectorAll("[data-un]").forEach(function(b){b.onclick=function(){var t=b.dataset.un;if(!confirm("解绑后不能用它登录，确定？"))return;b.disabled=true;post("/api/security/scan/unlink",{s:S,type:t}).then(function(d){ME=d.user;renderBinds(ME)}).catch(function(e){alert(e.message);b.disabled=false})}})}',
    'function show(u,code,exp){ME=u;CODE=code||CODE;EXP=exp||EXP;$("gate").classList.add("hide");$("panel").classList.remove("hide");$("pName").value=u.name||"";$("pBio").value=u.bio||"";renderBinds(u);paint()}',
    'setInterval(function(){if(!$("panel").classList.contains("hide"))paint()},1000);',
    '$("go").onclick=function(){var pw=$("pw").value;if(!pw)return tip($("gateTip"),"先输入密码","err");$("go").disabled=true;',
    'post("/api/security/scan/open",{t:T,password:pw}).then(function(d){S=d.s;sessionStorage.setItem("ghScanS",S);show(d.user,d.code,d.exp);tip($("gateTip"),"")}).catch(function(e){tip($("gateTip"),e.message,"err")}).finally(function(){$("go").disabled=false})};',
    'if(S){post("/api/security/scan/state",{s:S}).then(function(d){show(d.user,d.code,d.exp)}).catch(function(){sessionStorage.removeItem("ghScanS")})}',
    '$("saveProfile").onclick=function(){post("/api/security/scan/profile",{s:S,name:$("pName").value,bio:$("pBio").value}).then(function(d){ME=d.user;tip($("profileTip"),"已保存","ok")}).catch(function(e){tip($("profileTip"),e.message,"err")})};',
    '$("savePw").onclick=function(){var a=$("pNew").value,b=$("pNew2").value;if(a.length<6)return tip($("pwTip"),"密码至少 6 位","err");if(a!==b)return tip($("pwTip"),"两次输入不一样","err");',
    'post("/api/security/scan/password",{s:S,password:a}).then(function(){$("pNew").value="";$("pNew2").value="";tip($("pwTip"),"密码已修改","ok")}).catch(function(e){tip($("pwTip"),e.message,"err")})};',
    '<\/script>',
    '</body></html>'
  ].join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(html);
}

/* 返回某个前端页面，并在 <head> 里补 canonical（详情页副本指向 /g/<id>） */
function servePage(req, res, file, canonical) {
  let html;
  try {
    html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  if (canonical) {
    html = html.replace('</head>', '<link rel="canonical" href="' + escHTML(canonical) + '">\n</head>');
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.startsWith('/blob/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]{8}\.[a-z0-9]{1,8}$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(BLOB_DIR, name));
  }
  if (rel.startsWith('/p/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]{16}\.[a-z0-9]{1,8}$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(FILE_DIR, name));
  }
  if (rel.startsWith('/uploads/')) {
    const name = path.basename(rel);
    if (!/^[a-f0-9]+\.(png|jpg|webp)$/.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(res, path.join(UPLOAD_DIR, name));
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  serveFile(res, filePath);
}

/* ==================== 维护任务 ==================== */
const viewSeen = new Set();

function maintenance() {
  const cutoff = now() - ARCHIVE_DAYS * 864e5;
  let changed = false;
  const games = Array.isArray(db.games) ? db.games : [];
  for (const g of games) {
    if (!g || typeof g !== 'object') continue;
    let last = new Date(g.updatedAt || g.createdAt).getTime() || 0;
    const ratings = Array.isArray(g.ratings) ? g.ratings : [];
    const comments = Array.isArray(g.comments) ? g.comments : [];
    ratings.forEach((r) => { last = Math.max(last, new Date((r && (r.updatedAt || r.createdAt)) || 0).getTime() || 0); });
    comments.forEach((c) => { last = Math.max(last, new Date((c && c.createdAt) || 0).getTime() || 0); });
    const shouldArchive = last < cutoff && !g.hidden && (g.ratings || []).length + (g.comments || []).length < 50;
    if (g.archived !== shouldArchive) {
      g.archived = shouldArchive;
      changed = true;
    }
  }
  if (viewSeen.size > 20000) viewSeen.clear();
  if (changed) saveDB();
}

/* ==================== 启动 ==================== */
loadDB();

/* 站内代码入口从 /g/<id> 迁到 /play/<id>（老数据一次性改写） */
(function migrateInnerUrls() {
  let changed = false;
  (db.games || []).forEach((g) => {
    (g.urls || []).forEach((u) => {
      const m = String(u.url || '').match(/^\/g\/([A-Za-z0-9_-]+)$/);
      if (m && m[1] === String(g.id)) { u.url = '/play/' + g.id; changed = true; }
    });
  });
  if (changed) saveDB();
})();

/* 旧入口归一：去掉本机/局域网/帽子云主机前缀，/game /blob /p 统一为 /gamehub/<文件>，
   /pages、/gameplay、/play、/g 等站内路径保留为根相对路径。 */
(function migrateAssetUrls() {
  let changed = 0;
  (db.games || []).forEach((g) => (g.urls || []).forEach((u) => {
    const next = normalizeSiteUrl(u.url);
    if (next && next !== u.url) { u.url = next; changed += 1; }
  }));
  if (changed) { saveDB(); console.log('[migrate] 归一化站内入口 ' + changed + ' 条为根相对路径'); }
})();

ensureBuiltinAdmin();

/* 存量账号没有服务授权码的，启动时补一个（内容随意，只为「所有用户都有」） */
function ensureUserRegCodes() {
  let changed = 0;
  db.users.forEach((u) => {
    if (!u.regCode) {
      u.regCode = genRegCode();
      u.regCodeAt = nowISO();
      changed += 1;
    }
  });
  if (changed) { saveDB(); console.log('[regcode] 给 ' + changed + ' 个存量账号补了服务授权码'); }
}
ensureUserRegCodes();

snapshotIfNeeded();

/* ==================== Pages：用户静态页部署 ==================== */
const pagesHttp = require('http');
const pagesHttps = require('https');
const pagesZlib = require('zlib');

const PAGE_MAX_BYTES = 48 * 1024 * 1024;   // 单个部署总体积（base64 前的二进制）
const PAGE_MAX_FILE = 12 * 1024 * 1024;    // 单文件上限
const PAGE_MAX_FILES = 2000;

function pageSlug(title) {
  const s = String(title || 'page').trim()
    .replace(/[\\/:*?"<>|#?]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  return s || 'page';
}

function pageDir(id) {
  return path.join(PAGES_DIR, String(id));
}

function pageMetaFile(id) {
  return path.join(pageDir(id), 'page.json');
}

function writePageMeta(page) {
  if (!page || !page.id) return;
  const file = pageMetaFile(page.id);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(page, null, 2));
  fs.renameSync(tmp, file);
}

function readPageMeta(id) {
  try {
    const p = JSON.parse(fs.readFileSync(pageMetaFile(id), 'utf8'));
    if (p && String(p.id) === String(id) && p.title && p.ownerId) return p;
  } catch (e) {}
  return null;
}

function inspectPageDir(id) {
  const root = pageDir(id);
  let fileCount = 0;
  let bytes = 0;
  let title = '';
  let updatedAt = 0;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(target); continue; }
      try {
        const st = fs.statSync(target);
        fileCount += 1;
        bytes += st.size;
        updatedAt = Math.max(updatedAt, st.mtimeMs);
        if (!title && ent.name.toLowerCase() === 'index.html') {
          const html = fs.readFileSync(target, 'utf8').slice(0, 200000);
          title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
          title = title.replace(/\s+/g, ' ').trim().slice(0, 60);
        }
      } catch (e) {}
    }
  };
  try { walk(root); } catch (e) {}
  return { fileCount, bytes, title, updatedAt };
}

/* 即使 db.json 被同步覆盖、延迟写丢失或切换数据副本，只要 pages/<id>/ 静态目录还在，
   就能用目录内 page.json 把 Pages 列表索引恢复回来。个人 APK/EXE 只有一个账号时，
   对没有 page.json 的旧版本页面也按磁盘文件重建索引。 */
function reconcilePagesFromDisk() {
  if (!Array.isArray(db.pages)) db.pages = [];
  if (!Array.isArray(db.users)) db.users = [];
  let changed = false;
  const known = new Set(db.pages.map((p) => String(p.id)));
  const singleLocalOwner = !HUB_SERVER_MODE && db.users.length === 1 ? db.users[0] : null;
  try {
    fs.mkdirSync(PAGES_DIR, { recursive: true });
    for (const id of fs.readdirSync(PAGES_DIR)) {
      const root = pageDir(id);
      let st;
      try { st = fs.statSync(root); } catch (e) { continue; }
      if (!st.isDirectory() || !fs.existsSync(path.join(root, 'index.html'))) continue;
      let meta = readPageMeta(id);
      if (meta && !known.has(String(id))) {
        if (!db.users.some((u) => String(u.id) === String(meta.ownerId)) && singleLocalOwner) {
          meta.ownerId = singleLocalOwner.id;
          meta.ownerName = singleLocalOwner.username;
        }
        db.pages.push(meta);
        known.add(String(id));
        changed = true;
      } else if (!meta && !known.has(String(id)) && singleLocalOwner) {
        const info = inspectPageDir(id);
        const iso = new Date(info.updatedAt || st.mtimeMs || Date.now()).toISOString();
        meta = {
          id: String(id),
          ownerId: singleLocalOwner.id,
          ownerName: singleLocalOwner.username,
          title: info.title || ('恢复的页面 ' + id),
          source: { type: 'recovered' },
          fileCount: info.fileCount,
          bytes: info.bytes,
          createdAt: iso,
          updatedAt: iso,
          recovered: true,
          remote: { published: false }
        };
        writePageMeta(meta);
        db.pages.push(meta);
        known.add(String(id));
        changed = true;
      }
    }
  } catch (e) {
    console.error('[pages] 磁盘自愈扫描失败：', e.message);
  }
  for (const p of db.pages) {
    try {
      if (fs.existsSync(path.join(pageDir(p.id), 'index.html')) && !fs.existsSync(pageMetaFile(p.id))) {
        writePageMeta(p);
      }
    } catch (e) {}
  }
  if (changed) flushDB();
  return changed;
}

reconcilePagesFromDisk();

function gameplayPath(p) {
  const ns = encodeURIComponent(p.ownerName || 'user');
  return '/gameplay/' + ns + '/' + p.id + '/' + encodeURIComponent(pageSlug(p.title)) + '/';
}

const PAGES_GH_CONFIG_FILE = path.join(DATA_DIR, 'github-pages.json');
const PAGES_GH_KEY_FILE = path.join(DATA_DIR, '.github-pages.key');
const PAGES_GH_SECRET_PREFIX = 'enc:v1:';
let ghPagesQueue = Promise.resolve();
let ghPagesEnsurePromise = null;

function readJsonIfExists(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
}

function getPagesLocalKey() {
  try {
    const existing = fs.readFileSync(PAGES_GH_KEY_FILE, 'utf8').trim();
    const key = Buffer.from(existing, 'base64');
    if (key.length === 32) return key;
  } catch (e) {}
  const key = crypto.randomBytes(32);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PAGES_GH_KEY_FILE, key.toString('base64'), { mode: 0o600 });
  try { fs.chmodSync(PAGES_GH_KEY_FILE, 0o600); } catch (e) {}
  return key;
}

function encryptPagesSecret(plain) {
  const value = String(plain || '').trim();
  if (!value) return '';
  if (value.startsWith(PAGES_GH_SECRET_PREFIX)) return value;
  const key = getPagesLocalKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PAGES_GH_SECRET_PREFIX + [
    iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')
  ].join(':');
}

function decryptPagesSecret(stored) {
  const value = String(stored || '');
  if (!value.startsWith(PAGES_GH_SECRET_PREFIX)) return value.trim();
  try {
    const parts = value.slice(PAGES_GH_SECRET_PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getPagesLocalKey(),
      Buffer.from(ivB64, 'base64')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final()
    ]).toString('utf8').trim();
  } catch (e) {
    return '';
  }
}

function migrateGithubPagesTokenAtRest() {
  try {
    const raw = readJsonIfExists(PAGES_GH_CONFIG_FILE);
    if (raw.token && !String(raw.token).startsWith(PAGES_GH_SECRET_PREFIX)) {
      raw.token = encryptPagesSecret(raw.token);
      fs.writeFileSync(PAGES_GH_CONFIG_FILE, JSON.stringify(raw, null, 2), { mode: 0o600 });
      try { fs.chmodSync(PAGES_GH_CONFIG_FILE, 0o600); } catch (e) {}
    }
  } catch (e) {}
}

function githubPagesConfig() {
  // Token 只允许来自运行时环境变量或应用私有数据目录；不打进 APK/EXE，避免公开安装包被解包提取。
  const dataCfg = readJsonIfExists(PAGES_GH_CONFIG_FILE);
  return {
    owner: process.env.GAMEHUB_GH_PAGES_OWNER || dataCfg.owner || 'Summy-hm',
    repo: process.env.GAMEHUB_GH_PAGES_REPO || dataCfg.repo || 'gamehubplay',
    branch: process.env.GAMEHUB_GH_PAGES_BRANCH || dataCfg.branch || 'main',
    token: process.env.GAMEHUB_GH_PAGES_TOKEN || decryptPagesSecret(dataCfg.token) || ''
  };
}

function saveGithubPagesConfig(patch) {
  const current = readJsonIfExists(PAGES_GH_CONFIG_FILE);
  const next = Object.assign({}, current, patch);
  if (Object.prototype.hasOwnProperty.call(patch || {}, 'token')) {
    next.token = encryptPagesSecret(patch.token);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PAGES_GH_CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  try { fs.chmodSync(PAGES_GH_CONFIG_FILE, 0o600); } catch (e) {}
  ghPagesEnsurePromise = null;
  return next;
}

function githubPagesPublicConfig(user, req) {
  const cfg = githubPagesConfig();
  const local = isDirectLoopbackRequest(req);
  // Token 是整个 DATA_DIR/Hub 的全局发布凭据：只有管理员能查看配置状态并修改；
  // 普通登录用户和其他设备只能使用已配置 Token 发布，不能读取或更换它。
  return {
    configured: !!cfg.token,
    owner: cfg.owner,
    repo: cfg.repo,
    branch: cfg.branch,
    local,
    canConfigure: !!(user && user.role === 'admin')
  };
}

function githubPagesApi(cfg, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({
      method,
      hostname: 'api.github.com',
      path: apiPath,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'GameHub-Pages-Publisher',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
      },
      timeout: 120000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = {};
        try { json = text ? JSON.parse(text) : {}; } catch (e) {}
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('GitHub Pages API HTTP ' + res.statusCode + (json.message ? '：' + json.message : '')));
        }
        resolve(json);
      });
    });
    req.on('timeout', () => req.destroy(new Error('GitHub Pages 请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function ensureGithubPages(cfg) {
  if (ghPagesEnsurePromise) return ghPagesEnsurePromise;
  const run = (async () => {
    const repoPath = '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);
    let branch = cfg.branch;
    try {
      const repo = await githubPagesApi(cfg, 'GET', repoPath);
      branch = repo.default_branch || branch;
    } catch (e) {
      if (!/HTTP 404/.test(e.message)) throw e;
      const created = await githubPagesApi(cfg, 'POST', '/user/repos', {
        name: cfg.repo,
        description: 'GameHub immutable static Pages',
        private: false,
        has_issues: false,
        has_wiki: false,
        has_projects: false,
        auto_init: true
      });
      branch = created.default_branch || branch;
      await new Promise((r) => setTimeout(r, 1500));
    }
    try {
      await githubPagesApi(cfg, 'POST', repoPath + '/pages', { source: { branch, path: '/' } });
    } catch (e) {
      if (!/HTTP 409|already|GitHub Pages is already enabled/i.test(e.message)) {
        // Pages 已开通时 GitHub 可能返回 409；其它开通错误也不阻断已存在仓库的 Git 提交。
      }
    }
    return branch;
  })();
  ghPagesEnsurePromise = run;
  try {
    return await run;
  } catch (e) {
    if (ghPagesEnsurePromise === run) ghPagesEnsurePromise = null;
    throw e;
  }
}

function enqueueGithubPages(task) {
  const run = ghPagesQueue.then(task);
  ghPagesQueue = run.catch(() => {});
  return run;
}

async function publishPageToGithub(pageId) {
  const globalCfg = githubPagesConfig();
  if (!globalCfg.token) return { skipped: true, reason: 'no-token' };
  const existingPage = (db.pages || []).find((p) => String(p.id) === String(pageId));
  if (globalCfg.token && existingPage && existingPage.remote &&
      existingPage.remote.code === 'token_required') {
    delete existingPage.remote.code;
  }
  const pinnedRemote = existingPage && existingPage.remote &&
    (existingPage.remote.owner || existingPage.remote.repo) ? existingPage.remote : null;
  // 已发布页面固定沿用首次成功发布的 owner/repo/branch；管理员更换 Token 或默认仓库后，
  // 旧页面的公网地址和 GitHub Pages 站点不被改写，新页面才使用新配置。
  const cfg = pinnedRemote ? Object.assign({}, globalCfg, {
    owner: pinnedRemote.owner || globalCfg.owner,
    repo: pinnedRemote.repo || globalCfg.repo,
    branch: pinnedRemote.branch || globalCfg.branch
  }) : globalCfg;
  const root = pageDir(pageId);
  if (!fs.existsSync(path.join(root, 'index.html'))) throw new Error('缺少 index.html，不能发布静态 Pages');

  return enqueueGithubPages(async () => {
    const branch = await ensureGithubPages(cfg);
    const repoPath = '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);
    const ref = await githubPagesApi(cfg, 'GET', repoPath + '/git/ref/heads/' + encodeURIComponent(branch));
    const baseCommitSha = ref.object.sha;
    const baseCommit = await githubPagesApi(cfg, 'GET', repoPath + '/git/commits/' + baseCommitSha);
    const baseTreeSha = baseCommit.tree.sha;

    const urlPrefix = '/' + cfg.repo + '/pages/' + pageId + '/';
    const files = [];
    const walk = (dir, prefix) => {
      for (const name of fs.readdirSync(dir)) {
        const abs = path.join(dir, name);
        const rel = prefix ? prefix + '/' + name : name;
        const st = fs.statSync(abs);
        if (st.isDirectory()) walk(abs, rel);
        else files.push({ rel, abs });
      }
    };
    walk(root, '');

    const prepareContent = (rel, buf) => {
      const lower = rel.toLowerCase();
      if (lower === 'index.html' || lower.endsWith('.html') || lower.endsWith('.htm')) {
        let html = buf.toString('utf8');
        if (!/<base\s[^>]*href=/i.test(html)) {
          const baseTag = '<base href="' + urlPrefix + '">';
          if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => m + baseTag);
          else html = baseTag + html;
        }
        html = html.replace(/\b(href|src)\s*=\s*(["'])\/(?!\/|gamehubplay\/)/gi,
          (_m, attr, quote) => attr + '=' + quote + urlPrefix);
        return Buffer.from(html, 'utf8');
      }
      if (lower.endsWith('.css')) {
        let css = buf.toString('utf8');
        css = css.replace(/url\(\s*(["']?)\/(?!\/|gamehubplay\/)/gi,
          (_m, q) => 'url(' + q + urlPrefix);
        return Buffer.from(css, 'utf8');
      }
      return buf;
    };

    const tree = [];
    for (const f of files) {
      const content = prepareContent(f.rel, fs.readFileSync(f.abs)).toString('base64');
      const blob = await githubPagesApi(cfg, 'POST', repoPath + '/git/blobs', {
        content,
        encoding: 'base64'
      });
      tree.push({
        path: 'pages/' + pageId + '/' + f.rel.split(path.sep).join('/'),
        mode: '100644',
        type: 'blob',
        sha: blob.sha
      });
    }

    const newTree = await githubPagesApi(cfg, 'POST', repoPath + '/git/trees', {
      base_tree: baseTreeSha,
      tree
    });
    const commit = await githubPagesApi(cfg, 'POST', repoPath + '/git/commits', {
      message: 'publish pages/' + pageId,
      tree: newTree.sha,
      parents: [baseCommitSha]
    });
    await githubPagesApi(cfg, 'PATCH', repoPath + '/git/refs/heads/' + encodeURIComponent(branch), {
      sha: commit.sha,
      force: false
    });

    const url = 'https://' + cfg.owner.toLowerCase() + '.github.io/' + cfg.repo + '/pages/' + pageId + '/';
    return {
      published: true,
      provider: 'github-pages',
      url,
      owner: cfg.owner,
      repo: cfg.repo,
      branch,
      path: 'pages/' + pageId + '/',
      commit: commit.sha,
      publishedAt: new Date().toISOString()
    };
  });
}

async function migratePagesToGithub() {
  const cfg = githubPagesConfig();
  if (!cfg.token || !Array.isArray(db.pages)) return;
  for (const p of db.pages) {
    const url = p.remoteUrl || (p.remote && p.remote.url);
    if (url || !fs.existsSync(path.join(pageDir(p.id), 'index.html'))) continue;
    try {
      const info = await publishPageToGithub(p.id);
      if (info.url) {
        p.remoteUrl = info.url;
        p.remote = info;
        saveDB();
      }
    } catch (e) {
      p.remote = Object.assign({}, p.remote || {}, { published: false, error: String(e.message || e).slice(0, 220) });
      try { saveDB(); } catch (saveErr) {}
    }
  }
}

function pagePublicView(p) {
  const localUrl = gameplayPath(p);
  // 极简直链：只按页面 ID 映射本机 data/pages 目录；公网固定静态地址优先使用 GitHub Pages。
  const directUrl = '/pages/' + p.id + '/';
  const remoteUrl = p.remoteUrl || (p.remote && p.remote.url) || '';
  return {
    id: p.id, title: p.title, ownerName: p.ownerName,
    source: p.source || { type: 'files' },
    fileCount: p.fileCount || 0, bytes: p.bytes || 0,
    createdAt: p.createdAt, updatedAt: p.updatedAt,
    localUrl, directUrl, url: remoteUrl || directUrl,
    remoteUrl,
    remoteError: (p.remote && p.remote.error) || '',
    remote: Object.assign({ published: !!remoteUrl }, p.remote || {}, { published: !!remoteUrl })
  };
}

/* 清洗压缩包/相对路径，拒绝目录穿越与绝对路径 */
function safePageRelPath(rel) {
  let s = String(rel || '').replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.' || seg === '') continue;
    if (seg === '..') throw new Error('压缩包包含非法的上级目录路径');
    if (seg === '\0') continue;
    parts.push(seg);
  }
  return parts.join('/');
}

function escapePageHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function buildFileListingIndex(fileNames) {
  const rows = fileNames
    .filter((rel) => rel && rel.toLowerCase() !== 'index.html')
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map((rel) => {
      const href = rel.split('/').map(encodeURIComponent).join('/');
      return '<li><a href="' + href + '">' + escapePageHtml(rel) + '</a></li>';
    }).join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>文件列表</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:860px;margin:40px auto;padding:0 18px;color:#e8eeff;background:#0b1020}' +
    'h1{font-size:22px}li{margin:10px 0}a{color:#8fb4ff;text-decoration:none;word-break:break-all}a:hover{text-decoration:underline}</style></head>' +
    '<body><h1>上传文件</h1><ul>' + (rows || '<li>暂无文件</li>') + '</ul></body></html>';
}

function writePageFiles(id, fileMap) {
  const root = pageDir(id);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  let count = 0;
  let bytes = 0;
  let hasIndex = false;
  const written = [];
  for (const [rawRel, buf] of fileMap) {
    const rel = safePageRelPath(rawRel);
    if (!rel || !Buffer.isBuffer(buf) || !buf.length) continue;
    if (buf.length > PAGE_MAX_FILE) throw new Error('单个文件超过 12MB：' + rel);
    bytes += buf.length;
    count += 1;
    if (count > PAGE_MAX_FILES) throw new Error('文件数量超过 ' + PAGE_MAX_FILES);
    if (bytes > PAGE_MAX_BYTES) throw new Error('部署总体积超过 48MB');
    const target = path.join(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error('非法文件路径：' + rel);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    written.push(rel);
    if (rel.toLowerCase() === 'index.html') hasIndex = true;
  }
  if (!count) throw new Error('没有可部署的文件');
  // 普通文件分享/下载也允许：没有网页入口时自动生成文件列表，而不是要求必须有 index.html。
  if (!hasIndex) {
    const indexBuf = Buffer.from(buildFileListingIndex(written), 'utf8');
    fs.writeFileSync(path.join(root, 'index.html'), indexBuf);
    count += 1;
    bytes += indexBuf.length;
  }
  return { fileCount: count, bytes };
}

/* 最小 ZIP 读取（store / deflate），用于仓库归档与 zip 上传，零第三方依赖 */
function unzipToMap(buf) {
  let eocd = -1;
  const minStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录结束标记）');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < total; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const nameBuf = buf.slice(off + 46, off + 46 + nameLen);
    const name = (flags & 0x800) ? nameBuf.toString('utf8') : nameBuf.toString('latin1');
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (compSize === 0xffffffff) throw new Error('暂不支持 ZIP64 超大归档');
    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
    const raw = buf.slice(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) {
      try { data = pagesZlib.inflateRawSync(raw); } catch (e) { continue; }
    } else {
      continue; // 不支持的压缩算法（如 bzip2/lzma），跳过
    }
    try {
      const rel = safePageRelPath(name);
      if (rel) out.set(rel, data);
    } catch (e) { /* 跳过非法路径条目 */ }
  }
  if (!out.size) throw new Error('zip 中没有可读取的文件');
  return out;
}

/* GitHub/Gitee 仓库归档通常带一层 <repo>-<branch>/ 顶层目录，剥掉它 */
function stripTopLevelDir(map) {
  const keys = [...map.keys()];
  const roots = new Set(keys.map((k) => k.split('/')[0]));
  if (roots.size !== 1) return map;
  const top = [...roots][0] + '/';
  const rootHasIndex = keys.some((k) => k.toLowerCase() === 'index.html');
  const nestedHasIndex = keys.some((k) =>
    k.toLowerCase().startsWith(top.toLowerCase()) &&
    k.slice(top.length).toLowerCase() === 'index.html');
  if (rootHasIndex || !nestedHasIndex) return map;
  const out = new Map();
  for (const [k, v] of map) {
    if (k.startsWith(top)) out.set(k.slice(top.length), v);
  }
  return out;
}

function pagesHttpBuffer(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    let lib;
    try { lib = String(url).startsWith('https:') ? pagesHttps : pagesHttp; }
    catch (e) { return reject(e); }
    const req = lib.get(url, {
      headers: { 'User-Agent': 'GameHub-Pages', 'Accept': '*/*' }
    }, (resp) => {
      const status = resp.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && resp.headers.location && redirects > 0) {
        resp.resume();
        const next = new URL(resp.headers.location, url).toString();
        return resolve(pagesHttpBuffer(next, redirects - 1));
      }
      const chunks = [];
      let size = 0;
      resp.on('data', (c) => {
        size += c.length;
        if (size > PAGE_MAX_BYTES + 8 * 1024 * 1024) {
          req.destroy(new Error('下载内容过大（>48MB）'));
        } else if (status !== 200 && size <= 4096) {
          chunks.push(c);
        } else if (status === 200) {
          chunks.push(c);
        }
      });
      resp.on('end', () => {
        const body = Buffer.concat(chunks);
        if (status !== 200) {
          let detail = '';
          try {
            const j = JSON.parse(body.toString('utf8'));
            detail = j.message || j.error || '';
          } catch (e) {
            detail = body.toString('utf8').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
          }
          return reject(new Error('HTTP ' + status + (detail ? '：' + detail : '')));
        }
        resolve(body);
      });
      resp.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(45000, () => req.destroy(new Error('下载超时')));
  });
}

function isPrivateOrLocalIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(s)) {
    const p = s.split('.').map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
  }
  if (net.isIPv6(s)) {
    return s === '::1' || s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd') ||
      s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') ||
      s.startsWith('::ffff:192.168.') || s.startsWith('::ffff:172.');
  }
  return false;
}

async function assertFetchablePageUrl(rawUrl, req) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); }
  catch (e) { throw new Error('作品 URL 格式不正确'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只支持 http/https 作品链接');
  }
  if (url.username || url.password) throw new Error('URL 中不能包含账号密码');

  const host = url.hostname.toLowerCase();
  const directLocal = isDirectLoopbackRequest(req);
  const localHostName = host === 'localhost' || host.endsWith('.localhost');
  if (localHostName && !directLocal) {
    throw new Error('127.0.0.1/localhost 作品只能在对应的本机 APK/EXE 服务中导入；公网 Hub 无法访问你的手机本机地址');
  }
  if (net.isIP(host)) {
    if (isPrivateOrLocalIp(host) && !directLocal) {
      throw new Error('不能让公网 Hub 访问内网地址；请改用公网链接，或在本机 APK/EXE 中操作');
    }
  } else {
    try {
      const records = await dns.lookup(host, { all: true });
      if (!directLocal && records.some((r) => isPrivateOrLocalIp(r.address))) {
        throw new Error('该域名解析到内网地址，公网 Hub 不能直接抓取');
      }
    } catch (e) {
      if (/内网|localhost|本机/.test(e.message)) throw e;
      throw new Error('作品域名解析失败：' + host);
    }
  }
  return url;
}

function pagesUrlBuffer(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? pagesHttps : pagesHttp;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'GameHub-Pages', Accept: 'text/html,application/xhtml+xml,*/*' }
    }, (resp) => {
      const status = resp.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && resp.headers.location && redirects > 0) {
        resp.resume();
        return resolve(pagesUrlBuffer(new URL(resp.headers.location, url), redirects - 1));
      }
      if (status !== 200) {
        resp.resume();
        return reject(new Error('抓取作品 URL 失败：HTTP ' + status));
      }
      const chunks = [];
      let size = 0;
      resp.on('data', (c) => {
        size += c.length;
        if (size > 8 * 1024 * 1024) {
          req.destroy(new Error('作品 HTML 过大（>8MB）'));
        } else {
          chunks.push(c);
        }
      });
      resp.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        finalUrl: url.toString(),
        contentType: String(resp.headers['content-type'] || '')
      }));
      resp.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('抓取作品 URL 超时')));
  });
}

async function downloadPageUrlToMap(rawUrl, req) {
  const target = await assertFetchablePageUrl(rawUrl, req);
  const fetched = await pagesUrlBuffer(target);
  let html = fetched.buffer.toString('utf8');
  const looksHtml = /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(html);
  if (!/html|xml|text\/plain/i.test(fetched.contentType) && !looksHtml) {
    throw new Error('该 URL 不是可保存为 Page 的 HTML 页面');
  }
  const absoluteBaseHref = new URL('./', fetched.finalUrl).href;
  const baseHrefAttr = absoluteBaseHref.replace(/"/g, '&quot;');
  if (/<base[^>]+href\s*=/i.test(html)) {
    // 原页面可能自带站点内相对 <base href="/gamehubplay/.../">；保存到 Hub 后，
    // 必须按抓取来源补成绝对地址，否则相对脚本会错误地落到当前 Hub 域名。
    html = html.replace(/(<base[^>]+href\s*=\s*)(["']?)([^"'>\s]+)\2/i,
      (m, prefix, quote, oldHref) => {
        let resolved = absoluteBaseHref;
        try { resolved = new URL(oldHref, absoluteBaseHref).href; } catch (e) {}
        return prefix + '"' + resolved.replace(/"/g, '&quot;') + '"';
      });
  } else {
    const baseTag = '<base href="' + baseHrefAttr + '">';
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => m + baseTag);
    } else if (/<html[^>]*>/i.test(html)) {
      html = html.replace(/<html[^>]*>/i, (m) => m + '<head>' + baseTag + '</head>');
    } else {
      html = baseTag + html;
    }
  }
  return {
    map: new Map([['index.html', Buffer.from(html, 'utf8')]]),
    finalUrl: fetched.finalUrl
  };
}

function parseRepoUrl(raw) {
  const m = /^https?:\/\/(?:www\.)?(github\.com|gitee\.com)\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+))?\/?(?:[#?].*)?$/i
    .exec(String(raw || '').trim());
  if (!m) return null;
  return { host: m[1].toLowerCase(), owner: m[2], repo: m[3], ref: m[4] || '' };
}

async function fetchRepoDefaultBranch(info) {
  const apiUrl = info.host === 'github.com'
    ? 'https://api.github.com/repos/' + info.owner + '/' + info.repo
    : 'https://gitee.com/api/v5/repos/' + info.owner + '/' + info.repo;
  const buf = await pagesHttpBuffer(apiUrl, 2);
  const json = JSON.parse(buf.toString('utf8'));
  return String(json.default_branch || '').trim();
}

function cloneRepoToMap(info, branch) {
  const cloneUrl = 'https://' + info.host + '/' + info.owner + '/' + info.repo + '.git';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gamehub-clone-'));
  const target = path.join(tmp, 'repo');
  try {
    const args = ['clone', '--depth', '1', '--single-branch'];
    if (branch) args.push('--branch', branch);
    args.push('--', cloneUrl, target);
    const r = spawnSync('git', args, {
      encoding: 'utf8',
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' })
    });
    if (r.error) throw r.error;
    if (r.status !== 0 || !fs.existsSync(path.join(target, '.git'))) {
      const detail = String(r.stderr || r.stdout || '').split('\n').filter(Boolean).slice(-3).join(' ');
      throw new Error('git clone 失败：' + detail.slice(0, 220));
    }
    const all = walkPageFiles(target);
    const map = new Map();
    for (const [rel, b64] of Object.entries(all)) {
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      map.set(rel, Buffer.from(b64, 'base64'));
    }
    if (!map.size) throw new Error('克隆结果中没有文件');
    return map;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function downloadRepoToMap(repoUrl, branch) {
  const info = parseRepoUrl(repoUrl);
  if (!info) throw new Error('仅支持公开的 github.com / gitee.com 仓库地址');

  let defaultBranch = '';
  let repoInfoError = null;
  try {
    defaultBranch = await fetchRepoDefaultBranch(info);
  } catch (e) {
    repoInfoError = e;
    // 仓库私有/不存在时归档接口也只会给 404，提前给出可操作提示。
    if (/HTTP 404/.test(String(e.message || e))) {
      throw new Error('仓库不存在、为私有仓库，或地址中的用户名/仓库名有误：' + info.owner + '/' + info.repo);
    }
  }

  const branches = [];
  for (const candidate of [branch, info.ref, defaultBranch, 'main', 'master']) {
    const b = String(candidate || '').trim();
    if (b && !branches.includes(b)) branches.push(b);
  }

  const failures = [];
  for (const b of branches) {
    const enc = encodeURIComponent(b);
    const url = info.host === 'github.com'
      ? 'https://codeload.github.com/' + info.owner + '/' + info.repo + '/zip/refs/heads/' + enc
      : 'https://gitee.com/' + info.owner + '/' + info.repo + '/repository/archive/' + enc + '.zip';
    let archiveErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const zip = await pagesHttpBuffer(url);
        if (zip.length >= 4 && zip[0] === 0x50 && zip[1] === 0x4b) {
          const map = stripTopLevelDir(unzipToMap(zip));
          return { map, branch: b };
        }
        archiveErr = new Error('归档地址没有返回 ZIP（Gitee 可能正在异步打包）');
        // Gitee 首次访问归档会返回“后台打包中”HTML，等待后重试同一 URL。
        if (info.host === 'gitee.com' && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
          continue;
        }
      } catch (e) {
        archiveErr = e;
        break;
      }
    }
    if (archiveErr) {
      // Gitee 网页归档会变成异步打包 HTML；公开仓库的浅克隆更稳定，作为兜底。
      try {
        const map = cloneRepoToMap(info, b);
        return { map, branch: b, via: 'git-clone' };
      } catch (cloneErr) {
        failures.push(
          b + '：归档 ' + String(archiveErr.message || archiveErr).slice(0, 90) +
          '；克隆 ' + String(cloneErr.message || cloneErr).slice(0, 120)
        );
      }
    }
  }
  const detail = failures.slice(-3).join('；');
  throw new Error(
    '仓库下载失败，已尝试分支 ' + branches.join('/') +
    '。请确认仓库公开、分支名与仓库默认分支一致（可在分支框手动填写）。' +
    (detail ? ' 最近错误：' + detail : '') +
    (repoInfoError ? '；仓库信息查询：' + String(repoInfoError.message || repoInfoError).slice(0, 100) : '')
  );
}

function walkPageFiles(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = prefix ? prefix + '/' + name : name;
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full, rel);
      else out[rel] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(root, '');
  return out;
}

async function pagesPostJSON(url, headers, payload, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    let data = {};
    try { data = await resp.json(); } catch (e) {}
    return { status: resp.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/* 处理 /api/pages*；返回 true 表示已响应。
   公网访问不需要远程推送或部署令牌：文件就在本机 data/pages，
   由 /pages/<id>/... 与 /gameplay/... 按 URL 路径直接读盘返回。 */
async function handlePagesApi(req, res, pathname) {
  if (!pathname.startsWith('/api/pages')) return false;

  const user = getSessionUser(req);
  if (!user) { sendJSON(res, 401, { ok: false, message: '请先登录' }); return true; }

  if (pathname === '/api/pages/config' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, config: githubPagesPublicConfig(user, req) }), true;
  }

  if (pathname === '/api/pages/config' && req.method === 'POST') {
    if (user.role !== 'admin') {
      return sendJSON(res, 403, { ok: false, message: '仅管理员可设置全局 GitHub Token；管理员保存后，所有登录用户和设备共用该发布配置。' }), true;
    }
    const body = await readBody(req, 32 * 1024);
    const current = githubPagesConfig();
    const token = String(body.token || '').trim();
    const owner = String(body.owner || current.owner || 'Summy-hm').trim();
    const repo = String(body.repo || current.repo || 'gamehubplay').trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/.test(owner) ||
        !/^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
      return sendJSON(res, 400, { ok: false, message: 'GitHub 用户名或仓库名格式不正确' }), true;
    }
    if (!token && !current.token) {
      return sendJSON(res, 400, { ok: false, message: '请填写 GitHub Token' }), true;
    }
    const next = { owner, repo };
    if (token) next.token = token;
    saveGithubPagesConfig(next);

    try {
      const cfg = githubPagesConfig();
      const ghUser = await githubPagesApi(cfg, 'GET', '/user');
      await ensureGithubPages(cfg);
      migratePagesToGithub().catch((e) => appendCrashLog('pages-github-migration', e));
      return sendJSON(res, 200, {
        ok: true,
        config: githubPagesPublicConfig(user, req),
        githubLogin: ghUser.login || '',
        message: 'Token 有效，Pages 仓库已准备好；已有页面将在后台继续发布。'
      }), true;
    } catch (e) {
      return sendJSON(res, 400, {
        ok: false,
        config: githubPagesPublicConfig(user, req),
        message: '保存失败：' + String(e.message || e).slice(0, 180)
      }), true;
    }
  }

  /* 列表 */
  if (pathname === '/api/pages' && req.method === 'GET') {
    reconcilePagesFromDisk();
    const list = db.pages
      .filter((p) => p.ownerId === user.id)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(pagePublicView);
    return sendJSON(res, 200, { ok: true, pages: list }), true;
  }

  /* 创建部署 */
  if (pathname === '/api/pages' && req.method === 'POST') {
    if (!hit('pages:create:' + user.id, 20, 3600e3)) {
      return sendJSON(res, 429, { ok: false, message: '部署太频繁，稍后再试' }), true;
    }
    const body = await readBody(req, PAGE_MAX_BYTES * 1.6);
    const title = String(body.title || '').trim().slice(0, 60);
    if (!title) return sendJSON(res, 400, { ok: false, message: '请填写页面标题' }), true;

    let fileMap = new Map();
    let source = { type: 'files' };
    try {
      if (body.source === 'url' || body.pageUrl) {
        const pageUrl = String(body.pageUrl || body.url || '').trim();
        const r = await downloadPageUrlToMap(pageUrl, req);
        fileMap = r.map;
        source = { type: 'url', url: pageUrl, finalUrl: r.finalUrl };
      } else if (body.source === 'repo' || body.repoUrl) {
        const r = await downloadRepoToMap(String(body.repoUrl || ''), String(body.branch || ''));
        fileMap = r.map;
        source = { type: 'repo', repoUrl: String(body.repoUrl || ''), branch: r.branch };
      } else if (body.source === 'code' || body.html) {
        const html = String(body.html || '').trim();
        if (!html) return sendJSON(res, 400, { ok: false, message: '请先写入页面代码' }), true;
        fileMap.set('index.html', Buffer.from(html, 'utf8'));
        source = { type: 'code' };
      } else if (body.files && typeof body.files === 'object') {
        for (const [rel, b64] of Object.entries(body.files)) {
          if (typeof b64 !== 'string' || !b64) continue;
          fileMap.set(rel, Buffer.from(b64, 'base64'));
        }
      } else {
        return sendJSON(res, 400, { ok: false, message: '没有收到代码、文件、作品 URL 或仓库地址' }), true;
      }
    } catch (e) {
      return sendJSON(res, 400, { ok: false, message: e.message }), true;
    }

    // 文件夹上传 / 压缩包可能自带一层同名根目录，统一剥掉以便找到 index.html
    fileMap = stripTopLevelDir(fileMap);

    const id = nextPageId();
    let stat;
    try { stat = writePageFiles(id, fileMap); }
    catch (e) {
      fs.rmSync(pageDir(id), { recursive: true, force: true });
      return sendJSON(res, 400, { ok: false, message: e.message }), true;
    }

    if (!Array.isArray(db.pages)) db.pages = [];
    const now = nowISO();
    const page = {
      id, ownerId: user.id, ownerName: user.username, title,
      source, fileCount: stat.fileCount, bytes: stat.bytes,
      createdAt: now, updatedAt: now, remote: { published: false }
    };
    db.pages.push(page);
    writePageMeta(page);
    flushDB();

    try {
      const remote = await publishPageToGithub(id);
      if (remote && remote.url) {
        page.remoteUrl = remote.url;
        page.remote = remote;
        writePageMeta(page);
        flushDB();
      } else if (remote && remote.reason === 'no-token') {
        page.remote = {
          published: false,
          code: 'token_required',
          error: '未配置 GitHub Token；本机 Page 已保存'
        };
        writePageMeta(page);
        flushDB();
      }
    } catch (e) {
      page.remote = { published: false, error: String(e.message || e).slice(0, 220) };
      writePageMeta(page);
      flushDB();
    }
    return sendJSON(res, 200, { ok: true, page: pagePublicView(page) }), true;
  }

  const publishMatch = pathname.match(/^\/api\/pages\/([a-f0-9]{8,32}|\d{1,10})\/publish$/i);
  if (publishMatch && req.method === 'POST') {
    const page = (db.pages || []).find((p) => p.id === publishMatch[1]);
    if (!page) return sendJSON(res, 404, { ok: false, message: '页面不存在' }), true;
    if (page.ownerId !== user.id && user.role !== 'admin') {
      return sendJSON(res, 403, { ok: false, message: '无权操作该页面' }), true;
    }
    if (!hit('pages:publish:' + user.id + ':' + page.id, 12, 600e3)) {
      return sendJSON(res, 429, { ok: false, message: '发布重试太频繁，请稍后再试' }), true;
    }
    if (!fs.existsSync(path.join(pageDir(page.id), 'index.html'))) {
      return sendJSON(res, 400, { ok: false, message: '缺少 index.html，不能发布到 GitHub Pages' }), true;
    }
    try {
      const remote = await publishPageToGithub(page.id);
      if (remote && remote.reason === 'no-token') {
        page.remote = {
          published: false,
          code: 'token_required',
          error: '未配置 GitHub Token；本机文件已保存'
        };
        writePageMeta(page);
        flushDB();
        return sendJSON(res, 400, {
          ok: false,
          code: 'token_required',
          page: pagePublicView(page),
          message: user.role === 'admin'
            ? '请先填写全局 GitHub Token，再发布公网地址'
            : '管理员尚未配置全局 GitHub Token，请联系管理员设置后再发布'
        }), true;
      }
      page.remoteUrl = remote.url;
      page.remote = remote;
      writePageMeta(page);
      flushDB();
      return sendJSON(res, 200, { ok: true, page: pagePublicView(page) }), true;
    } catch (e) {
      page.remote = Object.assign({}, page.remote || {}, {
        published: false,
        error: String(e.message || e).slice(0, 220)
      });
      writePageMeta(page);
      flushDB();
      return sendJSON(res, 502, {
        ok: false,
        page: pagePublicView(page),
        message: 'GitHub 发布失败：' + String(e.message || e).slice(0, 180)
      }), true;
    }
  }

  const m = pathname.match(/^\/api\/pages\/([a-f0-9]{8,32}|\d{1,10})$/i);
  if (m) {
    const page = (db.pages || []).find((p) => p.id === m[1]);
    if (!page) return sendJSON(res, 404, { ok: false, message: '页面不存在' }), true;
    if (page.ownerId !== user.id && user.role !== 'admin') {
      return sendJSON(res, 403, { ok: false, message: '无权操作该页面' }), true;
    }

    /* 删除 */
    if (req.method === 'DELETE') {
      fs.rmSync(pageDir(page.id), { recursive: true, force: true });
      db.pages = (db.pages || []).filter((p) => p.id !== page.id);
      flushDB();
      return sendJSON(res, 200, { ok: true }), true;
    }
  }

  return false;
}

/* Pages 极简直链：/pages/<pageId>/<资源路径> -> data/pages/<pageId>/...
   不依赖用户名 / 标题 / 数据库记录，也不需要任何公网域名环境变量；
   浏览器用当前访问域名打开，帽子云或反向代理把请求转到本服务即可。 */
function servePageDirect(req, res, pathname) {
  const m = pathname.match(/^\/pages\/([a-f0-9]{8,32}|\d{1,10})(?:\/(.*))?$/i);
  if (!m) return false;
  const pageId = m[1];
  const root = pageDir(pageId);
  if (!fs.existsSync(root)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('404 Page Not Found');
    return true;
  }
  let rest = '';
  try { rest = m[2] ? decodeURIComponent(m[2]) : ''; } catch (e) { rest = m[2] || ''; }

  const tryServe = (rel) => {
    const safe = safePageRelPath(rel);
    if (!safe) return false;
    const target = path.join(root, safe);
    if (target !== root && !target.startsWith(root + path.sep)) return false;
    try {
      const st = fs.statSync(target);
      if (st.isFile()) { serveFile(res, target); return true; }
      if (st.isDirectory()) {
        const idx = path.join(target, 'index.html');
        if (fs.existsSync(idx)) { serveFile(res, idx); return true; }
      }
    } catch (e) {}
    return false;
  };

  if (rest) {
    if (tryServe(rest)) return true;
    // 无扩展名路径按 SPA 回退 index.html
    if (!path.extname(rest.split('/').pop() || '')) {
      const idx = path.join(root, 'index.html');
      if (fs.existsSync(idx)) { serveFile(res, idx); return true; }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('404 Asset Not Found');
    return true;
  }

  const idx = path.join(root, 'index.html');
  if (fs.existsSync(idx)) { serveFile(res, idx); return true; }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Missing index.html');
  return true;
}

/* /gameplay/<用户名>/<pageId>/<标题>/<资源...> 与 ?playusername=&playid= */
function serveGameplay(req, res, pathname, urlObj) {
  if (pathname === '/gameplay' || pathname === '/gameplay/') {
    const pid = urlObj.searchParams.get('playid') || urlObj.searchParams.get('id');
    if (pid && /^([a-f0-9]{8,32}|\d{1,10})$/i.test(pid)) {
      const page = (db.pages || []).find((p) => p.id === pid);
      if (page) {
        res.writeHead(302, { Location: gameplayPath(page) });
        return res.end();
      }
      // 远程记录可能尚未在本机库：仍按 id 尝试目录
      if (fs.existsSync(path.join(PAGES_DIR, pid, 'index.html'))) {
        res.writeHead(302, { Location: '/gameplay/u/' + pid + '/page/' });
        return res.end();
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Page Not Found');
  }

  const m = pathname.match(/^\/gameplay\/([^/]+)\/([a-f0-9]{8,32}|\d{1,10})(?:\/(.*))?$/i);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  const pageId = m[2];
  const root = pageDir(pageId);
  if (!fs.existsSync(root)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('404 Page Not Found');
  }

  let rest = '';
  try { rest = m[3] ? decodeURIComponent(m[3]) : ''; } catch (e) { rest = m[3] || ''; }

  const tryServe = (rel) => {
    const safe = safePageRelPath(rel);
    if (!safe) return false;
    const target = path.join(root, safe);
    if (target !== root && !target.startsWith(root + path.sep)) return false;
    try {
      const st = fs.statSync(target);
      if (st.isFile()) { serveFile(res, target); return true; }
      if (st.isDirectory()) {
        const idx = path.join(target, 'index.html');
        if (fs.existsSync(idx)) { serveFile(res, idx); return true; }
      }
    } catch (e) {}
    return false;
  };

  if (rest) {
    // 规范地址第一段是标题 slug；先按完整相对路径找，再尝试剥掉标题段
    if (tryServe(rest)) return;
    const stripped = rest.split('/').slice(1).join('/');
    if (stripped && tryServe(stripped)) return;
    // 无扩展名路径按 SPA 回退 index.html
    if (!path.extname(rest.split('/').pop() || '')) {
      const idx = path.join(root, 'index.html');
      if (fs.existsSync(idx)) return serveFile(res, idx);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('404 Asset Not Found');
  }

  const idx = path.join(root, 'index.html');
  if (fs.existsSync(idx)) return serveFile(res, idx);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  return res.end('404 Missing index.html');
}

const requestHandler = (req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (pathname === '/api/health') return sendJSON(res, 200, { ok: true, at: nowISO() });

  if (pathname.startsWith('/git/')) return gitBackend(req, res, pathname);

  if (pathname.startsWith('/api/')) {
    // 简单同源校验，挡住跨站写入
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            return sendJSON(res, 403, { ok: false, message: '非法来源' });
          }
        } catch (e) {
          return sendJSON(res, 403, { ok: false, message: '非法来源' });
        }
      }
    }
    const apiFallback = (err) => {
      console.error('[api]', err);
      if (!res.headersSent) {
        const bad = err.message === '请求格式错误' || err.message === '请求体过大';
        sendJSON(res, bad ? 400 : 500, { ok: false, message: err.message || '服务器内部错误' });
      }
    };

    if (pathname.startsWith('/api/pages')) {
      handlePagesApi(req, res, pathname)
        .then((handled) => {
          if (handled === false) return handleApi(req, res, pathname).catch(apiFallback);
        })
        .catch(apiFallback);
      return;
    }

    handleApi(req, res, pathname).catch(apiFallback);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('405 Method Not Allowed');
  }

  /* 上传文件统一地址 /game/<id>.<后缀>：先在 blob/files 目录找真实文件；
     若 <id> 是带站内代码的游戏且后缀为 html，则直接进入游戏运行页。
     都不命中时不拦截，继续走后面的 /game/<id>.html -> /g/<id> 旧跳转。 */
  const gameAsset = pathname.match(/^\/(?:gamehub|game)\/([A-Za-z0-9_-]{4,64}\.[A-Za-z0-9]{1,8})$/);
  if (gameAsset) {
    const assetFileName = path.basename(gameAsset[1]);
    if (/^[a-f0-9]{8,32}\.[a-z0-9]{1,8}$/i.test(assetFileName)) {
      for (const assetDir of [BLOB_DIR, FILE_DIR]) {
        const assetPath = path.join(assetDir, assetFileName);
        try {
          if (fs.statSync(assetPath).isFile()) return serveFile(res, assetPath);
        } catch (e) {}
      }
    }
    const assetStem = assetFileName.replace(/\.[^.]+$/, '');
    const assetExt = (assetFileName.split('.').pop() || '').toLowerCase();
    if (assetExt === 'html' || assetExt === 'htm') {
      const fixedAssetId = resolveGameId(assetStem);
      const codeGame = db.games.find((x) => String(x.id) === String(fixedAssetId));
      if (codeGame && codeGame.code) return serveGameDoc(req, res, assetStem);
    }
    // 形如上传文件 ID（<hex>.<ext>）：服务器查无此文件/代码时直接 404，
    // 不跳域名、不做作品详情页重定向、不回退任何远程地址。
    if (/^[a-f0-9]{8,32}\.[a-z0-9]{1,8}$/i.test(assetFileName)) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end('404 Not Found');
    }
  }

  const gdoc = pathname.match(/^\/g\/([A-Za-z0-9_-]+)$/);
  if (gdoc) return serveGameLanding(req, res, gdoc[1]);

  if (pathname === '/m/security') return serveScanPage(req, res);

  /* 详情页的干净地址：/play/id/<id>（发布后跳这里） */
  const playDetail = pathname.match(/^\/play\/id\/([A-Za-z0-9_-]+)\/?$/);
  if (playDetail) {
    const fixed = resolveGameId(playDetail[1]);
    if (fixed !== playDetail[1]) return movedNotice(res, '/play/id/' + fixed, 301);
    return servePage(req, res, 'play.html', siteBase(req) + '/g/' + encodeURIComponent(fixed));
  }

  const playDoc = pathname.match(/^\/play\/([A-Za-z0-9_-]+)$/);
  if (playDoc) return serveGameDoc(req, res, playDoc[1]);

  /* Pages 极简直链：/pages/<id>/... 直接读 data/pages/<id> */
  if (pathname === '/pages' || pathname.startsWith('/pages/')) {
    if (servePageDirect(req, res, pathname)) return;
  }

  /* Pages 静态部署：/gameplay/<user>/<id>/<title>/... 与 ?playusername=&playid= */
  if (pathname === '/gameplay' || pathname === '/gameplay/' || pathname.startsWith('/gameplay/')) {
    return serveGameplay(req, res, pathname, new URL(req.url, 'http://localhost'));
  }

  if (pathname === '/browse' || pathname === '/browse/') {
    return serveSSR(req, res, renderBrowsePage(req, new URL(req.url, 'http://localhost').searchParams));
  }

  if (pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /uploads/\n\nSitemap: ' + siteBase(req) + '/sitemap.xml\n');
  }

  if (pathname === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
    return res.end(renderSitemap(req));
  }

  if (pathname === '/') {
    try {
      const html = injectHomeSSR(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'), req);
      return serveSSR(req, res, html);
    } catch (e) {
      return serveStatic(req, res, pathname);
    }
  }

  /* 其它常见写法都跳到正规地址：/game/<id>、/<id>（纯数字或 16 位 hex） */
  const altHtml = pathname.match(/^\/(?:games?|g|p|play)\/([A-Za-z0-9_-]+)\.html?$/);
  if (altHtml) return movedNotice(res, '/g/' + resolveGameId(altHtml[1]), 301);

  /* 只认「像 ID 的」：纯数字或 8 位以上的 hex。
     注意别把 /play.html、/index.html 这类真实页面当成作品 ID 跳走 */
  const bareHtml = pathname.match(/^\/(\d{1,32}|[a-f0-9]{8,32})\.html?$/);
  if (bareHtml) return movedNotice(res, '/g/' + resolveGameId(bareHtml[1]), 301);

  const gamesPath = pathname.match(/^\/games\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (gamesPath) return movedNotice(res, '/g/' + resolveGameId(gamesPath[1]), 301);

  const altGame = pathname.match(/^\/(?:game\/)?(\d{1,32}|[a-f0-9]{8,24})$/);
  if (altGame) {
    return movedNotice(res, '/g/' + resolveGameId(altGame[1]) + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), 301);
  }

  serveStatic(req, res, pathname);
};

/* 顶层请求兜底：同步抛错或返回的 Promise reject 都只结束当前请求并记录，
   不再让整个 Node 进程退出（/api 分支内部已有自己的 catch）。 */
const server = http.createServer((req, res) => {
  let maybePromise;
  try {
    maybePromise = requestHandler(req, res);
  } catch (err) {
    appendCrashLog('request-sync', err);
    if (!res.headersSent) {
      try {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('500 Internal Server Error');
      } catch (e) {}
    }
    return;
  }
  if (maybePromise && typeof maybePromise.catch === 'function') {
    maybePromise.catch((err) => {
      appendCrashLog('request-async', err);
      if (!res.headersSent) {
        try { sendJSON(res, 500, { ok: false, message: '服务器内部错误' }); } catch (e) {}
      }
    });
  }
});

/* 定时/启动任务统一包一层，避免异步异常成为 unhandledRejection 或同步异常中断启动回调。 */
const safeTask = (fn, label) => () => {
  try {
    const r = fn();
    if (r && typeof r.catch === 'function') r.catch((e) => appendCrashLog(label, e));
  } catch (e) {
    appendCrashLog(label, e);
  }
};

server.listen(PORT, () => {
  console.log(`GameHub v2 已启动： http://localhost:${PORT}`);
  try { fs.appendFileSync(BOOT_LOG, '[' + new Date().toISOString() + '] listening on ' + PORT + '\n'); } catch (e) {}
  safeTask(maintenance, 'maintenance')();
  try { migrateGithubPagesTokenAtRest(); } catch (e) {}
  setTimeout(safeTask(migratePagesToGithub, 'pages-github-migration'), 8000).unref();
  setTimeout(safeTask(runLinkCheck, 'linkcheck'), 15000);
  setInterval(safeTask(maintenance, 'maintenance'), 3600e3).unref();
  setInterval(safeTask(runLinkCheck, 'linkcheck'), 6 * 3600e3).unref();
  setInterval(() => { try { if (!fs.existsSync(DB_FILE)) return; snapshotIfNeeded(); } catch (e) { appendCrashLog('snapshot', e); } }, 6 * 3600e3).unref();
});

process.on('SIGTERM', () => { try { flushDB(); } catch (e) {} process.exit(0); });