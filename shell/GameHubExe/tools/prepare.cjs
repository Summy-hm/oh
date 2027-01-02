/* 构建预处理：注入内嵌资源生成 SEA 入口，并替换 node.exe 图标/版本信息。 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, 'work');
const VERSION = process.env.GAMEHUB_VERSION || '2.11.9';
const VERSION_PARTS = VERSION.split('.').map((n) => Number.parseInt(n, 10) || 0);
const WIN_VERSION = [VERSION_PARTS[0], VERSION_PARTS[1], VERSION_PARTS[2], VERSION_PARTS[3] || 0];

// 1) 把 payload 文件转 base64 注入启动模板；递归收集完整 public，避免漏打包 jsqr.js 等静态资源。
const FILES = ['server.js', 'package.json'];
function collectPublicFiles(relDir) {
  const absDir = path.join(ROOT, 'payload', relDir);
  if (!fs.existsSync(absDir)) return;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? relDir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      collectPublicFiles(rel);
    } else if (rel.startsWith('public/')) {
      FILES.push(rel.split(path.sep).join('/'));
    }
  }
}
collectPublicFiles('public');
FILES.sort();
const embedded = {};
for (const rel of FILES) {
  embedded[rel] = fs.readFileSync(path.join(ROOT, 'payload', rel)).toString('base64');
}
let tpl = fs.readFileSync(path.join(ROOT, 'tools', 'start.template.js'), 'utf8');
tpl = tpl
  .replace('__EMBEDDED_JSON__', JSON.stringify(embedded))
  .replaceAll('__APP_VERSION__', VERSION);
const bundlePath = path.join(WORK, 'start.bundle.js');
fs.writeFileSync(bundlePath, tpl);
console.log('[1/3] start.bundle.js', fs.statSync(bundlePath).size, 'bytes');

// 2) SEA 配置（关闭 snapshot/codecache，最大化跨小版本兼容性）
const seaConfig = {
  main: bundlePath,
  output: path.join(WORK, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false
};
fs.writeFileSync(path.join(WORK, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
console.log('[2/3] sea-config.json written');

// 3) 替换 node.exe 图标与版本资源
const workRequire = createRequire(path.join(WORK, 'package.json'));
const ResEdit = workRequire('resedit');
const srcExe = path.join(WORK, 'node-orig.exe');
const icoPath = path.join(WORK, 'gamehub.ico');
const dstExe = path.join(WORK, 'node-res.exe');

const exe = ResEdit.NtExecutable.from(fs.readFileSync(srcExe), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);

const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const iconId = groups.length ? groups[0].id : 1;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  iconId,
  1033,
  iconFile.icons.map((i) => i.data)
);

let vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
if (!vi) vi = ResEdit.Resource.VersionInfo.createEmpty();
vi.setFileVersion(...WIN_VERSION);
vi.setProductVersion(...WIN_VERSION);
vi.setStringValues({
  1033: {
    ProductName: 'GameHub',
    FileDescription: 'GameHub 本地服务器版',
    CompanyName: 'GameHub',
    OriginalFilename: 'Gamehub_v' + VERSION + '.exe',
    ProductVersion: VERSION,
    FileVersion: VERSION
  }
});
vi.outputToResourceEntries(res.entries);

res.outputResource(exe);
fs.writeFileSync(dstExe, Buffer.from(exe.generate()));
console.log('[3/3] node-res.exe', fs.statSync(dstExe).size, 'bytes (icon+version)');
