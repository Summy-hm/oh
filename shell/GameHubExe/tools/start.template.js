'use strict';
/*
 * GameHub Windows 单文件启动器（支持热更新）。
 * 构建时把 payload/ 文件以 base64 注入 EMBEDDED，并替换 APP_VERSION。
 *
 * 代码目录：<root>/apps/<version>/，current 文件记录当前版本。
 * 启动前从更新清单拉取新版本（失败/无网自动回退），数据始终在 <root>/data。
 * 关闭控制台窗口即停止服务。
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const EMBEDDED = __EMBEDDED_JSON__;
const APP_VERSION = '__APP_VERSION__';
const DEFAULT_PORT = 3000;
const DEFAULT_MANIFEST_URL =
  'https://gitee.com/tot130/oh/raw/main/mobile-update/version.json';

const FILES = [
  'server.js',
  'package.json',
  'public/index.html',
  'public/play.html',
  'public/qr.js'
];

function log() {
  console.log.apply(console, ['[GameHub]'].concat(Array.prototype.slice.call(arguments)));
}

function canWrite(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test-' + process.pid);
    fs.writeFileSync(probe, '1');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}

function resolveDirs() {
  const exeDir = path.dirname(process.execPath);
  const customData = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : '';
  if (!process.env.GAMEHUB_NO_PORTABLE && canWrite(exeDir)) {
    return {
      mode: 'portable',
      root: exeDir,
      appsDir: path.join(exeDir, 'apps'),
      dataDir: customData || path.join(exeDir, 'data')
    };
  }
  const base = path.join(process.env.LOCALAPPDATA ||
    path.join(os.homedir(), 'AppData', 'Local'), 'GameHub');
  return {
    mode: 'localappdata',
    root: base,
    appsDir: path.join(base, 'apps'),
    dataDir: customData || path.join(base, 'data')
  };
}

function releaseEmbedded(dir) {
  fs.mkdirSync(dir, { recursive: true });
  FILES.forEach(function (rel) {
    const b64 = EMBEDDED[rel];
    if (!b64) throw new Error('内嵌文件缺失: ' + rel);
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
  });
}

function isCompleteDir(dir) {
  return !!dir
    && fs.existsSync(path.join(dir, 'server.js'))
    && fs.existsSync(path.join(dir, 'public', 'index.html'));
}

function readCurrent(appsDir) {
  try {
    const name = fs.readFileSync(path.join(appsDir, 'current'), 'utf8').trim();
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) return null;
    const dir = path.join(appsDir, name);
    if (isCompleteDir(dir)) return { dir: dir, version: name };
  } catch (e) {}
  return null;
}

function writeCurrent(appsDir, versionDirName) {
  try { fs.writeFileSync(path.join(appsDir, 'current'), versionDirName); } catch (e) {}
}

function compareVersions(a, b) {
  const pa = String(a).split(/[^0-9A-Za-z]+/);
  const pb = String(b).split(/[^0-9A-Za-z]+/);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    let x = (pa[i] || '0');
    let y = (pb[i] || '0');
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const bx = BigInt(x), by = BigInt(y);
      if (bx < by) return -1;
      if (bx > by) return 1;
    } else {
      const c = x.localeCompare(y);
      if (c !== 0) return c < 0 ? -1 : 1;
    }
  }
  return 0;
}

function httpGet(urlStr, redirects) {
  redirects = redirects == null ? 4 : redirects;
  return new Promise(function (resolve, reject) {
    let url;
    try { url = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'GameHub-Updater/1.0' },
      timeout: 12000
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('重定向次数过多'));
        return resolve(httpGet(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    });
    req.on('timeout', function () { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
  });
}

function manifestUrl(dataDir) {
  if (process.env.GAMEHUB_UPDATE_URL && process.env.GAMEHUB_UPDATE_URL.trim()) {
    return process.env.GAMEHUB_UPDATE_URL.trim();
  }
  try {
    const f = path.join(dataDir, 'update-url.txt');
    if (fs.existsSync(f)) {
      const u = fs.readFileSync(f, 'utf8').trim();
      if (u) return u;
    }
  } catch (e) {}
  return DEFAULT_MANIFEST_URL;
}

async function prepareCodeDir(dirs) {
  fs.mkdirSync(dirs.appsDir, { recursive: true });
  const builtinDir = path.join(dirs.appsDir, APP_VERSION);

  // 每次启动都保证当前 EXE 内置版本完整；覆盖安装到新版本时，
  // 即使旧 apps/current 仍可用，也先切换到随 EXE 发布的完整源码目录。
  if (!isCompleteDir(builtinDir)) {
    releaseEmbedded(builtinDir);
  }

  let cur = readCurrent(dirs.appsDir);
  if (!cur
      || !isCompleteDir(cur.dir)
      || compareVersions(APP_VERSION, cur.version) > 0) {
    writeCurrent(dirs.appsDir, APP_VERSION);
    cur = { dir: builtinDir, version: APP_VERSION };
  }

  try {
    const mUrl = manifestUrl(dirs.dataDir);
    const manifest = JSON.parse((await httpGet(mUrl)).toString('utf8'));
    const remoteVer = String(manifest.version || '').trim();
    if (!remoteVer || compareVersions(remoteVer, cur.version) <= 0) {
      return cur.dir;
    }
    log('发现新版本 ' + remoteVer + '，正在更新…');

    const pkgName = manifest.package || 'gamehub-package.json';
    const pkgUrl = /^https?:\/\//.test(pkgName)
      ? pkgName
      : new URL(pkgName, mUrl).toString();
    const pkgBuf = await httpGet(pkgUrl);

    if (manifest.sha256) {
      const actual = crypto.createHash('sha256').update(pkgBuf).digest('hex');
      if (actual.toLowerCase() !== String(manifest.sha256).toLowerCase()) {
        throw new Error('更新包校验失败');
      }
    }

    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    const files = pkg.files || {};
    const safe = remoteVer.replace(/[^0-9A-Za-z._-]/g, '_');
    const tmp = path.join(dirs.appsDir, safe + '.tmp');
    const next = path.join(dirs.appsDir, safe);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });

    Object.keys(files).forEach(function (rel) {
      if (!rel || rel.indexOf('..') >= 0 || rel.startsWith('/')) return;
      const dest = path.join(tmp, rel);
      if (path.relative(tmp, dest).startsWith('..')) return;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(files[rel], 'base64'));
    });
    if (!isCompleteDir(tmp)) {
      throw new Error('更新包不完整（缺少 server.js 或 public/index.html）');
    }
    fs.rmSync(next, { recursive: true, force: true });
    fs.renameSync(tmp, next);
    writeCurrent(dirs.appsDir, safe);
    log('已更新到 ' + remoteVer + '。');
    return next;
  } catch (e) {
    log('更新检查未完成，使用当前版本启动。');
    return cur.dir;
  }
}

function isPortOpen(port, timeoutMs) {
  return new Promise(function (resolve) {
    const sock = new net.Socket();
    let done = false;
    const finish = function (v) {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) {}
      resolve(v);
    };
    sock.setTimeout(timeoutMs || 500);
    sock.once('connect', function () { finish(true); });
    sock.once('timeout', function () { finish(false); });
    sock.once('error', function () { finish(false); });
    sock.connect(port, '127.0.0.1');
  });
}

function waitForServer(port, totalMs) {
  const deadline = Date.now() + totalMs;
  function tick() {
    return isPortOpen(port, 500).then(function (open) {
      if (open) return true;
      if (Date.now() > deadline) return false;
      return new Promise(function (r) { setTimeout(r, 400); }).then(tick);
    });
  }
  return tick();
}

function openBrowser(url) {
  try {
    spawn('cmd.exe', ['/c', 'start', '""', url], {
      detached: true, stdio: 'ignore'
    }).unref();
  } catch (e) {
    log('无法自动打开浏览器，请手动访问 ' + url);
  }
}

function waitEnterAndExit(code) {
  try {
    process.stdin.resume();
    process.stdin.once('data', function () { process.exit(code); });
  } catch (e) {
    setTimeout(function () { process.exit(code); }, 30000);
  }
}

async function main() {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const dirs = resolveDirs();

  try {
    fs.mkdirSync(dirs.dataDir, { recursive: true });
  } catch (e) {
    console.error('[GameHub] 数据目录不可写: ' + dirs.dataDir, e);
    waitEnterAndExit(1);
    return;
  }

  if (await isPortOpen(port)) {
    log('端口 ' + port + ' 已有服务响应，直接打开浏览器。');
    openBrowser('http://localhost:' + port);
    setTimeout(function () { process.exit(0); }, 800);
    return;
  }

  let appDir;
  try {
    appDir = await prepareCodeDir(dirs);
  } catch (e) {
    console.error('[GameHub] 准备程序文件失败：', e);
    waitEnterAndExit(1);
    return;
  }

  process.env.PORT = String(port);
  process.env.DATA_DIR = dirs.dataDir;
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  process.env.GAMEHUB_MODE = dirs.mode;

  console.log('');
  console.log('  ============================================');
  console.log('   GameHub 本地版 v' + APP_VERSION + '  (Windows)');
  console.log('  --------------------------------------------');
  console.log('   访问地址 : http://localhost:' + port);
  console.log('   数据目录 : ' + dirs.dataDir);
  console.log('   停止服务 : 直接关闭本窗口');
  console.log('  ============================================');
  console.log('');

  waitForServer(port, 60000).then(function (ok) {
    if (ok) openBrowser('http://localhost:' + port);
    else log('等待服务启动超时，请查看上方日志。');
  });

  try {
    require(path.join(appDir, 'server.js'));
  } catch (e) {
    console.error('[GameHub] 服务启动失败：');
    console.error(e && e.stack ? e.stack : e);
    console.error('');
    console.error('按回车键退出...');
    waitEnterAndExit(1);
  }
}

main();
