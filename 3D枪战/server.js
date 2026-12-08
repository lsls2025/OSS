// ============ 3D 射击 · 联机后端（房间版）============
// 端口：1008（对外经反向代理 /ws 暴露；可用 PORT 环境变量覆盖）
// 职责：① 本地/兜底静态文件服务 ② 提供 /ws 多人 WebSocket（按房间隔离）
//
// 房间机制：
//   客户端 hello 报文带 room 字段（房间码）。同一房间内的玩家互相可见、
//   实时同步状态、共享同一份倒计时与榜单；不同房间之间完全隔离。
//   没有带 room 或房间码为空，则落入 MAIN 默认房间，行为与旧版单大厅一致。
//   房间码由客户端生成（6 位，去掉易混字符），服务端按码建/取房间。
//
// 部署（nginx 反代，域名为 3d.aurorachat.asia）：
//   location /ws {
//     proxy_pass http://127.0.0.1:1008;
//     proxy_http_version 1.1;
//     proxy_set_header Upgrade $http_upgrade;
//     proxy_set_header Connection "upgrade";
//     proxy_set_header Host $host;
//   }
// 1008 同时托管 index.html 等静态资源；生产也可由 nginx 直接托管静态、仅反代 /ws。
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const WebSocketServer = require('ws').WebSocketServer;

const PORT = process.env.PORT || 1008;
const RESPAWN_MODE = true;   // 重生模式：玩家死亡后按客户端升级倒计时重生，不再靠"团灭"判胜
const CAR_HP_MAX = 1600;     // 娱乐场载具血量（服务端统一记账，全房间一致）
const DOOR_HP_MAX = 200;     // 吃鸡图街区木门血量（与客户端 BldDoor.HP_MAX 对齐）
const DOOR_DMG_CAP = 60;     // 单发最多扣这么多：一条伪造报文最多啃一颗血的量级
const TIRE_HP_MAX = 260;     // 每条轮胎独立血量，掉到 0 客户端就把那条胎隐藏
/* 车辆出生点（与客户端 CAR_SPAWNS 一致）：被摧毁 5 秒后回这里刷新 */
const CAR_SPAWNS_SRV = [
  { x: 11, z: 0,  yaw:  Math.PI/2 },
  { x: -11, z: 0, yaw: -Math.PI/2 },
  { x: 0,  z: 13, yaw: 0 }
];
const PUBLIC_DIR = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

/* ================= 静态资源：瘦身 + 预压缩 + ETag/304 =================
   带宽账（为什么这么写）：
     · 旧策略是 no-store —— 玩家每次进服 / 每次刷新都要完整重下 397 KB(gzip)，
       6 Mbps 的机器上 10 个人同时进服就是 3.97 MB，排队就是这么来的。
     · 现在改成 no-cache + ETag：内容没变就只回一个约 200 字节的 304；
       内容一变 ETag 跟着变，浏览器自动拉新版 —— "改完刷新就生效"依然成立，
       玩家永远不需要清缓存。
     · index.html 只发瘦身版（剥注释，代码一字不改）：gzip 392→196 KB，br 286→147 KB。
       行号严格对齐，每个内联脚本都过一遍 vm 语法编译，任何一步不对立即回退原文。
     · 压缩结果常驻内存，运行时零 CPU 开销；只有 mtime/size 变了才重建。 */
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
const BR_OK = typeof zlib.brotliCompress === 'function' &&
              typeof zlib.constants.BROTLI_PARAM_QUALITY === 'number';

/* 瘦身模块（可选）。requires 失败或运行时抛错都只会导致"发原文"，不会影响服务。 */
let htmlMinifier = null;
try {
  const mm = require(path.join(__dirname, 'tools', 'minify_html.js'));
  if (mm && typeof mm.minifyHtml === 'function') {
    htmlMinifier = (html) => {
      const out = mm.minifyHtml(html);
      if (typeof mm.verify === 'function') mm.verify(html, out);   // 行数必须一致
      return out;
    };
  }
} catch (e) {
  console.warn('[static] 瘦身模块不可用，将直接发送原文：' + e.message);
}

function cacheControlFor(filePath){
  if (path.basename(filePath) === 'three.min.js') return 'public, max-age=31536000, immutable';
  /* 入口 HTML：no-cache + ETag —— 内容没变时只回约 200 字节的 304，
     重复进服秒开；内容一变 ETag 跟着变，浏览器自动拉新版。
     代价：微信内置浏览器 / 部分安卓 WebView 可能短暂吃旧副本不回来问。
     更新代码后若要强制全员刷新：临时把这里改回 no-store 重启一次，
     等所有人都拿到新页面后再改回来即可。 */
  if (path.extname(filePath).toLowerCase() === '.html') return 'no-cache, must-revalidate';
  /* 其余静态资源：no-cache = 可以存，但每次用之前必须拿 ETag 问一次。 */
  return 'no-cache, must-revalidate';
}

const gzipAsync = (buf) => new Promise((ok, no) =>
  zlib.gzip(buf, { level: 9 }, (e, r) => (e ? no(e) : ok(r))));
const brotliAsync = (buf) => new Promise((ok, no) => {
  if (!BR_OK) return ok(null);
  const opts = { params: {} };
  opts.params[zlib.constants.BROTLI_PARAM_QUALITY] = 11;
  if (zlib.constants.BROTLI_PARAM_SIZE_HINT !== undefined) {
    opts.params[zlib.constants.BROTLI_PARAM_SIZE_HINT] = buf.length;
  }
  zlib.brotliCompress(buf, opts, (e, r) => (e ? no(e) : ok(r)));
});

const assetCache = new Map();     // 绝对路径 -> { mtimeMs, size, raw, gzip, br, etagBase, type, minified }
const assetPending = new Map();   // 并发请求同一文件时只压缩一次

async function loadAsset(filePath){
  const st = await fs.promises.stat(filePath);
  const hit = assetCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  if (assetPending.has(filePath)) return assetPending.get(filePath);

  const job = (async () => {
    const raw0 = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    let raw = raw0;
    let minified = false;
    if (ext === '.html' && htmlMinifier) {
      try {
        raw = Buffer.from(htmlMinifier(raw0.toString('utf8')), 'utf8');
        minified = true;
      } catch (e) {
        console.warn('[static] ' + path.basename(filePath) + ' 瘦身失败，回退原文：' + e.message);
        raw = raw0;
      }
    }
    const compressible = COMPRESSIBLE.has(ext);
    const [gzBuf, brBuf] = await Promise.all([
      compressible ? gzipAsync(raw).catch(() => null) : null,
      compressible ? brotliAsync(raw).catch(() => null) : null
    ]);
    const item = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      gzip: gzBuf,
      br: brBuf,
      /* ETag 基于"实际要发的字节"，瘦身版变了就会换号 */
      etagBase: '"' + crypto.createHash('sha1').update(raw).digest('base64')
        .replace(/[^A-Za-z0-9]/g, '').slice(0, 20) + '"',
      type: MIME[ext] || 'application/octet-stream',
      minified
    };
    assetCache.set(filePath, item);
    return item;
  })().finally(() => assetPending.delete(filePath));

  assetPending.set(filePath, job);
  return job;
}

/* 按 Accept-Encoding 挑最优编码（尊重 q 值；q=0 视为不支持） */
function pickEncoding(req, item){
  if (!item.gzip && !item.br) return null;
  const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!ae) return null;
  const qOf = (name) => {
    const m = ae.match(new RegExp('(?:^|,)\\s*' + name + '\\s*(?:;\\s*q=([0-9.]+))?'));
    if (!m) return null;
    return m[1] === undefined ? 1 : parseFloat(m[1]);
  };
  const cands = [];
  const qBr = item.br ? qOf('br') : null;
  const qGz = item.gzip ? qOf('gzip') : null;
  if (qBr) cands.push(['br', qBr]);
  if (qGz) cands.push(['gzip', qGz]);
  if (!cands.length) return null;
  cands.sort((a, b) => b[1] - a[1]);
  return cands[0][1] > 0 ? cands[0][0] : null;
}

function isNotModified(req, etag){
  const inm = req.headers['if-none-match'];
  if (!inm) return false;
  const t = String(inm).trim();
  if (t === '*') return true;
  return t.split(',').some((s) => {
    const v = s.trim();
    return v === etag || v === 'W/' + etag;
  });
}

async function serveStatic(req, res, filePath){
  let item;
  try {
    item = await loadAsset(filePath);
  } catch (e) {
    if (e && e.code === 'ENOENT') { res.writeHead(404).end('Not Found'); return; }
    res.writeHead(500).end('Internal Error');
    return;
  }
  const enc = pickEncoding(req, item);
  const body = enc === 'br' ? item.br : enc === 'gzip' ? item.gzip : item.raw;
  const etag = item.etagBase.slice(0, -1) + '-' + (enc || 'id') + '"';
  const common = {
    'Cache-Control': cacheControlFor(filePath),
    'ETag': etag,
    'Vary': 'Accept-Encoding',
    'Access-Control-Allow-Origin': '*'
  };
  if (isNotModified(req, etag)) {
    res.writeHead(304, common);
    res.end();
    return;
  }
  const headers = Object.assign({}, common, {
    'Content-Type': item.type,
    'Content-Length': body.length,
    /* 原始（解压后）字节数：前端下载进度条按这个算百分比。
       fetch 拿到的是解压后的数据流，而 Content-Length 是压缩后的大小，
       只看 Content-Length 会让进度提前跑满。 */
    'X-Raw-Length': item.raw.length,
    'X-Min': item.minified ? '1' : '0'
  });
  if (enc) headers['Content-Encoding'] = enc;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------- 静态文件服务（本地测试 / 兜底） ----------
/* ============================== 账号系统 ==============================
   设计取舍（为什么这么写）：
    · 账号存本机 JSON（data/accounts.json），不是只放内存 —— 重启/重新部署不丢号，
      这才是"持久化"的全部含义；文件不存在就自动建，不需要手动初始化。
      所有需要落盘的东西统一放 data/ 目录（用户、以后的对局记录都在这里），
      根目录只放代码，不会散一地 json。
     · 密码不落盘：scrypt(每个号独立随机盐) 摘要 + timingSafeEqual 比较。
       就算 accounts.json 被拖走也拿不到原密码。
     · 登录成功发一个随机 token（存客户端 localStorage），之后每次开局的 hello
       都带它做校验。服务端可以随时删 token、或给账号打 banned 标记 ——
       下一次校验就失效，客户端被踢回登录页。
     · 写盘用"临时文件 + rename"：断电/被 kill 也不会留下半截 JSON；
       连续变动合并 400ms 再写，避免高频登录把磁盘刷爆。
     · scrypt 用异步版本：同步版会阻塞事件循环 60ms+，对局里的 15Hz 状态同步
       会被它卡出一次可感知的顿挫。
   ==================================================================== */
/* ---------- 数据目录：所有落盘的东西都在 data/ 下 ----------
   data/accounts.json  账号（用户 + 会话 token）
   data/               以后的对局记录、封禁表之类也放这里，按文件名分
   根目录只放代码和前端静态文件，不散落 json。目录不存在会自动创建。 */
/* 数据目录：永远只读项目上一层（和代码目录物理隔离 —— 重传/整体覆盖代码都不会碰到用户数据）。
   上一层没有 data 就地新建空库。
   注意：这里刻意【不做】"项目内有 data 就搬上来"的兜底 —— 万一哪天忘了把真库传到上一层，
   项目根目录里残留的旧库会被自动抬上去，把上一层的好数据盖掉。宁可空库，也不冒这个险。 */
const PROJECT_DIR = __dirname;
const DATA_DIR = process.env.BATTLE_DATA_DIR
  ? path.resolve(process.env.BATTLE_DATA_DIR)
  : path.join(PROJECT_DIR, '..', 'data');
/* 项目内若还留着旧 data：只提示一句，绝不读取、绝不移动。 */
(function warnStaleProjectData(){
  if (process.env.BATTLE_DATA_DIR) return;
  const inside = path.join(PROJECT_DIR, 'data');
  if (path.resolve(inside) === path.resolve(DATA_DIR)) return;
  if (fs.existsSync(inside)) {
    console.log('[data] 检测到项目内还留着旧 data（不会读取、不会移动，建议手动删除）：' + inside);
  }
})();
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
function ensureDataDir(){
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); }
  catch (e) { console.warn('[data] 目录创建失败：' + e.message); return false; }
  return true;
}
ensureDataDir();
console.log('[data] 数据目录 → ' + DATA_DIR + (process.env.BATTLE_DATA_DIR ? '（BATTLE_DATA_DIR 指定）' : '（项目上一层）'));
/* 备份目录：与 data/ 物理隔离，避免 data/ 被清/损坏时备份也跟着没。
   默认放在项目上一级 battle_backup；可用环境变量 BATTLE_BACKUP_DIR 覆盖
   （Linux 服务器建议指定绝对路径，如 /var/backups/battle，确保有写权限） */
const BACKUP_DIR = process.env.BATTLE_BACKUP_DIR
  ? path.resolve(process.env.BATTLE_BACKUP_DIR)
  : path.join(__dirname, '..', 'battle_backup');
function ensureBackupDir(){
  try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); return true; }
  catch (e) { console.warn('[backup] 备份目录创建失败：' + e.message); return false; }
}
ensureBackupDir();
console.log('[backup] 账号备份目录 → ' + BACKUP_DIR);
const ACC_BACKUP_SLOTS = 3;     // 最多保留三轮注册快照
let ACC_BACKUP_SEQ = 0;         // 自增计数，对槽数取模决定写哪个文件（循环覆盖最前面的）

const TOKEN_TTL = 30 * 24 * 3600 * 1000;      // token 30 天不用就作废（每次校验滑动续期）
const ACC = { users: Object.create(null), tokens: Object.create(null),
              saveT: 0, fails: new Map() };
let ACC_LOADED = false;     // 是否成功从磁盘加载（空库或满库都算成功）
let ACC_CORRUPT = false;    // 上次加载是否因文件损坏失败（此时禁止用空库覆盖磁盘文件）

function accKey(name){ return String(name || '').trim().toLowerCase(); }

function accLoad(){
  try {
    const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
    const j = JSON.parse(raw.replace(/^\uFEFF/, ''));   // 记事本另存会带 BOM，先剥掉
    if (j && typeof j === 'object'){
      if (j.users && typeof j.users === 'object') ACC.users = j.users;
      if (j.tokens && typeof j.tokens === 'object') ACC.tokens = j.tokens;
    }
    ACC_LOADED = true;
    ACC_CORRUPT = false;
  } catch (e) {
    if (e.code === 'ENOENT'){
      // 文件本就不存在：首次启动，空库合法，允许后续创建
      ACC_LOADED = true;
      ACC_CORRUPT = false;
    } else {
      // 文件存在但损坏：绝不用空库覆盖！把损坏文件挪到 .corrupt 备份，并拒绝写盘
      ACC_CORRUPT = true;
      ACC_LOADED = false;
      console.error('[data] ✗ accounts.json 损坏，已停止用空库覆盖！原文件保留为 ' + ACCOUNTS_FILE + '.corrupt');
      try { fs.renameSync(ACCOUNTS_FILE, ACCOUNTS_FILE + '.corrupt.' + Date.now()); } catch (_) {}
    }
  }
  /* 旧「用户名 + 密码」体系的账号一律不兼容：启动即整体清理，只保留 seat:NN 座位账号，
     连同它们名下的登录凭证一起删，账号库里不留任何登不进去的僵尸数据。 */
  let purged = 0;
  for (const k of Object.keys(ACC.users)){
    const u = ACC.users[k];
    if (/^seat:\d{1,2}$/.test(k) && u && Number.isInteger(u.seat)
        && u.seat >= 1 && u.seat <= ROSTER_MAX_SEAT) continue;
    delete ACC.users[k];
    purged++;
  }
  if (purged){
    for (const tk of Object.keys(ACC.tokens)){
      const t = ACC.tokens[tk];
      if (!t || !ACC.users[t.u]) delete ACC.tokens[tk];
    }
    console.log('[auth] 已清理旧账号 ' + purged + ' 个（用户名+密码体系不再兼容）');
  }
  /* 顺手清掉老数据里的数字 ID（账号身份只看座号）。 */
  let idStripped = 0;
  for (const k of Object.keys(ACC.users)){
    const u = ACC.users[k];
    if (u && u.id !== undefined){ delete u.id; idStripped++; }
  }
  if (purged || idStripped) accWriteNow();
  const keys = Object.keys(ACC.users);
  if (keys.length) console.log('[auth] 载入账号 ' + keys.length + ' 个（按座号索引）、会话 '
    + Object.keys(ACC.tokens).length + ' 个');
  else console.log('[auth] 账号库为空；账号会在首次登录时按座号自动建立');
}
function accWriteNow(){
  if (ACC_CORRUPT){
    // 账号库曾损坏：任何写操作都拒绝，避免空库把已备份的原文件覆盖掉
    console.warn('[auth] 账号库处于损坏保护状态，拒绝写盘；请先人工恢复 data/accounts.json');
    return;
  }
  if (ACC.saveT){ clearTimeout(ACC.saveT); ACC.saveT = 0; }
  const tmp = ACCOUNTS_FILE + '.tmp';
  const body = JSON.stringify({ v: 3, users: ACC.users, tokens: ACC.tokens }, null, 1);
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, ACCOUNTS_FILE);         // 原子替换
  } catch (e) { console.warn('[auth] 账号写盘失败：' + e.message); }
}
function accSave(){
  if (ACC_CORRUPT) return;   // 损坏保护：根本不排写盘
  if (ACC.saveT) return;
  ACC.saveT = setTimeout(accWriteNow, 400);
}
/* 注册即快照：每成功注册一人，就把整个账号库完整备份到上级备份目录的一个槽位；
   最多保留 ACC_BACKUP_SLOTS 轮，越往后写的越覆盖最前面的（循环缓冲），始终保留最近三轮。 */
function accBackupSnapshot(){
  if (ACC_CORRUPT) return;                  // 损坏态不备份空库，避免污染备份
  if (!ensureBackupDir()) return;
  const slot = (++ACC_BACKUP_SEQ) % ACC_BACKUP_SLOTS;   // 0,1,2 循环
  const file = path.join(BACKUP_DIR, 'accounts.backup.' + (slot + 1) + '.json');
  const tmp = file + '.tmp';
  const body = JSON.stringify({ v: 3, users: ACC.users, tokens: ACC.tokens }, null, 1);
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);               // 同样原子替换，避免半截
    console.log('[backup] 注册快照 #' + ACC_BACKUP_SEQ + ' → ' + file);
  } catch (e) { console.warn('[backup] 快照写盘失败：' + e.message); }
}

/* ============================== 学生名单 ==============================
   登录凭证只有两样：座号 + 出生月日（身份证第 11–14 位 MMdd）。
   名单不写死在代码里，落盘在 data/roster.json，后台「名单管理」可增删改；
   项目根目录的 roster.json 只是首次启动时复制过去的初始名单，
   之后一切以 data/roster.json 为准（后台改的就是它）。
   ==================================================================== */
const ROSTER_FILE = path.join(DATA_DIR, 'roster.json');
const ROSTER_SEED = path.join(__dirname, 'roster.json');
const ROSTER_MAX_SEAT = 60;       // 座号只可能是 1–60，两位数
const ADMIN_SEAT = 57;            // 管理员 = 座号 57（演示账号）
let ROSTER = Object.create(null); // seat -> { seat, name, id, birth }
let ROSTER_CORRUPT = false;       // 名单文件损坏时禁止写盘，避免把原文件盖成空表

const ID_WEIGHT = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';
/* 身份证（去掉 G/L 前缀的 18 位）校验位：任意一位抄错都会在这里暴露 */
function rosterIdOk(id){
  if (!/^\d{17}[0-9X]$/.test(id)) return false;
  let s = 0;
  for (let i = 0; i < 17; i++) s += (id.charCodeAt(i) - 48) * ID_WEIGHT[i];
  return ID_CHECK[s % 11] === id.charAt(17);
}
/* 出生月日 4 位：月 1–12，日 1–31（按月份实际天数，2 月给 29 天） */
function rosterBirthOk(md){
  if (!/^\d{4}$/.test(md)) return false;
  const m = parseInt(md.slice(0, 2), 10), d = parseInt(md.slice(2), 10);
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}
/* 规范一条名单记录：座号 1–60、姓名非空、身份证可选（有就必须过校验位）。
   身份证存在时生日以身份证为准，同时跟手填的生日对一遍，防止两边不一致。 */
function rosterCleanEntry(o){
  if (!o || typeof o !== 'object') return { ok: false, err: 'seat' };
  const seat = parseInt(o.seat, 10);
  if (!Number.isInteger(seat) || seat < 1 || seat > ROSTER_MAX_SEAT) return { ok: false, err: 'seat' };
  const name = String(o.name == null ? '' : o.name).replace(/\s+/g, ' ').trim();
  if (!name || name.length > 20) return { ok: false, err: 'name' };
  const rawId = String(o.id == null ? '' : o.id).replace(/[\s\-]/g, '').toUpperCase();
  const rawBirth = String(o.birth == null ? '' : o.birth).replace(/\D/g, '');
  let id = '', birth = '';
  if (rawId){
    id = /^[GL]/.test(rawId) ? rawId.slice(1) : rawId;
    if (!rosterIdOk(id)) return { ok: false, err: 'id' };
    birth = id.slice(10, 14);
    if (rawBirth && rawBirth !== birth) return { ok: false, err: 'birthdiff' };
  } else {
    if (!rosterBirthOk(rawBirth)) return { ok: false, err: 'birth' };
    birth = rawBirth;
  }
  return { ok: true, entry: { seat, name, id, birth } };
}
function rosterSorted(){
  return Object.keys(ROSTER).map((k) => ROSTER[k]).sort((a, b) => a.seat - b.seat);
}
function rosterSaveNow(){
  if (ROSTER_CORRUPT){
    console.warn('[roster] 名单文件曾损坏，拒绝覆盖；请先人工恢复 ' + ROSTER_FILE);
    return false;
  }
  const tmp = ROSTER_FILE + '.tmp';
  const body = JSON.stringify({ v: 1, adminSeat: ADMIN_SEAT, items: rosterSorted() }, null, 1);
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, ROSTER_FILE);      // 原子替换，断电不留半截文件
    return true;
  } catch (e) {
    console.warn('[roster] 写盘失败：' + e.message);
    return false;
  }
}
function rosterLoad(){
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT'){
      /* 首次启动：把项目里的初始名单复制到 data/，之后只读 data/ 这份 */
      try {
        const seed = JSON.parse(fs.readFileSync(ROSTER_SEED, 'utf8').replace(/^\uFEFF/, ''));
        j = { items: seed.items || [] };
        console.log('[roster] 首次启动：用项目内初始名单初始化 data/roster.json');
      } catch (e2) {
        console.warn('[roster] 初始名单缺失（' + ROSTER_SEED + '）：' + e2.message);
      }
    } else {
      ROSTER_CORRUPT = true;
      console.error('[roster] ✗ 名单文件损坏，禁止写盘；请人工修复 ' + ROSTER_FILE);
    }
  }
  const map = Object.create(null);
  if (j && Array.isArray(j.items)){
    for (const raw of j.items){
      const r = rosterCleanEntry(raw);
      if (r.ok) map[r.entry.seat] = r.entry;
      else console.warn('[roster] 跳过一条不合法记录：' + JSON.stringify(raw) + '（' + r.err + '）');
    }
  }
  ROSTER = map;
  if (!ROSTER_CORRUPT && !fs.existsSync(ROSTER_FILE)) rosterSaveNow();
  console.log('[roster] 名单载入 ' + Object.keys(ROSTER).length + ' 人　管理员座号 ' + ADMIN_SEAT);
}
function rosterFind(seat){
  const n = parseInt(seat, 10);
  return Number.isInteger(n) ? (ROSTER[n] || null) : null;
}
function accIsAdmin(u){ return !!(u && Number(u.seat) === ADMIN_SEAT); }
function accSeatKey(seat){ return 'seat:' + String(seat).padStart(2, '0'); }

/* ============================== 对局战绩 ==============================
   每打完一局（publishRank 那一刻）往 data/matches.json 落一条记录：
   时间、房间、玩法/地图、本局时长、每个参赛者的击杀/爆头/命中率。
   文件只保留最近 MATCH_KEEP 场，避免无限增长。后台「战绩」页签读它。
   落盘同样走"临时文件 + rename"，断电不会留下半截 JSON。 */
const MATCHES_FILE = path.join(DATA_DIR, 'matches.json');
const MATCH_KEEP = 500;
let MATCHES = [];
function matchesLoad(){
  try {
    const j = JSON.parse(fs.readFileSync(MATCHES_FILE, 'utf8').replace(/^\uFEFF/, ''));
    MATCHES = (j && Array.isArray(j.items)) ? j.items : [];
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[match] 战绩文件读取失败：' + e.message);
    MATCHES = [];
  }
  console.log('[match] 战绩载入 ' + MATCHES.length + ' 场');
}
function matchesSaveNow(){
  const tmp = MATCHES_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, items: MATCHES }, null, 1));
    fs.renameSync(tmp, MATCHES_FILE);
  } catch (e) { console.warn('[match] 战绩写盘失败：' + e.message); }
}
/* 把一局的结果记下来。掉线保留的人也算参赛者（他占着位置、也吃了伤害），
   记录里标 offline 只是给后台一个提示，不影响数据。 */
function recordMatch(room, extra){
  /* 同一局只落一条：团竞/爆破/开发者结算可能从多条路径走到这里 */
  const seq = room.matchSeq || 0;
  if (room.recordedSeq === seq) return;
  room.recordedSeq = seq;
  const now = Date.now();
  const ex = extra || {};
  const bm = room.bombMatch;
  const tdm = room.tdm;
  const scoreA = (ex.scoreA != null) ? (ex.scoreA | 0)
               : (ex.tdmA != null) ? (ex.tdmA | 0) : (tdm ? (tdm.a | 0) : 0);
  const scoreB = (ex.scoreB != null) ? (ex.scoreB | 0)
               : (ex.tdmB != null) ? (ex.tdmB | 0) : (tdm ? (tdm.b | 0) : 0);
  const winner = (ex.winner === 'A' || ex.winner === 'B') ? ex.winner : null;
  const players = [...room.players.values()].map((p) => ({
    seat: p.seat || 0,
    name: p.name || '',
    team: p.team || null,
    kills: p.kills | 0,
    deaths: p.deaths | 0,
    headshots: p.headshots | 0,
    shots: p.shots | 0,
    hits: p.hits | 0,
    offline: p.offline ? 1 : 0
  })).concat((room.leftStats || []).slice());   // 中途退出的也保留数据
  if (!players.length) return;
  MATCHES.unshift({
    t: now,
    room: room.code,
    rtype: room.rtype || 'normal',
    map: room.map || '',
    mode: room.gameMode || 'bomb',
    dur: room.matchStartAt ? Math.max(0, Math.round((now - room.matchStartAt) / 1000)) : 0,
    winner,
    scoreA, scoreB,
    round: bm ? (bm.round | 0) : 0,
    roundTotal: bm ? (bm.total | 0) : 0,
    players
  });
  if (MATCHES.length > MATCH_KEEP) MATCHES.length = MATCH_KEEP;
  matchesSaveNow();
}

function accIssue(key){
  const tk = crypto.randomBytes(24).toString('hex');
  ACC.tokens[tk] = { u: key, t: Date.now() };
  accSave();
  return tk;
}
/* 校验 token：返回 { user } / null。顺带做三件事：过期清理、账号被删清理、
   被 banned 的号在调用处直接拒（返回里带 banned 标记）。 */
function accSession(tk){
  if (typeof tk !== 'string' || !tk) return null;
  const rec = ACC.tokens[tk];
  if (!rec) return null;
  if (Date.now() - rec.t > TOKEN_TTL){ delete ACC.tokens[tk]; accSave(); return null; }
  const u = ACC.users[rec.u];
  if (!u){ delete ACC.tokens[tk]; accSave(); return null; }
  rec.t = Date.now();                              // 滑动续期
  accSave();
  return { user: u, key: rec.u, banned: !!u.banned };
}

/* ============================== 账号登录密码（可选） ==============================
   座号 + 生日只是身份线索，知道的人就能登进别人的号。账号主人可以在设置里
   额外设一道密码：
     · 没设 → 登录照旧（座号+生日直接进），老同学不受影响；
     · 设了 → 座号+生日只换一张一次性票据（ticket），必须再对密码才发 token。
   密码用 scrypt（每号独立随机盐）摘要落盘，比较用 timingSafeEqual；账号库里
   只有 salt/hash，拿不到明文。票据只存内存、5 分钟过期、绑 IP 和账号、成功即焚。
   连续输错 3 次封该 IP 10 分钟：封禁期间连第一步的座号+生日也进不来。
   ==================================================================== */
const PW_TICKET_TTL = 5 * 60 * 1000;
const PW_FAIL_MAX   = 3;
const PW_LOCK_MS    = 10 * 60 * 1000;
const PW_PENDING = new Map();     // ticket -> { key, ip, t }
const PW_FAILS   = new Map();     // ip    -> { n, until }

function pwdNorm(s){ return String(s == null ? '' : s).trim(); }
function pwdHas(u){ return !!(u && u.pwHash && u.pwSalt); }
function pwdHash(pass, salt){
  return new Promise(function(resolve, reject){
    crypto.scrypt(pwdNorm(pass), salt, 64,
      { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      function(err, dk){ if (err) reject(err); else resolve(dk); });
  });
}
async function pwdSet(u, pass){
  const salt = crypto.randomBytes(16).toString('hex');
  const dk = await pwdHash(pass, salt);
  u.pwSalt = salt;
  u.pwHash = dk.toString('hex');
  u.pwAt = Date.now();
  accSave();                       // 走 400ms 合并写盘
}
async function pwdCheck(u, pass){
  if (!pwdHas(u)) return false;
  let a = null, b = null;
  try {
    b = Buffer.from(u.pwHash, 'hex');
    a = await pwdHash(pass, u.pwSalt);
  } catch(_e){ return false; }
  return b.length === a.length && crypto.timingSafeEqual(a, b);
}
/* 取真实客户端 IP 做限速：只有直连是本机（nginx 反代）才采信 X-Forwarded-For，
   否则一律用 socket 对端 —— 不然攻击者自己塞一个 XFF 头就能绕过封 IP。 */
function accClientIpStrict(req){
  const sock = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const proxy = sock === '::1' || sock === '127.0.0.1' || sock.indexOf('127.') === 0;
  const xf = req.headers['x-forwarded-for'];
  if (proxy && xf) return String(xf).split(',')[0].trim();
  return sock;
}
function pwdLockLeft(ip){
  const cur = PW_FAILS.get(ip);
  return (cur && cur.until > Date.now()) ? Math.ceil((cur.until - Date.now()) / 1000) : 0;
}
function pwdFail(ip){
  const cur = PW_FAILS.get(ip) || { n:0, until:0 };
  if (cur.until && cur.until <= Date.now()){ cur.n = 0; cur.until = 0; }
  cur.n++;
  let lock = 0;
  if (cur.n >= PW_FAIL_MAX){ cur.until = Date.now() + PW_LOCK_MS; cur.n = 0; lock = PW_LOCK_MS / 1000; }
  PW_FAILS.set(ip, cur);
  if (PW_FAILS.size > 4000) PW_FAILS.clear();
  return { left: lock ? 0 : PW_FAIL_MAX - cur.n, lock: lock };
}
function pwdTicketIssue(key, ip){
  const tk = crypto.randomBytes(24).toString('hex');
  PW_PENDING.set(tk, { key:key, ip:ip, t:Date.now() });
  if (PW_PENDING.size > 500){
    for (const [k, v] of PW_PENDING) if (Date.now() - v.t > PW_TICKET_TTL) PW_PENDING.delete(k);
    if (PW_PENDING.size > 500) PW_PENDING.clear();
  }
  return tk;
}
function pwdTicketGet(tk, ip){
  if (typeof tk !== 'string' || !/^[0-9a-f]{48}$/.test(tk)) return null;
  const rec = PW_PENDING.get(tk);
  if (!rec) return null;
  if (Date.now() - rec.t > PW_TICKET_TTL || rec.ip !== ip){ PW_PENDING.delete(tk); return null; }
  return rec;
}
function pwdTicketBurn(tk){ PW_PENDING.delete(tk); }

/* 登录成功统一发包：座号+生日直进和密码验证通过都走这里，字段不会漏。 */
function loginPayload(u, key){
  u.lastLogin = Date.now();
  accSave();
  const tk = accIssue(key);
  console.log('[auth] 登录 座号 ' + (Number(u.seat) < 10 ? '0' : '') + u.seat + ' ' + u.name);
  return { ok:1, token:tk, user:u.name, seat:u.seat || 0,
    admin:accIsAdmin(u), set:u.set || null, ban:playBanLeft(u),
    skins:accUnlocked(u), gunowned:accGunOwned(u), free:skinFreePublic(),
    charSkins:charSkinPublic(), pwd:pwdHas(u) ? 1 : 0 };
}
/* 座号 → 人物皮肤绑定：对应座号登录即拥有这张皮（不用再输解锁密码）。
   座号 2 = 老牛；座号 56 = 新角色；座号 57 = 零号（管理员号）。
   只是"授予拥有"，不阻止其它座号通过原有密码解锁。 */
const SEAT_SKIN_BIND = Object.freeze({ 2: 'niulai', 56: 'newchar', 57: 'zero' });
/* 反向表：皮肤 → 绑定座号（独占判定用） */
const SKIN_BOUND_SEAT = Object.freeze((function(){
  const m = Object.create(null);
  for (const s of Object.keys(SEAT_SKIN_BIND)) m[SEAT_SKIN_BIND[s]] = parseInt(s, 10);
  return m;
})());
/* 解锁皮肤清单：默认皮肤 'default' 永远在内；账号记录里的 u.unlocked 存的是
   通过密码解锁过的额外皮肤（如 'newchar'）。旧账号没有这个字段也能正常玩
   （优雅降级成只有默认）。返回数组保证含 'default'。 */
function accUnlocked(u){
  const base = ['default'];
  if (u && Array.isArray(u.unlocked)) for (const s of u.unlocked){ if (s && base.indexOf(s) < 0) base.push(s); }
  const mySeat = u ? parseInt(u.seat, 10) : 0;
  /* 独占皮肤：账号里如果有别人的历史解锁/赠送记录，一律不下发。 */
  for (let i = base.length - 1; i >= 0; i--){
    const bs = SKIN_BOUND_SEAT[base[i]];
    if (bs && bs !== mySeat) base.splice(i, 1);
  }
  /* 座号绑定：绑定关系写死在服务端，不依赖账号库里有没有这条记录。
     登录下发、选皮校验、后台拥有统计都走这里，一处生效。 */
  const bound = SEAT_SKIN_BIND[mySeat];
  if (bound && base.indexOf(bound) < 0) base.push(bound);
  return base;
}

/* ===== 枪械与枪皮目录（唯一权威来源：gun-skins.js）======================
   前后端读同一份数据文件：浏览器 <script> 读 window.GUN_SKIN_CATALOG，
   Node 这里 require 读 module.exports。新增一把枪或一张皮只改那一个文件，
   下面四张派生表、后台「皮肤管理」列表、限免与赠送校验、联机白名单、
   客户端皮肤市场全部自动跟上，不用再往代码里补名单。
   目录文件改完不用重启服务：每个 API 请求比对一次 mtime，变了就原地重建，
   后台刷新一屏就能看到新皮肤；前端静态资源是 no-cache + ETag，刷新即新版。 */
const GUN_CATALOG_FILE = path.join(__dirname, 'gun-skins.js');
let GUN_CATALOG_MTIME = 0;
/* 全部做成「容器」而不是重新赋值的常量：调用方持有同一个引用，热更新时
   原地清空再填，白名单、后台列表、权限统计一起换新，不会半新半旧。 */
const GUN_CATS_SRV = [];
const GUN_WEAPONS_SRV = [];
const WEAPON_NAMES_SRV = Object.create(null);    // wid -> 后台分组标题
const GUN_SKIN_DEFS_SRV = Object.create(null);   // wid -> [[皮肤id, 显示名], ...]
const GUN_SKIN_ALLOWED = Object.create(null);    // wid -> [皮肤id, ...] 联机白名单
const GUN_SKIN_FREEALL = new Set();              // 'wid:皮肤id' 全员可用
function clearObj(o){ for (const k of Object.keys(o)) delete o[k]; }
function rebuildGunCatalog(cat){
  GUN_CATS_SRV.length = 0; GUN_WEAPONS_SRV.length = 0;
  GUN_SKIN_FREEALL.clear();
  clearObj(WEAPON_NAMES_SRV); clearObj(GUN_SKIN_DEFS_SRV); clearObj(GUN_SKIN_ALLOWED);
  for (const c of (cat.cats || [])) GUN_CATS_SRV.push(c);
  for (const w of (cat.weapons || [])){
    GUN_WEAPONS_SRV.push(w);
    const pairs = [], ids = [];
    for (const s of (w.skins || [])){
      pairs.push([s.id, s.name || s.id]);
      ids.push(s.id);
      if (s.freeForAll && s.id !== 'default') GUN_SKIN_FREEALL.add(w.id + ':' + s.id);
    }
    if (!pairs.length){ pairs.push(['default', '默认']); ids.push('default'); }
    WEAPON_NAMES_SRV[w.id] = w.name || w.id;
    GUN_SKIN_DEFS_SRV[w.id] = pairs;
    GUN_SKIN_ALLOWED[w.id] = ids;
  }
}
/* 应急自愈种子：后端目录里没有 gun-skins.js 时（只更新了 server.js 的部署、
   或者前端是 file 打开而 API 在另一台机器上），绝不能让派生表变成空的 ——
   否则后台皮肤管理显示 0 个枪皮、联机白名单也全废。
   启动时会用它补写一份 gun-skins.js，之后权威仍然只有那一个文件，
   加皮肤依旧只改 gun-skins.js；平时不用动下面这份数据。 */
const GUN_CATALOG_FALLBACK = {
  cats: [
    { id:'rifle', name:'步枪', fit:1.35 }, { id:'pistol', name:'手枪', fit:0.78 },
    { id:'shotgun', name:'霰弹枪', fit:1.35 }, { id:'sniper', name:'狙击枪', fit:1.35 },
    { id:'grenade', name:'投掷物', fit:0.52 }
  ],
  weapons: [
    { id:'rifle', name:'M416', cat:'rifle', default:true, skins:[
      { id:'default', name:'默认' }, { id:'carbine', name:'精改 M416' },
      { id:'gold', name:'鎏金 M416' }, { id:'photo', name:'玉米 M416', freeForAll:true }
    ]},
    { id:'ak47', name:'AK-47', cat:'rifle', skins:[
      { id:'default', name:'默认' }, { id:'gold', name:'黄金 AK47' }
    ]},
    { id:'shotgun', name:'DBS-12 双管霰弹枪', cat:'shotgun', default:true, skins:[
      { id:'default', name:'默认' }, { id:'gold', name:'赤红 DBS-12' },
      { id:'puregold', name:'纯金 DBS-12' }, { id:'diamond', name:'冰钻 DBS-12' }
    ]},
    { id:'spas12', name:'SPAS-12', cat:'shotgun', skins:[
      { id:'default', name:'默认' }, { id:'gold', name:'赤红 SPAS-12' },
      { id:'puregold', name:'纯金 SPAS-12' }, { id:'diamond', name:'冰钻 SPAS-12' }
    ]},
    { id:'pistol', name:'沙鹰', cat:'pistol', default:true, skins:[
      { id:'default', name:'默认' }, { id:'gold', name:'香槟沙鹰' },
      { id:'puregold', name:'纯金沙鹰' }, { id:'diamond', name:'冰钻沙鹰' }
    ]},
    { id:'sniper', name:'AWR 狙击枪', cat:'sniper', default:true, skins:[
      { id:'default', name:'默认' }, { id:'gold', name:'鎏金狙击' },
      { id:'black', name:'暗黑狙击' }, { id:'purple', name:'赤红狙击' }
    ]},
    { id:'grenade', name:'手雷', cat:'grenade', default:true, skins:[
      { id:'default', name:'默认' }, { id:'purple', name:'紫晶手雷' },
      { id:'gold', name:'纯金手雷' }, { id:'black', name:'暗黑手雷' }
    ]}
  ]
};
function loadGunCatalog(){
  const missing = !fs.existsSync(GUN_CATALOG_FILE);
  let cat = null;
  try {
    delete require.cache[require.resolve(GUN_CATALOG_FILE)];
    cat = require(GUN_CATALOG_FILE);
  } catch (_e){}
  if (!cat || !Array.isArray(cat.weapons) || !cat.weapons.length){
    /* 只在文件真的不存在时补写，别覆盖用户正在编辑的坏文件 */
    if (missing){
      try {
        fs.writeFileSync(GUN_CATALOG_FILE,
          '/* 由 server.js 自动补写，之后可直接编辑本文件 */\n' +
          '(function(root){var D=' + JSON.stringify(GUN_CATALOG_FALLBACK) + ';\n' +
          'if(typeof module==="object"&&module.exports)module.exports=D;else root.GUN_SKIN_CATALOG=D;\n' +
          '})(typeof window!=="undefined"?window:globalThis);\n');
        console.warn('[skins] gun-skins.js 缺失，已自动补写一份完整目录');
      } catch (_e){ console.warn('[skins] gun-skins.js 缺失且不可写，使用内嵌目录'); }
    } else {
      console.warn('[skins] gun-skins.js 内容不可用，使用内嵌目录');
    }
    cat = GUN_CATALOG_FALLBACK;
  }
  rebuildGunCatalog(cat);
  try { GUN_CATALOG_MTIME = fs.statSync(GUN_CATALOG_FILE).mtimeMs; }
  catch (_e){ GUN_CATALOG_MTIME = 0; }
}
function reloadGunCatalogIfChanged(){
  try {
    const st = fs.statSync(GUN_CATALOG_FILE);
    if (GUN_CATALOG_MTIME && st.mtimeMs === GUN_CATALOG_MTIME) return;
    loadGunCatalog();
    try { seedNewGunSkins(); } catch(_e){}
    console.log('[skins] 枪皮目录已热更新');
  } catch (_e){ /* 文件不在就保持当前目录，不刷日志 */ }
}
loadGunCatalog();
function cleanGunSkins(v){
  const out = {};
  const src = (v && typeof v === 'object') ? v : {};
  /* 已知武器走各自白名单；新增武器 id 还没登记皮肤时只允许 default，
     不会因为表里没这个键就被整条丢掉，导致新枪的皮肤同步丢失。 */
  for (const k of Object.keys(src)){
    if (!/^[a-z0-9_-]{1,24}$/i.test(k)) continue;
    const s = String(src[k] || 'default');
    const allowed = GUN_SKIN_ALLOWED[k] || ['default'];
    out[k] = allowed.indexOf(s) >= 0 ? s : 'default';
  }
  /* 老客户端与旧存档没上报的已知键补齐 default */
  for (const k of Object.keys(GUN_SKIN_ALLOWED)) if (!(k in out)) out[k] = 'default';
  return out;
}

/* ===== 皮肤限免配置（后台「皮肤管理」） ==============================
   存在 data/skins.json，与账号库分开：后台改价格/限免不该触发账号库整包重写。
   结构：{ v:1, seededGun:true, char:{ id:{mode,until} }, gun:{ 'weapon:skin':{mode,until} } }
   mode: 'forever' 永久免费 / 'until' 限时免费 / 缺省 = 未免费。
   until 是毫秒时间戳；到期后 skinFreeActive 自动变 false，没有定时任务。

   权限模型：
     · 人物皮肤：default 永远可用；u.unlocked 里的算"拥有"；否则看当前是否限免。
     · 枪皮：default 永远可用；u.gunskins 里的算"拥有"；否则看当前是否限免。
       u.gunskins 由老账号的 set.gskins 迁移而来（正在用的那把归他所有），
       所以后台关闭某个枪皮时，原本就在用的人不会被一刀切。 */
const SKINS_FILE = path.join(DATA_DIR, 'skins.json');
/* WEAPON_NAMES_SRV / GUN_SKIN_DEFS_SRV / GUN_SKIN_ALLOWED / GUN_SKIN_FREEALL
   四张表全部由 gun-skins.js 派生（见文件上方），这里不再重复登记。 */
/* ===== 人物皮肤目录：唯一权威来源 =====
   这份数组同时驱动三处，新增角色只改这一处：
     · 后台「皮肤管理」的人物列表（skinAdminList）
     · 客户端皮肤市场的方格（/api/skins 的 charSkins → CHAR_CATALOG）
     · 选皮肤时的服务端白名单校验（charSkinAllowedFor）
   顺序即展示顺序：所有人能用的在前，需要密码解锁的排最后。 */
const CHAR_SKIN_DEFS_SRV = [
  { id:'default', name:'默认' },
  /* 常驻免费皮肤：不做解锁、不参与限免，所有人任何时候都能用。 */
  { id:'snow',    name:'雪线', freeForAll:true },
  { id:'track',   name:'操场', freeForAll:true },
  /* 密码解锁角色：验证通过后永久拥有。每项可用 code 指定自己的解锁密码，
     没写 code 的沿用默认演示密码 demo666；改密码只改这一处，客户端不存任何密码。 */
  { id:'newchar', name:'新角色', unlockable:true },
  { id:'zero',    name:'零号',   unlockable:true },
  { id:'niulai',  name:'老牛',   unlockable:true, code:'demo888' }
];

/* 下发用的「已拥有枪皮」清单。 */
function accGunOwned(u){
  return Array.isArray(u && u.gunskins) ? u.gunskins.slice() : [];
}

/* 下发给客户端的精简目录（不含拥有统计/限免配置，那些走 free 字段）。 */
function charSkinPublic(){
  return CHAR_SKIN_DEFS_SRV.map((d) => ({
    id: d.id, name: d.name,
    freeForAll: !!d.freeForAll, unlockable: !!d.unlockable,
    boundSeat: SKIN_BOUND_SEAT[d.id] || 0
  }));
}
/* GUN_SKIN_DEFS_SRV 由 gun-skins.js 派生，新增皮肤不用再到这里加数组。 */
const SKIN_FREE = { char: Object.create(null), gun: Object.create(null) };
let skinSeeded = false;
/* 已经「首次补种」过的枪皮 key：后来在 gun-skins.js 新加的皮肤第一次出现就
   自动永久免费，后台一出现就是可调状态；但管理员取消免费后重启不能被种回来，
   所以把见过的 key 一并持久化到 skins.json。 */
let SKIN_SEEN_GUN = new Set();

function skinSaveNow(){
  try {
    const tmp = SKINS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, seededGun: skinSeeded, seenGun: Array.from(SKIN_SEEN_GUN),
                                          char: SKIN_FREE.char, gun: SKIN_FREE.gun }, null, 1));
    fs.renameSync(tmp, SKINS_FILE);
  } catch (e) { console.warn('[skins] 配置写入失败：' + e.message); }
}
/* 目录里新出现的皮肤第一次见到就种一条「永久免费」，后台一出现就是可调状态。
   seenGun 记住已种过的 key，管理员取消免费后不会被强行恢复。
   启动时和目录热更新时都会跑，加皮肤不用重启服务端。 */
function seedNewGunSkins(){
  let changed = false;
  for (const w of GUN_WEAPONS_SRV){
    for (const s of (w.skins || [])){
      if (s.id === 'default' || s.freeForAll) continue;
      const key = w.id + ':' + s.id;
      if (SKIN_SEEN_GUN.has(key)) continue;
      SKIN_SEEN_GUN.add(key);
      changed = true;
      if (!SKIN_FREE.gun[key]) SKIN_FREE.gun[key] = { mode: 'forever', until: 0 };
    }
  }
  if (changed) skinSaveNow();
  return changed;
}
function skinLoad(){
  try {
    const j = JSON.parse(fs.readFileSync(SKINS_FILE, 'utf8'));
    if (j && typeof j === 'object'){
      if (j.char && typeof j.char === 'object') SKIN_FREE.char = j.char;
      if (j.gun && typeof j.gun === 'object') SKIN_FREE.gun = j.gun;
      if (Array.isArray(j.seenGun)) SKIN_SEEN_GUN = new Set(j.seenGun);
      skinSeeded = !!j.seededGun;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[skins] 配置读取失败（按默认启动）：' + e.message);
  }
  /* 首次升级：老版本枪皮全部可用，这里把所有非默认枪皮标成「永久免费」，
     先保持现状；后台想收紧哪个再单独改。seededGun 保证只做一次，
     否则管理员把所有枪皮都关掉后，重启又会被重新标成免费。 */
  let needSave = false;
  if (!skinSeeded){
    /* 按目录补种：常驻免费（freeForAll）的皮肤不需要限免记录，别给它写一条
       「永久免费」，否则后台那行会显示成可取消的限免，语义对不上。 */
    for (const w of GUN_WEAPONS_SRV){
      for (const s of (w.skins || [])){
        const key = w.id + ':' + s.id;
        if (s.id !== 'default' && !s.freeForAll && !SKIN_FREE.gun[key]) SKIN_FREE.gun[key] = { mode: 'forever', until: 0 };
      }
    }
    skinSeeded = true;
    needSave = true;
    console.log('[skins] 首次初始化：枪皮默认永久免费');
  }
  seedNewGunSkins();
  if (needSave) skinSaveNow();
  console.log('[skins] 限免配置 ' + Object.keys(SKIN_FREE.char).length + ' 人物 / ' + Object.keys(SKIN_FREE.gun).length + ' 枪皮');
}
function skinFreeActive(rec){
  if (!rec) return false;
  if (rec.mode === 'forever') return true;
  return rec.mode === 'until' && Number(rec.until) > Date.now();
}
/* 只下发"当前真的生效"的项；过期项不下发，客户端自然按默认权限处理。 */
function skinFreePublic(){
  const now = Date.now();
  const out = { char: Object.create(null), gun: Object.create(null), now };
  for (const id of Object.keys(SKIN_FREE.char)){
    const r = SKIN_FREE.char[id];
    if (!skinFreeActive(r)) continue;
    out.char[id] = { mode: r.mode, until: r.mode === 'until' ? Number(r.until) : 0 };
  }
  for (const k of Object.keys(SKIN_FREE.gun)){
    const r = SKIN_FREE.gun[k];
    if (!skinFreeActive(r)) continue;
    out.gun[k] = { mode: r.mode, until: r.mode === 'until' ? Number(r.until) : 0 };
  }
  return out;
}
function charSkinAllowedFor(u, id){
  if (id === 'default') return true;
  /* 未登记的人物皮肤 id 一律拒绝，必须写在开发者豁免之前。
     CHAR_SKIN_DEFS_SRV 是唯一权威白名单，客户端上报什么都过不了这一关。 */
  const def = CHAR_SKIN_DEFS_SRV.find((d) => d.id === id);
  if (!def) return false;
  /* 独占绑定：归绑定座号；开发者（管理员 57）例外，可以使用全部人物皮肤。 */
  const bSeat = SKIN_BOUND_SEAT[id];
  if (bSeat) return (!!u && parseInt(u.seat, 10) === bSeat) || accIsAdmin(u);
  /* 常驻免费皮肤：所有人可用，不分账号、不看限免。 */
  if (def.freeForAll) return true;
  /* 管理员（座号 57）：所有人物皮肤永久豁免，不管限免是否到期。 */
  if (accIsAdmin(u)) return true;
  if (accUnlocked(u).indexOf(id) >= 0) return true;
  return skinFreeActive(SKIN_FREE.char[id]);
}
function gunSkinOwnedBy(u, key){
  return !!(u && Array.isArray(u.gunskins) && u.gunskins.indexOf(key) >= 0);
}
function gunSkinAllowedFor(u, wid, sid){
  if (sid === 'default') return true;
  if (GUN_SKIN_FREEALL.has(wid + ':' + sid)) return true;   // 公开皮肤：全员可用
  /* 同上：管理员账号直接放行全部枪皮。 */
  if (accIsAdmin(u)) return true;
  const key = wid + ':' + sid;
  if (gunSkinOwnedBy(u, key)) return true;
  return skinFreeActive(SKIN_FREE.gun[key]);
}
function cleanGunSkinsFor(u, v){
  const out = cleanGunSkins(v);
  for (const k of Object.keys(out)){
    if (out[k] !== 'default' && !gunSkinAllowedFor(u, k, out[k])) out[k] = 'default';
  }
  return out;
}
function skinAdminList(){
  const char = CHAR_SKIN_DEFS_SRV.map((d) => {
    let owners = 0;
    /* 管理员：自动豁免全部皮肤，但不计入「拥有」统计。
       否则会变成只有他当前装备的那几个皮肤显示「1 人拥有」，很怪。 */
    for (const u of Object.values(ACC.users)){
      if (accIsAdmin(u)) continue;
      if (Array.isArray(u.unlocked) && u.unlocked.indexOf(d.id) >= 0) owners++;
    }
    return { id: d.id, name: d.name, owners, free: SKIN_FREE.char[d.id] || null,
             freeForAll: !!d.freeForAll };
  });
  /* 枪皮列表直接遍历共享目录：以后在 gun-skins.js 加一张皮，后台这一屏
     会自动多出一行，分组标题、显示名、常驻免费标记也都跟着目录走。 */
  const gun = [];
  for (const w of GUN_WEAPONS_SRV){
    for (const s of (w.skins || [])){
      const key = w.id + ':' + s.id;
      let owners = 0;
      for (const u of Object.values(ACC.users)){
        if (accIsAdmin(u)) continue;
        if (gunSkinOwnedBy(u, key)) owners++;
      }
      gun.push({ w:w.id, wname:w.name || w.id, id:s.id, name:s.name || s.id, key, owners,
                 free: SKIN_FREE.gun[key] || null, freeForAll: !!s.freeForAll });
    }
  }
  return { char, gun, now: Date.now() };
}
function skinSetFree(type, key, mode, until){
  const table = (type === 'char') ? SKIN_FREE.char : SKIN_FREE.gun;
  if (mode === 'off') delete table[key];
  else if (mode === 'forever') table[key] = { mode: 'forever', until: 0 };
  /* 注意：until 是毫秒时间戳（约 1.7e12），不能用 `| 0` —— 32 位截断后会
     变成一个过去的数，限时免费永远不会生效。统一存 Number。 */
  else table[key] = { mode: 'until', until: Number(until) || 0 };
  skinSaveNow();
}

/* ===== 启动公告（后端托管，单条全站公告） =====
   一条公告 = 一个标题 + 一整段正文，不是逐条列表。正文允许换行，
   支持 **文字** 加粗（前端先整体转义，只替换这一种标记，其余字符注入不了 HTML）。
   配置落在 data/notices.json；后台「公告管理」编辑后点保存，开关独立即时生效。
   前端启动时打 /api/notice 拉一次，按返回的 enabled + title + content 弹窗。 */
const NOTICE_FILE = path.join(DATA_DIR, 'notices.json');
const NOTICE_MAX_LEN = 4000;
const NOTICE_TITLE_MAX_LEN = 40;
const NOTICE_TITLE_DEFAULT = '更 新 公 告';
/* 首次启动 / 文件缺失时不带任何正文，且默认关闭 —— 没配过公告就不该弹。
   开发者进后台写好标题正文、点开开关即可。 */
let NOTICE = { enabled: false, title: NOTICE_TITLE_DEFAULT, content: '', at: 0 };

/* 正文保留换行：统一 \r\n → \n，去掉行尾空格，连续空行压成一个，整体去首尾空行。
   标题是单行文本，按空白折叠。 */
function noticeClean(v){
  return String(v == null ? '' : v).replace(/\r\n?/g, '\n')
    .split('\n').map((s)=>s.replace(/[ \t]+$/g, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function noticeCleanTitle(v){
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, NOTICE_TITLE_MAX_LEN);
}
function noticeSaveNow(){
  try {
    const tmp = NOTICE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 2, enabled: NOTICE.enabled, title: NOTICE.title, content: NOTICE.content, at: NOTICE.at }, null, 1));
    fs.renameSync(tmp, NOTICE_FILE);
  } catch (e) { console.warn('[notice] 配置写入失败：' + e.message); }
}
function noticeLoad(){
  let loaded = false;
  try {
    const j = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
    if (j && typeof j === 'object'){
      NOTICE.enabled = j.enabled !== false;
      NOTICE.title = noticeCleanTitle(j.title) || NOTICE_TITLE_DEFAULT;
      /* 老版本是 items 数组：迁移成一段正文，别把已经写过的公告弄丢。 */
      NOTICE.content = typeof j.content === 'string' ? noticeClean(j.content).slice(0, NOTICE_MAX_LEN)
        : (Array.isArray(j.items) ? noticeClean(j.items.join('\n')).slice(0, NOTICE_MAX_LEN) : '');
      NOTICE.at = Number(j.at) || 0;
      loaded = true;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[notice] 配置读取失败（按默认启动）：' + e.message);
  }
  if (!loaded){ NOTICE.at = Date.now(); noticeSaveNow(); }
  console.log('[notice] 启动公告 ' + (NOTICE.enabled ? '开启' : '关闭') + '，正文 ' + NOTICE.content.length + ' 字');
}
function noticePublic(){
  return { ok: 1, enabled: !!NOTICE.enabled, title: NOTICE.title,
    content: NOTICE.content, at: NOTICE.at, now: Date.now() };
}

/* ===== 模式管控（后台 → 模式管控） =====
   每个大厅模式一个三态：
     on     = 正常显示、正常进入；
     dev    = 入口照常显示，点进去提示「正在开发」，不给进；
     hidden = 大厅里直接不显示这个入口。
   存在 data/modes.json，服务端是唯一权威：客户端启动时拉 /api/modes，
   管理员保存后服务端全网广播 modes，所有在线客户端立即生效；
   进房时服务端还会按这张表再挡一次（客户端被改也进不去 dev/hidden 的模式）。 */
const MODE_FILE = path.join(DATA_DIR, 'modes.json');
const MODE_STATES = ['on', 'dev', 'hidden'];
/* key 两种形态：'bomb'（整个模式）与 'bomb:square'（模式下的单张地图）。
   地图级更精细，客户端所有入口都按这个粒度判。 */
const MODE_KEY_RE = /^[a-z0-9_-]{1,24}(?::[a-z0-9_-]{1,24})?$/;
let MODE_POLICY = {};          // { training:'dev', arena:'hidden', ... }
/* 单房间锁定：每个模式一个开关（true = 开）。
   开启后这个模式全场只保留一间房：满员后进来的人转为观战，不再另开第 2/3 间；
   空出位置时观战者随机补位。和 policy 同存 data/modes.json 的 lock 字段。 */
let MODE_LOCK = {};            // { bomb:true, tdm:true, planks:true, ... }
const MODE_LOCK_MAX = 120;

function modeLockClean(obj){
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  let n = 0;
  for (const k of Object.keys(obj)){
    if (n >= MODE_LOCK_MAX) break;
    if (!MODE_KEY_RE.test(k)) continue;
    if (obj[k] !== true) continue;         // 只认 true；false/缺省都是"不锁"
    out[k] = true; n++;
  }
  return out;
}

function modePolicyClean(obj){
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  let n = 0;
  for (const k of Object.keys(obj)){
    if (n >= 120) break;
    if (!MODE_KEY_RE.test(k)) continue;
    const v = obj[k];
    if (MODE_STATES.indexOf(v) < 0) continue;
    if (v === 'on') continue;              // on 是默认值，不落盘、不传客户端
    out[k] = v; n++;
  }
  return out;
}
function modePolicySaveNow(){
  try {
    const tmp = MODE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, policy: MODE_POLICY, lock: MODE_LOCK, at: Date.now() }, null, 1));
    fs.renameSync(tmp, MODE_FILE);
  } catch (e) { console.warn('[modes] 配置写入失败：' + e.message); }
}
function modePolicyLoad(){
  try {
    const j = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'));
    MODE_POLICY = modePolicyClean(j && j.policy ? j.policy : j);
    MODE_LOCK = modeLockClean(j && j.lock);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[modes] 配置读取失败（按默认启动）：' + e.message);
    MODE_POLICY = {};
    MODE_LOCK = {};
    modePolicySaveNow();
  }
  console.log('[modes] 模式管控已加载：' + (Object.keys(MODE_POLICY).length) + ' 条非默认规则'
    + '　单房间锁定 ' + (Object.keys(MODE_LOCK).length) + ' 个模式');
}
function modePolicyPublic(){ return Object.assign({}, MODE_POLICY); }
function modeLockPublic(){ return Object.assign({}, MODE_LOCK); }
function modeState(key){ return MODE_POLICY[key] || 'on'; }
/* 单房间锁定判定：
   · lockOnAlloc：给 allocNormalRoom / allocArenaRoom 用。木板对掏 / 武器进阶
     后台那一行就是它们自己（planks / wpnadv），普通图才按 bomb / tdm 判。
   · lockOnRoom：给"这个房间现在归哪条开关管"用（进房、补位时判）。 */
function lockOnAlloc(mode, map){
  const k = (map === 'planks' || map === 'wpnadv') ? map : mode;
  if (MODE_LOCK[k]) return true;
  return !!MODE_LOCK[k + ':' + map];
}
function lockOnRoom(room){
  if (!room) return false;
  const info = roomModeKey(room);
  if (info.key && MODE_LOCK[info.key]) return true;
  return !!MODE_LOCK[info.mode];
}
/* 进房拦截：先看"模式:地图"这条最细的规则，没有这条规则再看整个模式。
   dev / hidden 一律不给进（客户端入口已经拦过，这里防改包）。 */
function modeBlockedFor(mode, map){
  const mk = map ? (mode + ':' + map) : '';
  if (mk && Object.prototype.hasOwnProperty.call(MODE_POLICY, mk)) return MODE_POLICY[mk] !== 'on';
  return modeState(mode) !== 'on';
}
function broadcastModes(){
  const msg = JSON.stringify({ type:'modes', policy: modePolicyPublic(), lock: modeLockPublic() });
  for (const c of wss.clients){
    if (c.readyState === 1){ try { c.send(msg); } catch (e) {} }
  }
}
/* 房间 → 它对应的管控键（模式:地图 / 模式:人数档）。
   自建房也一并算进来：后台把某张图设成开发中/隐藏，正在那张图里玩的人要被请回大厅。 */
function roomModeKey(room){
  const rt = room.rtype || 'normal';
  const map = room.map || 'plaza';
  if (rt === 'custom') return { mode:'custom', map:map, key:'custom:' + map };
  if (rt === 'train')  return { mode:'training', map:map, key:'training:' + map };
  if (rt === 'arcade') return { mode:'arcade', map:map, key:'arcade:' + map };
  if (rt === 'arena')  return { mode:'arena', map:map, key:'arena:' + map };
  if (map === 'planks' || map === 'wpnadv'){
    const vk = (room.maxP === 4) ? '2v2' : '1v1';
    return { mode:map, map:map, key:map + ':' + vk };
  }
  const m = (room.gameMode === 'tdm') ? 'tdm' : 'bomb';
  return { mode:m, map:map, key:m + ':' + map };
}
function roomModeState(room){
  const info = roomModeKey(room);
  if (Object.prototype.hasOwnProperty.call(MODE_POLICY, info.key)) return MODE_POLICY[info.key];
  if (MODE_POLICY[info.mode]) return MODE_POLICY[info.mode];
  /* 1V1/2V2 两档都关：整张 planks / wpnadv 图也算不可用 */
  if (info.mode === 'planks' || info.mode === 'wpnadv'){
    const a = MODE_POLICY[info.mode + ':1v1'] || 'on';
    const b = MODE_POLICY[info.mode + ':2v2'] || 'on';
    if (a === 'hidden' && b === 'hidden') return 'hidden';
    if (a === 'dev' && b === 'dev') return 'dev';
  }
  return 'on';
}
/* 模式策略保存后立即执行：把正在被管控模式里的玩家请回大厅。
   dev → 客户端弹「正在开发」，hidden → 弹「暂不开放」；管理员自己豁免。 */
function enforceModePolicy(){
  for (const room of [...rooms.values()]){
    const info = roomModeKey(room);
    const st = roomModeState(room);
    if (st === 'on') continue;
    for (const pl of [...room.players.values()]){
      if (pl.isAdmin) continue;
      if (pl.ws && pl.ws.readyState === 1){
        try { pl.ws.send(JSON.stringify({ type:'modeclose', key:info.key, st:st, map:info.map })); } catch (_e) {}
      }
      try { pl.ws.close(); } catch (_e) {}
    }
    /* 观战者同样要被请走：他们不算玩家，但连着这条被管控的房间 */
    if (room.specs){
      for (const sp of [...room.specs.values()]){
        if (sp.isAdmin) continue;
        if (sp.ws && sp.ws.readyState === 1){
          try { sp.ws.send(JSON.stringify({ type:'modeclose', key:info.key, st:st, map:info.map })); } catch (_e) {}
        }
        try { sp.ws.close(); } catch (_e) {}
      }
    }
    console.log('[modes] 房间', room.code, info.key, '→', st, '，已请出房内玩家');
  }
}
modePolicyLoad();

/* ===== 后台入口 / 开发者管理 双密码（data/access.json）=================
   两道独立密码，文件不存在就按默认值自动创建，之后一律以文件为准：
     · admin —— 进入后台入口的密码（默认 DEMO_ADMIN）
     · dev   —— 开启开发者管理面板的密码（默认 DEMO_DEV）
   校验大小写不敏感（大小写混写都通过）：trim + 全角转半角 + 去空白 + 小写。
   解锁票据只存内存、按登录 token 记：换浏览器 = 新 token = 必须重新输入；
   服务重启票据清空，同样要重新验证。改密码会让其它会话的对应票据全部失效。 */
const ACCESS_FILE = path.join(DATA_DIR, 'access.json');
const ACCESS_DEFAULT = { admin: 'DEMO_ADMIN', dev: 'DEMO_DEV' };
const ACCESS = { admin: ACCESS_DEFAULT.admin, dev: ACCESS_DEFAULT.dev, at: 0 };
const GATES = new Map();      // token -> { admin:bool, dev:bool }

function accessNorm(s){
  return String(s == null ? '' : s).trim()
    .replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, '').toLowerCase();
}
function accessSaveNow(){
  try {
    const tmp = ACCESS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v:1, admin:ACCESS.admin, dev:ACCESS.dev, at:ACCESS.at }, null, 1));
    fs.renameSync(tmp, ACCESS_FILE);          // 原子替换，写一半也不会留下半个文件
  } catch (e) { console.warn('[access] 密码文件写入失败：' + e.message); }
}
function accessLoad(){
  let loaded = false;
  try {
    const j = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
    if (j && typeof j === 'object'){
      for (const k of ['admin','dev']){
        const v = String(j[k] == null ? '' : j[k]).trim().slice(0,32);
        ACCESS[k] = v || ACCESS_DEFAULT[k];   // 字段缺失/空串 → 回默认值
      }
      ACCESS.at = Number(j.at) || 0;
      loaded = true;
    }
  } catch(e){
    if (e.code !== 'ENOENT') console.warn('[access] 密码文件读取失败（按默认启动）：' + e.message);
  }
  if (!loaded){ ACCESS.at = Date.now(); accessSaveNow(); }
  console.log('[access] 双密码已就绪（后台入口 / 开发者管理）→ ' + ACCESS_FILE);
}
accessLoad();
function gateMap(tk){
  if (typeof tk !== 'string' || !tk) return null;
  let g = GATES.get(tk);
  if (!g){
    g = { admin:false, dev:false };
    GATES.set(tk, g);
    if (GATES.size > 2000) GATES.clear();     // 极端情况下的兜底，正常远到不了
  }
  return g;
}
function gateHas(tk, which){
  const g = (typeof tk === 'string') ? GATES.get(tk) : null;
  return !!(g && g[which]);
}

function accClientIp(req){
  const xf = req.headers['x-forwarded-for'];
  const ip = (xf ? String(xf).split(',')[0] : req.socket.remoteAddress) || '';
  return ip.trim();
}
/* 登录失败限速：同 IP + 同账号 6 次失败锁 60 秒。防止有人对着一个号硬试密码。 */
function accFail(ip, key){
  const k = ip + '|' + key;
  const cur = ACC.fails.get(k) || { n: 0, until: 0 };
  cur.n++;
  if (cur.n >= 6){ cur.until = Date.now() + 60000; cur.n = 0; }
  ACC.fails.set(k, cur);
  if (ACC.fails.size > 4000) ACC.fails.clear();
  return cur;
}
function accLockLeft(ip, key){
  const cur = ACC.fails.get(ip + '|' + key);
  return (cur && cur.until > Date.now()) ? Math.ceil((cur.until - Date.now()) / 1000) : 0;
}

/* ===== 后台管理（只认座号 57） =====
   两种封禁分开：
     · u.banned        —— 永久禁止登录（老字段，保留）
     · u.playBanUntil  —— 限时禁止游戏：登录、逛大厅都正常，只是不能开始对局，
                          到点自动失效（只看时间戳，不需要定时器/清理任务）。
   后台接口全部要求携带有效 token 且该账号的座号是 57，客户端就算把按钮改出来也调不动。 */
/* 后台按座号找人时，若这个人还没登录过（库里没有账号），就从名单直接建一个空号。
   这样「先发皮肤、人后登录」也能用，发的东西登录后立刻生效。 */
function accEnsureSeat(seat){
  const n = parseInt(seat, 10);
  if (!Number.isInteger(n) || n < 1 || n > ROSTER_MAX_SEAT) return null;
  const key = accSeatKey(n);
  if (ACC.users[key]) return { key: key, u: ACC.users[key] };
  const ent = rosterFind(n);
  if (!ent) return null;
  const u = { seat: n, name: ent.name, salt: '', hash: '',
              created: Date.now(), lastLogin: 0, banned: false,
              set: null, unlocked: ['default'], gunskins: [] };
  ACC.users[key] = u;
  accWriteNow();
  console.log('[auth] 后台预建号 座号 ' + (n < 10 ? '0' : '') + n + ' ' + ent.name);
  return { key: key, u: u };
}
/* 按姓名找人：账号库里没有就回落到名单，同样按名单建号（重名不存在，名单里姓名唯一）。 */
function accEnsureByName(name){
  const low = String(name || '').trim().toLowerCase();
  if (!low) return null;
  for (const k of Object.keys(ACC.users)){
    const u = ACC.users[k];
    if (u && String(u.name || '').trim().toLowerCase() === low) return { key: k, u };
  }
  for (const k of Object.keys(ROSTER)){
    const e = ROSTER[k];
    if (e && String(e.name || '').trim().toLowerCase() === low) return accEnsureSeat(e.seat);
  }
  return null;
}
function playBanLeft(u){
  const t = (u && Number(u.playBanUntil)) || 0;
  return t > Date.now() ? t : 0;
}
/* 把某个账号在线上的对局连接全部断开（房间会在 ws close 里自动清理） */
function kickAccount(key, payload){
  const msg = payload ? JSON.stringify(payload) : '';
  /* 先把所有属于这个账号的 WebSocket 连接找出来：对局连接、控制连接、
     只停在大厅的连接都算。以前只扫 rooms，人不在房间里就漏踢。 */
  const hit = new Set();
  for (const c of wss.clients){
    if (c && c.accKey === key){
      hit.add(c);
      if (msg && c.readyState === 1){ try { c.send(msg); } catch (_e) {} }
    }
  }
  for (const room of [...rooms.values()]){
    for (const pl of [...room.players.values()]){
      if (pl.accKey !== key) continue;
      if (pl.ws){
        if (msg && pl.ws.readyState === 1){ try { pl.ws.send(msg); } catch (_e) {} }
        hit.add(pl.ws);
      }
    }
  }
  for (const s of hit){ try { s.close(); } catch (_e) {} }
}

function readJsonBody(req, limit){
  return new Promise((ok, no) => {
    let n = 0, buf = '';
    req.on('data', (d) => {
      n += d.length;
      if (n > (limit || 4096)){ no(new Error('too large')); try { req.destroy(); } catch (_e) {} return; }
      buf += d;
    });
    req.on('end', () => { try { ok(buf ? JSON.parse(buf) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
function sendJson(res, obj){
  const s = JSON.stringify(obj);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(s)
  });
  res.end(s);
}

/* ============================== 好友 / 私聊 ==============================
   数据落 data/social.json：好友是双向关系，申请双方都能看到同意/拒绝结果。
   ★ 消息正文和图片在网络上、在磁盘上都只有 AES-256-GCM 密文，服务端不存明文；
     会话密钥由服务端主密钥按座号对派生，握手时只发给这两个人。
   图片密文单独存 data/social_files/，过期消息和孤儿文件一起清。 */
const SOCIAL_FILE = path.join(DATA_DIR, 'social.json');
const SOCIAL_FILES_DIR = path.join(DATA_DIR, 'social_files');
const SOCIAL_KEY_FILE = path.join(DATA_DIR, 'social.key');
const SOCIAL_MSG_KEEP = 2000;
const SOCIAL_TTL_MS = 30 * 24 * 3600 * 1000;
const SOCIAL_IMG_MAX = 8 * 1024 * 1024;    // 单张图片密文上限 8MB
let SOCIAL = { friends: {}, requests: [], messages: [], reads: {} };
const SOCIAL_SOCKETS = new Map();          // seat -> Set<ws>
let SOCIAL_MASTER = null;
function socialMasterKey(){
  if (SOCIAL_MASTER) return SOCIAL_MASTER;
  const envKey = process.env.SOCIAL_MASTER_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(envKey)){
    SOCIAL_MASTER = Buffer.from(envKey, 'hex');
    return SOCIAL_MASTER;
  }
  try { SOCIAL_MASTER = Buffer.from(fs.readFileSync(SOCIAL_KEY_FILE, 'utf8').trim(), 'base64'); }
  catch (_e) { SOCIAL_MASTER = Buffer.alloc(0); }
  if (SOCIAL_MASTER.length !== 32){
    SOCIAL_MASTER = crypto.randomBytes(32);
    try {
      fs.writeFileSync(SOCIAL_KEY_FILE, SOCIAL_MASTER.toString('base64'), { mode: 0o600 });
    } catch (e) { console.warn('[social] 主密钥写盘失败：' + e.message); }
  }
  return SOCIAL_MASTER;
}
/* 会话密钥：HMAC-SHA256(master, 有序座号对) → 32 字节，双方各拿同一把 */
function socialSessionKey(a, b){
  const lo = Math.min(Number(a) || 0, Number(b) || 0);
  const hi = Math.max(Number(a) || 0, Number(b) || 0);
  return crypto.createHmac('sha256', socialMasterKey())
    .update('social:' + lo + ':' + hi).digest();
}
/* 校验客户端提交的 AES-GCM 密文：12 字节 IV + 非空密文（含 16 字节 tag） */
function socialValidCipher(c, max){
  if (!c || typeof c !== 'object') return false;
  if (typeof c.iv !== 'string' || typeof c.ct !== 'string') return false;
  let iv, ct;
  try { iv = Buffer.from(c.iv, 'base64'); ct = Buffer.from(c.ct, 'base64'); }
  catch (_e) { return false; }
  return iv.length === 12 && ct.length > 0 && ct.length <= (max || 4096)
      && /^[A-Za-z0-9+/]+={0,2}$/.test(c.iv) && /^[A-Za-z0-9+/]+={0,2}$/.test(c.ct);
}
function socialPurge(){
  try { fs.mkdirSync(SOCIAL_FILES_DIR, { recursive: true }); } catch (_e) {}
  const cut = Date.now() - SOCIAL_TTL_MS;
  const before = SOCIAL.messages.length;
  let legacy = 0;
  /* 旧版明文消息没有 cipher（图片消息用 image.id + image.iv），一律清掉：
     既不展示占位文案，也不让明文继续留在磁盘上。 */
  SOCIAL.messages = SOCIAL.messages.filter((m) => {
    if (!(Number(m.t) > cut)) return false;
    /* 撤回记录保留「谁在什么时候撤回」，正文/图片已清除，不算旧版明文 */
    if (m.revoked) return true;
    if (!(m.image && m.image.id) && !socialValidCipher(m.cipher, SOCIAL_IMG_MAX)){ legacy++; return false; }
    return true;
  });
  /* ★ 磁盘上是 <imageId>.bin，keep 必须存文件名而不是裸 id：
     之前只存裸 id，导致每次启动都把在用图片全当孤儿删掉。 */
  const keep = new Set();
  for (const m of SOCIAL.messages){
    if (m.revoked || !m.image || !m.image.id) continue;
    const iid = String(m.image.id);
    keep.add(iid + '.bin');
    keep.add(iid);                       // 兼容早期可能出现的无扩展名文件
  }
  /* 刚写入的图片留 10 分钟宽限：万一有两个实例同时跑（旧进程还没退），
     也不会把另一个进程刚上传、消息还没落盘的文件删掉。 */
  const fresh = Date.now() - 10 * 60 * 1000;
  let removed = 0;
  try {
    for (const f of fs.readdirSync(SOCIAL_FILES_DIR)){
      if (keep.has(f)) continue;
      const fp = path.join(SOCIAL_FILES_DIR, f);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile() || st.mtimeMs > fresh) continue;
        fs.unlinkSync(fp); removed++;
      } catch (_e) {}
    }
  } catch (e) { console.warn('[social] 图片目录扫描失败：' + e.message); }
  if (SOCIAL.messages.length !== before || removed){
    console.log('[social] 清理过期消息 ' + (before - SOCIAL.messages.length - legacy) + ' 条，旧版明文消息 ' + legacy + ' 条，孤儿图片 ' + removed + ' 个');
    socialSaveNow();
  }
}
function socialLoad(){
  try {
    const j = JSON.parse(fs.readFileSync(SOCIAL_FILE, 'utf8').replace(/^\uFEFF/, ''));
    SOCIAL = {
      friends:  (j && j.friends && typeof j.friends === 'object') ? j.friends : {},
      requests: (j && Array.isArray(j.requests)) ? j.requests : [],
      messages: (j && Array.isArray(j.messages)) ? j.messages : [],
      reads:    (j && j.reads && typeof j.reads === 'object') ? j.reads : {}
    };
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[social] 数据读取失败：' + e.message);
  }
  console.log('[social] 好友 ' + Object.keys(SOCIAL.friends).length + ' 人，申请 '
    + SOCIAL.requests.length + ' 条，消息 ' + SOCIAL.messages.length + ' 条');
}
function socialSaveNow(){
  const tmp = SOCIAL_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(Object.assign({ v: 1 }, SOCIAL), null, 1));
    fs.renameSync(tmp, SOCIAL_FILE);
  } catch (e) { console.warn('[social] 写盘失败：' + e.message); }
}
let socialSaveT = 0;
function socialSave(){
  if (socialSaveT) return;
  socialSaveT = setTimeout(function(){ socialSaveT = 0; socialSaveNow(); }, 250);
}
function socialFriends(seat){
  const a = SOCIAL.friends[String(seat)];
  return Array.isArray(a) ? a.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
}
function socialIsFriend(a, b){
  return socialFriends(a).indexOf(Number(b)) >= 0;
}
function socialName(seat){
  const n = Number(seat) || 0;
  const e = rosterFind(n);
  const u = ACC.users[accSeatKey(n)];
  return (e && e.name) || (u && u.name) || ('座号 ' + n);
}
function socialPendingCount(seat){
  return SOCIAL.requests.filter((r) => r.to === Number(seat) && r.status === 'pending').length;
}
function socialState(seat){
  seat = Number(seat) || 0;
  const reads = SOCIAL.reads[String(seat)] || {};
  const conversations = socialFriends(seat).map(function(to){
    let last = null, unread = 0;
    for (const m of SOCIAL.messages){
      if (!((m.from === seat && m.to === to) || (m.from === to && m.to === seat))) continue;
      if (!last || Number(m.t) > Number(last.t)) last = m;
      if (m.to === seat && !m.revoked && Number(m.t) > Number(reads[String(to)] || 0)) unread++;
    }
    /* 服务端只存密文，真实预览交给持有会话密钥的客户端解出来；
       这里只给元信息：谁发的、密文、图片还是撤回，以及自己发的是否已被对方读到。 */
    const out = { seat: to, name: socialName(to),
                  t: last ? (Number(last.t) || 0) : 0, unread: unread };
    if (last){
      out.lastMine = (last.from === seat) ? 1 : 0;
      if (last.revoked){ out.last = '[消息已撤回]'; }
      else if (last.kind === 'image'){ out.last = '[图片]'; }
      else if (last.cipher){ out.lastCipher = last.cipher; }
      if (last.from === seat){
        const peerRead = Number(((SOCIAL.reads[String(to)] || {})[String(seat)]) || 0);
        out.read = peerRead >= Number(last.t) ? 1 : 0;
      }
    } else {
      out.last = '';
    }
    return out;
  }).sort((a, b) => b.t - a.t);
  const requests = SOCIAL.requests.filter((r) => r.from === seat || r.to === seat).map(function(r){
    const peer = (r.from === seat) ? r.to : r.from;
    return { id: r.id, from: r.from, to: r.to, seat: peer, name: socialName(peer),
             status: r.status, mine: r.from === seat, t: Number(r.t) || 0 };
  }).sort((a, b) => b.t - a.t);
  const keys = {};
  for (const s of socialFriends(seat)) keys[String(s)] = socialSessionKey(seat, s).toString('base64');
  return {
    seat: seat,
    friends: socialFriends(seat).map((s) => ({ seat: s, name: socialName(s) })),
    requests: requests,
    conversations: conversations,
    keys: keys,
    pending: requests.filter((r) => r.to === seat && r.status === 'pending').length
  };
}
/* 只推给这个座号的全部在线连接（同一账号多开也都能收到） */
function socialPush(seat, obj){
  const set = SOCIAL_SOCKETS.get(Number(seat));
  if (!set || !set.size) return;
  const s = JSON.stringify(obj);
  for (const c of set){
    if (c.readyState === 1){ try { c.send(s); } catch (_e) {} }
  }
}
socialLoad();
socialMasterKey();
socialPurge();
setInterval(socialPurge, 3600 * 1000).unref();     // 每小时清一次 30 天前的消息和图片

async function handleApi(route, req, res){
  /* 目录改了就立刻拉齐所有派生表：管理员刷新后台那一屏即可看到新皮肤，不用重启进程 */
  reloadGunCatalogIfChanged();
  if (req.method === 'OPTIONS'){
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      /* 页面放在香港、接口在上海时每个 POST 都会带预检；
         缓存一天，玩家每次打开只多一次 OPTIONS，而不是每个请求都多一次 */
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }
  /* GET 只放行诊断接口：部署自检用 curl 直接打，不用构造 POST body。
     其余接口一律 POST（账号/设置类带请求体）。 */
  if (req.method !== 'POST' && !(req.method === 'GET' && route === 'diag')){
    sendJson(res, { err: 'method' }); return;
  }
  let b = {};
  /* GET diag 没有请求体，跳过读取；其余 POST 接口读 32KB 上限的 body。 */
  if (!(req.method === 'GET' && route === 'diag')){
    /* 图片密文最大 8MB（base64 后约 11MB），只有图片接口放宽，其余仍限 32KB */
    try { b = await readJsonBody(req, route === 'chat/image' ? (12 * 1024 * 1024) : 32768); }
    catch (_e) { sendJson(res, { err: 'bad' }); return; }
  }
  const ip = accClientIp(req);

  /* 公开的限免状态：客户端每 60 秒拉一次，限时免费到点/后台改配置能及时生效，
     不用等玩家重新登录。只返回"当前生效"的项，不含账号信息。 */
  if (route === 'skins'){ sendJson(res, { ok: 1, free: skinFreePublic(), charSkins: charSkinPublic(), now: Date.now() }); return; }
  /* 部署自检：返回"当前运行的服务端"到底是不是最新代码的硬证据。
     公开无需登录，专门用来验证"我上传的新 server.js 有没有真正生效"——
     光看文件没用，必须问正在跑的进程。哈希取自进程实际加载的源文件，
     新代码一上传哈希就会变；MAP_IDS/包点表是运行时真值，不是文件里的字面量。 */
  if (route === 'diag'){
    let selfHash = '', selfBytes = 0, selfMtime = 0;
    try {
      const buf = fs.readFileSync(__filename);
      selfHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      selfBytes = buf.length;
      selfMtime = fs.statSync(__filename).mtimeMs;
    } catch (_e) { selfHash = 'read-fail'; }
    sendJson(res, {
      ok: 1,
      now: Date.now(),
      uptimeSec: Math.floor(process.uptime()),
      /* 下面几项来自运行时内存，是"这个进程加载了哪版代码"的铁证 */
      MAP_IDS: MAP_IDS,
      hasSandfort: MAP_IDS.includes('sandfort'),
      bombSites: Object.keys(BOMB_SITE_BY_MAP),
      sandfortSites: BOMB_SITE_BY_MAP.sandfort || null,
      /* 源文件指纹：上传新文件后重新 curl 这里，哈希/字节数会变 */
      serverJs: { sha256_16: selfHash, bytes: selfBytes, mtime: selfMtime },
      build: BUILD || null
    });
    return;
  }
  /* 大厅「服务器状态」：在线人数 / 房间数 / pstate 转发速率 / 已运行秒数。
     人数按"人"算，不按连接算：
       · 一个已登录账号开几条连接（对局连接 + 开发者控制连接 + 浏览器多开）只算 1；
       · 控制连接（ctl）本身不是玩家，直接排除；
       · 没登录、只在大厅轮询的浏览器按 IP 去重，且如果这个 IP 上已经有登录账号，
         就不再重复计（同一台机器开页面 + 进游戏只算 1 个人）。
     代价：同一个出口 IP（网吧/校园网 NAT）后面站着几个没登录的人只算 1 个；
     登录账号永远各算各的，不受影响。 */
  if (route === 'status'){
    const now = Date.now();
    const sid = b && b.sid ? String(b.sid).slice(0, 48) : '';
    if (sid) LOBBY_SEEN.set(sid, { t: now, ip });
    for (const [k, v] of LOBBY_SEEN){
      const t = (v && typeof v === 'object') ? v.t : v;   // 兼容旧格式（纯时间戳）
      if (now - t > 20000) LOBBY_SEEN.delete(k);
    }
    const authedKeys = new Set();
    const authedIps = new Set();
    const otherIps = new Set();
    for (const c of wss.clients){
      if (c._ctl) continue;                       // 控制连接不是玩家
      const cip = c._ip || '';
      if (c.accKey){
        authedKeys.add(c.accKey);
        if (cip) authedIps.add(cip);
      } else if (cip){
        otherIps.add(cip);                        // 连上但还没 hello 的（短暂）
      }
    }
    for (const [, v] of LOBBY_SEEN){
      if (v && v.ip) otherIps.add(v.ip);
    }
    let players = authedKeys.size;
    for (const ip of otherIps) if (!authedIps.has(ip)) players++;
    sendJson(res, { ok: 1, build: BUILD, rooms: rooms.size, players,
                    pstate: SERVER_STAT.pstateRate, uptime: Math.round(process.uptime()),
                    bw: SERVER_STAT.bw, bwCap: BW_CAP_MBPS });
    return;
  }

  /* 启动公告：公开只读。开关、条数、文案全在服务端，客户端改本地代码也伪造不出来。 */
  if (route === 'notice'){ sendJson(res, noticePublic()); return; }
  /* 模式管控：公开只读。每个模式三态 —— on（正常）/ dev（显示但提示正在开发）/ hidden（入口隐藏）。
     客户端大厅启动时拉一次，之后靠 WebSocket 的 modes 广播实时更新。 */
  if (route === 'modes'){ sendJson(res, { ok: 1, policy: modePolicyPublic() }); return; }

  /* ===== 入口密码：后台入口 / 开发者管理 =====
     /api/access/verify：只回答密码对不对。
       · admin：必须是座号 57 的已登录账号；答对后再调 /api/access/unlock 开锁。
       · dev：不要求登录（沿用旧版"知道口令就能开面板"的语义，只是口令改成可配置）。
       开锁票据只绑后台入口、记在服务端会话上；所有 /api/admin/* 都会再验一次，
       所以同学就算知道座号+生日登进了管理员号，没有第二道密码也调不动后台。
       按 IP 限速，防止对着密码硬试。 */
  if (route === 'access/verify' || route === 'access/unlock'){
    const which = (b.which === 'dev') ? 'dev' : (b.which === 'admin') ? 'admin' : '';
    if (!which || (route === 'access/unlock' && which !== 'admin')){ sendJson(res, { err:'which' }); return; }
    const lk = 'access|' + which + '|' + ip;
    const wait = accLockLeft(ip, lk);
    if (wait){ sendJson(res, { err:'lock', wait }); return; }
    let sess = null;
    if (which === 'admin'){
      sess = accSession(b.token);
      if (!sess){ sendJson(res, { err:'invalid' }); return; }
      if (sess.banned || !accIsAdmin(sess.user)){ sendJson(res, { err:'denied' }); return; }
    }
    if (accessNorm(b.pass) !== accessNorm(ACCESS[which])){
      accFail(ip, lk);
      sendJson(res, { err:'pass' });
      return;
    }
    ACC.fails.delete(ip + '|' + lk);
    if (route === 'access/unlock') gateMap(b.token).admin = true;
    sendJson(res, { ok:1, which });
    return;
  }
  /* 改密码：只能在后台里改，要求管理员身份 + 后台入口已开锁。
     改完让其它会话的票据全部失效（自己保留，免得改完立刻被踢出去）。 */
  if (route === 'access/set'){
    const s = accSession(b.token);
    if (!s){ sendJson(res, { err:'invalid' }); return; }
    if (s.banned || !accIsAdmin(s.user) || !gateHas(b.token, 'admin')){ sendJson(res, { err:'denied' }); return; }
    const which = (b.which === 'dev') ? 'dev' : (b.which === 'admin') ? 'admin' : '';
    if (!which){ sendJson(res, { err:'which' }); return; }
    const pass = String(b.pass == null ? '' : b.pass).trim();
    if (!pass || pass.length > 32){ sendJson(res, { err:'len' }); return; }
    ACCESS[which] = pass;
    ACCESS.at = Date.now();
    accessSaveNow();
    for (const tk of GATES.keys()) if (tk !== b.token) GATES.delete(tk);
    console.log('[access] ' + (which === 'admin' ? '后台入口' : '开发者管理') + ' 密码已修改，其它会话票据已作废');
    sendJson(res, { ok:1 });
    return;
  }
  /* 本会话后台入口是否已开锁：前端打开后台时先问一次，开着就不再弹密码框。
     只回答状态，不泄露任何密码；换浏览器=新 token=未开锁，必须重新输。 */
  if (route === 'access/status'){
    const s = accSession(b.token);
    if (!s){ sendJson(res, { err:'invalid' }); return; }
    sendJson(res, { ok:1, admin: gateHas(b.token, 'admin') && accIsAdmin(s.user) });
    return;
  }
  /* 后台「密码设置」页读取当前值：要求管理员身份 + 入口已开锁。
     密码以明文回显在后台（开发者自己要看要改），接口本身受口令保护。 */
  if (route === 'access/get'){
    const s = accSession(b.token);
    if (!s){ sendJson(res, { err:'invalid' }); return; }
    if (s.banned || !accIsAdmin(s.user) || !gateHas(b.token, 'admin')){ sendJson(res, { err:'denied' }); return; }
    sendJson(res, { ok:1, admin:ACCESS.admin, dev:ACCESS.dev, at:ACCESS.at });
    return;
  }

  if (route === 'register'){
    /* 自助注册已经取消：账号只能由「座号 + 出生月日」在登录时自动建立。
       留这个分支只为让旧客户端拿到一个明确的原因，而不是 noroute。 */
    sendJson(res, { err: 'closed' });
    return;
  }

  /* 设置 / 修改账号密码：必须已登录。第一次设置不用旧密码；已经设过再改
     必须先答对旧密码，避免别人捡到没锁屏的设备就把密码改掉。 */
  if (route === 'password/set'){
    const s = accSession(b.token);
    if (!s){ sendJson(res, { err:'invalid' }); return; }
    if (s.banned){ sendJson(res, { err:'banned' }); return; }
    const secIp = accClientIpStrict(req);
    const wait = pwdLockLeft(secIp);
    if (wait){ sendJson(res, { err:'lock', wait }); return; }
    const pass = pwdNorm(b.pass);
    if (pass.length < 4 || pass.length > 32){ sendJson(res, { err:'len' }); return; }
    const had = pwdHas(s.user);
    if (had && !(await pwdCheck(s.user, b.old))){
      const f = pwdFail(secIp);
      sendJson(res, { err:'old', left:f.left, lock:f.lock });
      return;
    }
    await pwdSet(s.user, pass);
    PW_FAILS.delete(secIp);
    /* 设/改密码后，这个账号在别的设备上的旧 token 一律作废，
       免得之前靠座号+生日混进来的会话继续挂着；当前这台保留，改完不被自己踢掉。 */
    for (const tk of Object.keys(ACC.tokens)){
      const t = ACC.tokens[tk];
      if (t && t.u === s.key && tk !== b.token) delete ACC.tokens[tk];
    }
    accSave();
    console.log('[auth] 账号密码已' + (had ? '修改' : '设置') + '：座号 ' + s.user.seat + '（' + secIp + '）');
    sendJson(res, { ok:1, pwd:1 });
    return;
  }

  /* 第二阶段登录：座号+生日换来的 ticket + 账号密码 → 正式 token。
     ticket 只认同一 IP、5 分钟内有效；答错 3 次连第一步都进不来。 */
  if (route === 'password/verify'){
    const secIp = accClientIpStrict(req);
    const wait = pwdLockLeft(secIp);
    if (wait){ sendJson(res, { err:'lock', wait }); return; }
    const rec = pwdTicketGet(b.ticket, secIp);
    if (!rec){ sendJson(res, { err:'ticket' }); return; }
    const u = ACC.users[rec.key];
    if (!u){ sendJson(res, { err:'invalid' }); return; }
    if (u.banned){ sendJson(res, { err:'banned' }); return; }
    if (!(await pwdCheck(u, b.pass))){
      const f = pwdFail(secIp);
      sendJson(res, { err:'pass', left:f.left, lock:f.lock });
      return;
    }
    pwdTicketBurn(b.ticket);
    PW_FAILS.delete(secIp);
    sendJson(res, loginPayload(u, rec.key));
    return;
  }

  if (route === 'login'){
    /* 唯一登录方式：座号（1–60）+ 出生月日（身份证第 11–14 位）。
       名单里没有这个座号、或者月日对不上，一律拒绝 —— 不做任何"兜底放行"。 */
    const seat = parseInt(b.seat, 10);
    const md = String(b.md == null ? '' : b.md).replace(/\D/g, '');
    if (!Number.isInteger(seat) || seat < 1 || seat > ROSTER_MAX_SEAT){
      sendJson(res, { err: 'seat' }); return;
    }
    const secIp = accClientIpStrict(req);
    const pwWait = pwdLockLeft(secIp);          // 密码输错被封的 IP，第一步也别想重开一局
    if (pwWait){ sendJson(res, { err:'lock', wait:pwWait }); return; }
    const ent = rosterFind(seat);
    if (!ent){ sendJson(res, { err: 'noseat' }); return; }
    if (!rosterBirthOk(md)){ sendJson(res, { err: 'birth' }); return; }
    const base = 'seat:' + seat;
    const lock = accLockLeft(ip, base);
    if (lock){ sendJson(res, { err: 'lock', wait: lock }); return; }
    if (md !== ent.birth){ accFail(ip, base); sendJson(res, { err: 'birth' }); return; }
    ACC.fails.delete(ip + '|' + base);

    /* 第一次登录即建号：座号就是账号主键，一个座号永远只有一个账号。
       姓名以名单为准（后台改了名字，下次登录自动跟着变）。 */
    const key = accSeatKey(seat);
    let u = ACC.users[key];
    if (!u){
      u = { seat: seat, name: ent.name, salt: '', hash: '',
            created: Date.now(), lastLogin: Date.now(), banned: false,
            set: null, unlocked: ['default'], gunskins: [] };
      ACC.users[key] = u;
      accWriteNow();
      accBackupSnapshot();
      console.log('[auth] 建号 座号 ' + (seat < 10 ? '0' : '') + seat + ' ' + ent.name + '（' + ip + '）');
    } else {
      u.name = ent.name;
      u.seat = seat;
    }
    if (u.banned){ sendJson(res, { err: 'banned' }); return; }
    /* 设了密码：只发一次性票据，绝不先发 token —— 否则二级密码形同虚设。 */
    if (pwdHas(u)){
      const ticket = pwdTicketIssue(key, secIp);
      console.log('[auth] 登录待密码 座号 ' + (seat < 10 ? '0' : '') + seat + ' ' + u.name + '（' + ip + '）');
      sendJson(res, { ok:1, needPass:1, ticket:ticket, seat:seat, name:u.name, pwd:1 });
      return;
    }
    sendJson(res, loginPayload(u, key));
    return;
  }

  /* 会话校验：客户端带着本地缓存的 token 来问"这个号还能用吗"。
     不存在 / 过期 / 被封 → 一律回 err，客户端据此踢回登录页。
     免密续期也算一次上线：有 token 的老玩家从不输密码，若只在 /api/login
     刷新 lastLogin，后台「最近在线」会永远停在他注册那天，毫无意义。 */
  if (route === 'session'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    if (s.banned) { sendJson(res, { err: 'banned' }); return; }
    s.user.lastLogin = Date.now();              // accSession 内已 accSave()，不额外写盘
    sendJson(res, { ok: 1, user: s.user.name, seat: s.user.seat || 0,
      admin: accIsAdmin(s.user), set: s.user.set || null, ban: playBanLeft(s.user),
      skins: accUnlocked(s.user), gunowned: accGunOwned(s.user), free: skinFreePublic(),
      charSkins: charSkinPublic(), pwd: pwdHas(s.user) ? 1 : 0 });
    return;
  }

  /* 有没有"没打完的对局"：客户端刷新/重新登录后先问一句，
     有就直接把人送回原房间（服务端那边还挂着他的掉线保留实体）。 */
  if (route === 'match/pending'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    const key = s.key || accKey(s.user.name);
    const tab = String(b.tab || '');
    let hit = null;
    for (const rr of rooms.values()){
      if (rr.bombPhase === 'end') continue;          // 已经结算完的局不再拉人
      for (const q of rr.players.values()){
        if (q.accKey !== key) continue;
        /* 不要求 offline：刷新时旧连接的 close 可能比这次查询晚到，
           同一个标签页的实体还挂着在线标记，这时也必须能认出来。
           带 tab 就只认自己标签页的实体（两个标签页各玩各的，不会互相弹窗）。 */
        if (tab ? q.tabId === tab : q.offline){ hit = { rr, q }; break; }
      }
      if (hit) break;
    }
    if (hit){
      sendJson(res, { ok: 1, room: hit.rr.code, roomType: hit.rr.rtype || 'normal',
        map: hit.rr.map || '', mode: hit.rr.gameMode || 'bomb', t: hit.q.offlineAt || 0,
        /* 位置随 pending 一起给客户端：点「返回对局」后先落到原位置再开第一帧，
           否则会先在出生点闪一下再被拉回去 */
        x: hit.q.x, y: hit.q.y, z: hit.q.z, yaw: hit.q.yaw, pitch: hit.q.pitch });
      return;
    }
    sendJson(res, { ok: 1, room: null });
    return;
  }

  /* 用户选择"不回去了"：把挂着的掉线保留实体删掉，别让他下一局还背着旧局 */
  if (route === 'match/abandon'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    const key = s.key || accKey(s.user.name);
    const tab = String(b.tab || '');
    const wantRoom = String(b.room || '');
    for (const rr of rooms.values()){
      for (const q of rr.players.values()){
        /* 只处理自己的实体：带 tab 的客户端不能把另一个标签页的实体删掉。
           不要求 offline（旧连接的 close 可能还没到）。
           关掉标签页再重开时 tab 会变，但弹窗里带了房间号，按房间号也能对上。 */
        if (q.accKey === key
            && (!tab || q.tabId === tab || (wantRoom && rr.code === wantRoom))){
          /* 中途退出也保留他本局已经打出的数据，标 left=1 供战绩页显示"中途退出" */
          rr.leftStats = rr.leftStats || [];
          rr.leftStats.push({
            seat: q.seat || 0, name: q.name || '', team: q.team || null,
            kills: q.kills | 0, deaths: q.deaths | 0, headshots: q.headshots | 0,
            shots: q.shots | 0, hits: q.hits | 0, offline: 0, left: 1
          });
          rr.players.delete(q.id);
          releaseCar(rr, q.id);
          if (rr.settled) rr.settled.delete(q.id);
          {
            const gone = [];
            for (const rec of rr.bots.values()) if (rec.owner === q.id) gone.push(rec.s);
            if (gone.length) {
              for (const s of gone) rr.bots.delete(q.id + ':' + s);
              broadcast(rr, { type: 'botdespawn', o: q.id, s: gone });
            }
          }
          if (rr.hostId === q.id) {
            const nx = rr.players.values().next().value;
            rr.hostId = nx ? nx.id : null;
          }
          broadcast(rr, { type: 'leave', id: q.id });
          broadcast(rr, { type: 'players', players: playerList(rr) });
          sendTeams(rr);
          sendRoomInfo(rr);
          if (!rr.players.size) destroyRoom(rr);
          console.log('[match] 放弃未完成对局', q.name, '房间', rr.code);
          sendJson(res, { ok: 1, removed: 1 });
          return;
        }
      }
    }
    sendJson(res, { ok: 1, removed: 0 });
    return;
  }

  /* 个人战绩：只返回"本人座号确实参加过"的对局，别人的对局不会出现在这里 */
  if (route === 'match/mine'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    const seat = Number(s.user.seat) || 0;
    const list = MATCHES.filter(function(g){
      return (g.players || []).some(function(p){ return (p.seat | 0) === seat; });
    }).slice(0, 100);
    sendJson(res, { ok: 1, seat, list, total: list.length });
    return;
  }

  /* ===== 好友 / 私聊接口 =====
     全部靠 token 认人，body 里的 from 一律不采信；加好友只收对方座号，
     名字从名单取，客户端伪造不了。 */
  if (route === 'social/state' || route === 'social/add'
      || route === 'social/respond' || route === 'chat/history' || route === 'chat/read'
      || route === 'chat/export' || route === 'chat/revoke'
      || route === 'chat/image' || route === 'chat/image/get'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    if (s.banned) { sendJson(res, { err: 'banned' }); return; }
    const me = Number(s.user.seat) || 0;

    if (route === 'social/state'){
      sendJson(res, Object.assign({ ok: 1 }, socialState(me)));
      return;
    }
    if (route === 'social/add'){
      const to = parseInt(b.seat, 10);
      if (!Number.isInteger(to) || to < 1 || to > ROSTER_MAX_SEAT){ sendJson(res, { err: 'seat' }); return; }
      if (to === me){ sendJson(res, { err: 'self' }); return; }
      if (!rosterFind(to)){ sendJson(res, { err: 'noseat' }); return; }
      if (socialIsFriend(me, to)){ sendJson(res, { err: 'friend' }); return; }
      if (SOCIAL.requests.some((r) => r.status === 'pending'
          && ((r.from === me && r.to === to) || (r.from === to && r.to === me)))){
        sendJson(res, { err: 'pending' }); return;
      }
      const req = { id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8),
                    from: me, to: to, status: 'pending', t: Date.now() };
      SOCIAL.requests.push(req);
      if (SOCIAL.requests.length > 1000) SOCIAL.requests.splice(0, SOCIAL.requests.length - 1000);
      socialSave();
      socialPush(to, { type: 'friend_req', id: req.id, from: me, name: socialName(me), t: req.t });
      console.log('[social] 申请 座号 ' + me + ' → ' + to);
      sendJson(res, { ok: 1, id: req.id });
      return;
    }
    if (route === 'social/respond'){
      const r = SOCIAL.requests.find((x) => x.id === b.id && x.to === me && x.status === 'pending');
      if (!r){ sendJson(res, { err: 'notfound' }); return; }
      const accept = !!b.accept;
      r.status = accept ? 'accepted' : 'rejected';
      r.t = Date.now();
      if (accept){
        for (const [who, other] of [[r.from, r.to], [r.to, r.from]]){
          const key = String(who);
          const list = socialFriends(who);
          if (list.indexOf(other) < 0){ list.push(other); SOCIAL.friends[key] = list; }
        }
      }
      socialSave();
      const out = { type: 'friend_result', id: r.id, status: r.status, peer: me, name: socialName(me) };
      socialPush(r.from, out);
      socialPush(me, { type: 'friend_sync', id: r.id, status: r.status });
      console.log('[social] 处理申请 ' + r.id + ' → ' + r.status + '（座号 ' + me + '）');
      sendJson(res, { ok: 1, status: r.status });
      return;
    }
    /* 聊天正文一律是密文：cipher = { iv(base64), ct(base64) }，服务端不解也不存明文 */
    if (route === 'chat/image' || route === 'chat/image/get'){
      if (route === 'chat/image'){
        const to = parseInt(b.to, 10);
        if (!Number.isInteger(to) || to < 1 || to > ROSTER_MAX_SEAT){ sendJson(res, { err: 'seat' }); return; }
        if (!socialIsFriend(me, to)){ sendJson(res, { err: 'notfriend' }); return; }
        if (!socialValidCipher(b.cipher, SOCIAL_IMG_MAX)){ sendJson(res, { err: 'img' }); return; }
        const mime = String(b.mime || 'image/png');
        if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)){ sendJson(res, { err: 'mime' }); return; }
        const raw = Buffer.from(b.cipher.ct, 'base64');
        const id = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
        try { fs.mkdirSync(SOCIAL_FILES_DIR, { recursive: true }); }
        catch (e) { sendJson(res, { err: 'disk' }); return; }
        try { fs.writeFileSync(path.join(SOCIAL_FILES_DIR, id + '.bin'), raw); }
        catch (e) { sendJson(res, { err: 'disk' }); return; }
        const msg = { id: id, from: me, to: to, kind: 'image', t: Date.now(),
                      image: { id: id, mime: mime, size: raw.length,
                               w: Math.max(0, Math.min(4096, b.w | 0)),
                               h: Math.max(0, Math.min(4096, b.h | 0)), iv: b.cipher.iv } };
        SOCIAL.messages.push(msg);
        if (SOCIAL.messages.length > SOCIAL_MSG_KEEP)
          SOCIAL.messages.splice(0, SOCIAL.messages.length - SOCIAL_MSG_KEEP);
        /* 图片文件已经落盘，消息记录必须立刻同步落盘：
           否则这 250ms 内重启，记录丢了，图片会变成孤儿被清理掉。 */
        socialSaveNow();
        /* WS 只推元信息，图片密文由接收方按 id 拉取，避免大包走长连接 */
        socialPush(me, { type:'dm', id: msg.id, from: me, to: to, kind:'image', image: msg.image, t: msg.t });
        socialPush(to, { type:'dm', id: msg.id, from: me, to: to, kind:'image', image: msg.image, t: msg.t });
        sendJson(res, { ok: 1, id: id });
        return;
      }
      const id = String(b.id || '').replace(/[^A-Za-z0-9-]/g, '');
      const msg = SOCIAL.messages.find((m) => m.image && m.image.id === id
        && (m.from === me || m.to === me));
      if (!msg || msg.revoked){ sendJson(res, { err: 'notfound' }); return; }
      let data = '';
      try { data = fs.readFileSync(path.join(SOCIAL_FILES_DIR, id + '.bin')).toString('base64'); }
      catch (e) { sendJson(res, { err: 'notfound' }); return; }
      sendJson(res, { ok: 1, iv: msg.image.iv, mime: msg.image.mime, data: data });
      return;
    }
    if (route === 'chat/history' || route === 'chat/read' || route === 'chat/export'){
      const to = parseInt(b.seat, 10);
      if (!Number.isInteger(to) || to < 1 || to > ROSTER_MAX_SEAT){ sendJson(res, { err: 'seat' }); return; }
      if (!socialIsFriend(me, to)){ sendJson(res, { err: 'notfriend' }); return; }
      if (route === 'chat/read'){
        if (!SOCIAL.reads[String(me)]) SOCIAL.reads[String(me)] = {};
        const now = Date.now();
        SOCIAL.reads[String(me)][String(to)] = now;
        socialSave();
        /* 告诉对方「你发的消息我读到了」：对方会话列表的已读标记靠这条实时刷新 */
        socialPush(to, { type:'chat_read', by: me, t: now });
        sendJson(res, { ok: 1, t: now });
        return;
      }
      const all = SOCIAL.messages.filter((m) =>
        ((m.from === me && m.to === to) || (m.from === to && m.to === me))
        && (m.revoked || (m.image && m.image.id) || socialValidCipher(m.cipher, SOCIAL_IMG_MAX)));
      const pack = function(m){
        const o = { id: m.id, from: m.from, to: m.to, kind: m.kind || 'text', t: m.t };
        if (m.revoked){ o.revoked = true; o.by = m.by || m.from; o.name = m.name || socialName(m.by || m.from); o.rt = m.rt || m.t; return o; }
        if (m.cipher) o.cipher = m.cipher;
        if (m.image) o.image = m.image;
        return o;
      };
      /* 导出要全量，不走分页 */
      if (route === 'chat/export'){
        sendJson(res, { ok: 1, seat: me, peer: to, name: socialName(to), list: all.map(pack) });
        return;
      }
      /* 历史分页：before/beforeId 复合游标只看更早的（上拉加载），since/sinceId 只看更新的（增量）。
         只用时间会在「同一毫秒连发多条」时整批漏掉，所以再带一个 id 做次级排序。 */
      const limit = Math.max(10, Math.min(200, parseInt(b.limit, 10) || 100));
      const beforeId = String(b.beforeId || ''), sinceId = String(b.sinceId || '');
      const cursor = (m) => String(m.id || '');
      const pool = beforeId ? all.filter((m) => Number(m.t) < Number(b.before)
                                 || (Number(m.t) === Number(b.before) && cursor(m) < beforeId))
                 : sinceId ? all.filter((m) => Number(m.t) > Number(b.since)
                                 || (Number(m.t) === Number(b.since) && cursor(m) > sinceId))
                 : all;
      pool.sort(function(x, y){ return (Number(x.t) - Number(y.t)) || (cursor(x) < cursor(y) ? -1 : (cursor(x) > cursor(y) ? 1 : 0)); });
      const page = pool.slice(-limit);
      const first = page[0], last = page[page.length - 1];
      sendJson(res, { ok: 1, seat: me, peer: to, name: socialName(to),
                      list: page.map(pack), hasMore: pool.length > page.length,
                      oldest: first ? Number(first.t) : 0, oldestId: first ? cursor(first) : '',
                      newest: last ? Number(last.t) : 0, newestId: last ? cursor(last) : '' });
      return;
    }
    /* 无时限撤回：只许发件人撤自己的消息；正文/图片一律抹掉，不留密文，
       只保留一条撤回墓碑给双方显示「某某已撤回一条消息」。 */
    if (route === 'chat/revoke'){
      const id = String(b.id || '');
      const msg = SOCIAL.messages.find((m) => m.id === id && (m.from === me || m.to === me));
      if (!msg){ sendJson(res, { err: 'notfound' }); return; }
      if (msg.revoked){ sendJson(res, { ok: 1, id: id }); return; }
      if (msg.from !== me){ sendJson(res, { err: 'forbidden' }); return; }
      const who = socialName(me), now = Date.now();
      msg.revoked = true; msg.by = me; msg.name = who; msg.rt = now;
      delete msg.cipher; delete msg.image;
      if (id) { try { fs.unlinkSync(path.join(SOCIAL_FILES_DIR, id + '.bin')); } catch (_e) {} }
      socialSave();
      const out = { type:'msg_revoke', id: id, from: msg.from, to: msg.to,
                    name: who, t: now };
      socialPush(msg.from, out);
      socialPush(msg.to, out);
      sendJson(res, { ok: 1, id: id, name: who });
      return;
    }
  }

  /* ===== 皮肤解锁：用密码解锁「新角色」皮肤，解锁后该账号永久拥有 =====
     密码由服务端校验（大小写不敏感：输入统一 trim + 转小写后比对）。
     默认密码 demo666；目录项带 code 的用自己的密码（如老牛 demo888）。
     校验通过才把目标皮肤写进账号的 unlocked 列表并落盘，客户端改不了。 */
  if (route === 'unlock'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    if (s.banned) { sendJson(res, { err: 'banned' }); return; }
    /* 可解锁皮肤：只看目录里的 unlockable 标记，不在这里再列一遍 id，
       以后加一个密码解锁角色只改 CHAR_SKIN_DEFS_SRV。 */
    const target = String(b.skin || '').trim();
    const def = CHAR_SKIN_DEFS_SRV.find((d) => d.id === target);
    if (!def || !def.unlockable) { sendJson(res, { err: 'skin' }); return; }
    /* 独占皮肤：只归绑定座号，别人输对密码也不能解锁。 */
    const bSeat = SKIN_BOUND_SEAT[target];
    if (bSeat && parseInt(s.user.seat, 10) !== bSeat){ sendJson(res, { err: 'bound' }); return; }
    const pass = String(b.pass || '').trim().toLowerCase();
    const need = String(def.code || 'demo666').trim().toLowerCase();
    if (pass !== need){ sendJson(res, { err: 'pass' }); return; }
    const u = s.user;
    const list = accUnlocked(u);
    if (list.indexOf(target) < 0){ list.push(target); u.unlocked = list; accWriteNow(); }
    console.log('[auth] 解锁皮肤 ' + target + ' → 座号 ' + (u.seat || 0) + ' ' + u.name);
    sendJson(res, { ok: 1, skins: accUnlocked(u) });
    return;
  }

  /* 账号设置（画质 / 键位 / 界面布局 / 悬浮激光…）跟着账号走，换设备也一致。
     整包覆盖写：客户端一次提交完整对象，不玩增量合并 —— 设置量小，覆盖最简单也最不会错。
     限 16KB：正常一份设置不到 2KB，超了必然是有人在塞垃圾。 */
  if (route === 'settings'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    if (s.banned) { sendJson(res, { err: 'banned' }); return; }
    if (b.get){ sendJson(res, { ok: 1, set: s.user.set || null }); return; }
    const set = b.set;
    if (!set || typeof set !== 'object' || Array.isArray(set)) { sendJson(res, { err: 'bad' }); return; }
    /* 权限兜底：人物皮肤必须是「已解锁 / 当前限免」；枪皮同理（已拥有 / 当前限免）。
       客户端选完再发上来，服务端不信客户端，过期/伪造的一律改回 default。 */
    if (typeof set.skin !== 'string' || !charSkinAllowedFor(s.user, set.skin)) set.skin = 'default';
    if (set.gskins && typeof set.gskins === 'object') set.gskins = cleanGunSkinsFor(s.user, set.gskins);
    let raw = '';
    try { raw = JSON.stringify(set); } catch (_e) { sendJson(res, { err: 'bad' }); return; }
    if (raw.length > 16384) { sendJson(res, { err: 'big' }); return; }
    s.user.set = set;
    s.user.setAt = Date.now();
    accSave();                                     // 400ms 合并写盘，连点开关也只落一次
    sendJson(res, { ok: 1, skin: set.skin, gskins: set.gskins || cleanGunSkins(null), free: skinFreePublic() });
    return;
  }

  /* ===== 后台（仅座号 57）：账号管理 / 皮肤 / 公告 / 模式 ===== */
  if (route === 'admin/list' || route === 'admin/ban'
      || route === 'admin/skins' || route === 'admin/skinfree'
      || route === 'admin/user' || route === 'admin/grant'
      || route === 'admin/notice' || route === 'admin/notice/save' || route === 'admin/notice/toggle'
      || route === 'admin/modes' || route === 'admin/modes/save'
      || route === 'admin/matches'
      || route === 'admin/roster/save' || route === 'admin/roster/del'){
    const s = accSession(b.token);
    if (!s) { sendJson(res, { err: 'invalid' }); return; }
    if (s.banned || !accIsAdmin(s.user)) { sendJson(res, { err: 'denied' }); return; }
    /* 第二道锁：座号 57 还得先在后台入口输对密码。光知道座号+生日登进来
       不足以调后台接口——这正是"同学可能登我的号"那层风险要挡的东西。 */
    if (!gateHas(b.token, 'admin')) { sendJson(res, { err: 'gate' }); return; }

    /* 账号管理 = 名单 + 账号 合成一张表：名单里有谁就列谁，没登录过的显示
       「还没登录过」，登录过的带上最近在线 / 封禁状态。 */
    if (route === 'admin/list'){
      const list = rosterSorted().map((e) => {
        const u = ACC.users[accSeatKey(e.seat)] || null;
        return {
          seat: e.seat,
          name: e.name,
          birth: e.birth,
          loggedIn: u ? 1 : 0,                  // 是否登录过（有账号）
          admin: accIsAdmin(u),
          created: u ? (u.created || 0) : 0,
          lastLogin: u ? (u.lastLogin || 0) : 0,
          banned: u ? !!u.banned : false,
          banUntil: u ? playBanLeft(u) : 0
        };
      });
      sendJson(res, { ok: 1, list, adminSeat: ADMIN_SEAT, maxSeat: ROSTER_MAX_SEAT, now: Date.now() });
      return;
    }

    /* 历史战绩：最新的在前。客户端只看不写，所以直接给最近 200 场。 */
    if (route === 'admin/matches'){
      sendJson(res, { ok: 1, list: MATCHES.slice(0, 200), total: MATCHES.length, now: Date.now() });
      return;
    }

    if (route === 'admin/roster/save'){
      const r = rosterCleanEntry(b);
      if (!r.ok){ sendJson(res, { err: r.err }); return; }
      const before = ROSTER[r.entry.seat];
      ROSTER[r.entry.seat] = r.entry;
      if (!rosterSaveNow()){
        if (before) ROSTER[r.entry.seat] = before; else delete ROSTER[r.entry.seat];
        sendJson(res, { err: 'roster' }); return;
      }
      /* 已有账号同步改名（生日只影响下次登录，已登录的会话不用动） */
      const u = ACC.users[accSeatKey(r.entry.seat)];
      if (u && u.name !== r.entry.name){ u.name = r.entry.name; accWriteNow(); }
      console.log('[admin] 名单保存 座号 ' + r.entry.seat + ' ' + r.entry.name
        + ' 生日 ' + r.entry.birth + (r.entry.id ? (' 身份证 ' + r.entry.id) : ' 无身份证'));
      sendJson(res, { ok: 1, item: r.entry, items: rosterSorted() });
      return;
    }

    if (route === 'admin/roster/del'){
      const seat = parseInt(b.seat, 10);
      if (!Number.isInteger(seat) || !ROSTER[seat]){ sendJson(res, { err: 'noseat' }); return; }
      if (seat === ADMIN_SEAT){ sendJson(res, { err: 'self' }); return; }
      const old = ROSTER[seat];
      delete ROSTER[seat];
      if (!rosterSaveNow()){ ROSTER[seat] = old; sendJson(res, { err: 'roster' }); return; }
      /* 名单删掉，对应的账号和所有登录凭证一起清掉，避免"名单里没有、号还在" */
      const key = accSeatKey(seat);
      if (ACC.users[key]){
        kickAccount(key, { type: 'authfail', why: 'deleted' });
        delete ACC.users[key];
        for (const tk of Object.keys(ACC.tokens)) if (ACC.tokens[tk].u === key) delete ACC.tokens[tk];
        accWriteNow();
      }
      console.log('[admin] 名单删除 座号 ' + seat + ' ' + old.name);
      sendJson(res, { ok: 1, seat, items: rosterSorted() });
      return;
    }

    if (route === 'admin/skins'){
      sendJson(res, Object.assign({ ok: 1 }, skinAdminList()));
      return;
    }

    /* ===== 按账号赠送 / 收回皮肤 =====
       · 人物皮写进 u.unlocked，枪皮写进 u.gunskins —— 和 /api/unlock 解锁是同一份
         数据，所以「拥有」在 charSkinAllowedFor / gunSkinAllowedFor 里自动生效，
         客户端上报的皮肤也会被放行，不需要另开一条权限通道。
       · q 支持座号（纯数字）或名字（大小写不敏感）；admin/grant 也可直接传 seat。
       · admin/user 只查不写，用来在赠送前确认目标账号和当前已拥有的皮肤。 */
    if (route === 'admin/user' || route === 'admin/grant'){
      /* 座号优先；纯数字按座号、其它按姓名，都会回落到名单（没登录过也能先建号再发） */
      const q = String(b.q == null ? '' : b.q).trim();
      const hit = b.seat != null ? accEnsureSeat(b.seat)
                : (/^\d+$/.test(q) ? accEnsureSeat(q) : accEnsureByName(q));
      if (!hit){ sendJson(res, { err: 'nouser' }); return; }
      const u = hit.u;
      const ownedChar = () => accUnlocked(u).filter((x) => x !== 'default');
      const ownedGun  = () => (Array.isArray(u.gunskins) ? u.gunskins.slice() : []);

      if (route === 'admin/user'){
        sendJson(res, { ok: 1, seat: u.seat, name: u.name,
                        char: ownedChar(), gun: ownedGun() });
        return;
      }

      const type = (b.type === 'gun') ? 'gun' : 'char';
      const key = String(b.key || '');
      const remove = (b.action === 'remove');
      if (type === 'char'){
        if (key === 'default' || !CHAR_SKIN_DEFS_SRV.some((d) => d.id === key)){
          sendJson(res, { err: 'skin' }); return;
        }
        /* 独占皮肤不能发给别的座号（绑定座号本身由 accUnlocked 自动下发，不需要赠送）。 */
        const bSeat = SKIN_BOUND_SEAT[key];
        if (!remove && bSeat && parseInt(u.seat, 10) !== bSeat){
          sendJson(res, { err: 'bound' }); return;
        }
        const list = accUnlocked(u);
        const at = list.indexOf(key);
        if (remove){ if (at >= 0){ list.splice(at, 1); u.unlocked = list; } }
        else if (at < 0){ list.push(key); u.unlocked = list; }
      } else {
        const ci = key.indexOf(':');
        const w = ci > 0 ? key.slice(0, ci) : '';
        const sid = ci > 0 ? key.slice(ci + 1) : '';
        if (!w || !GUN_SKIN_ALLOWED[w] || sid === 'default'
            || GUN_SKIN_ALLOWED[w].indexOf(sid) < 0){
          sendJson(res, { err: 'skin' }); return;
        }
        if (!Array.isArray(u.gunskins)) u.gunskins = [];
        const at = u.gunskins.indexOf(key);
        if (remove){ if (at >= 0) u.gunskins.splice(at, 1); }
        else if (at < 0) u.gunskins.push(key);
      }
      accWriteNow();                                  // 后台低频操作，立刻落盘
      console.log('[admin] ' + (remove ? '收回' : '赠送') + '皮肤 ' + type + ' ' + key
        + ' → 座号 ' + (u.seat || 0) + ' ' + u.name);
      sendJson(res, { ok: 1, seat: u.seat, name: u.name, type, key,
                      action: remove ? 'remove' : 'add',
                      char: ownedChar(), gun: ownedGun() });
      return;
    }

    /* ---- 公告管理：读配置 / 独立开关 / 保存单条公告 ---- */
    if (route === 'admin/notice'){
      sendJson(res, Object.assign(noticePublic(), { maxLen: NOTICE_MAX_LEN, maxTitleLen: NOTICE_TITLE_MAX_LEN }));
      return;
    }

    if (route === 'admin/notice/toggle'){
      NOTICE.enabled = !!b.enabled;
      NOTICE.at = Date.now();
      noticeSaveNow();
      console.log('[admin] 启动公告 ' + (NOTICE.enabled ? '已开启' : '已关闭'));
      sendJson(res, Object.assign(noticePublic(), { maxLen: NOTICE_MAX_LEN, maxTitleLen: NOTICE_TITLE_MAX_LEN }));
      return;
    }

    if (route === 'admin/notice/save'){
      if (typeof b.content !== 'string') { sendJson(res, { err: 'content' }); return; }
      /* 标题留空不合法；老客户端不传 title 时保留服务器上已有的标题。 */
      if (b.title !== undefined){
        const title = noticeCleanTitle(b.title);
        if (!title) { sendJson(res, { err: 'title' }); return; }
        NOTICE.title = title;
      }
      const content = noticeClean(b.content);
      if (content.length > NOTICE_MAX_LEN) { sendJson(res, { err: 'toolong' }); return; }
      NOTICE.content = content;
      NOTICE.at = Date.now();
      noticeSaveNow();
      console.log('[admin] 启动公告已保存：标题「' + NOTICE.title + '」，正文 ' + content.length + ' 字');
      sendJson(res, Object.assign(noticePublic(), { maxLen: NOTICE_MAX_LEN, maxTitleLen: NOTICE_TITLE_MAX_LEN }));
      return;
    }

    /* ---- 模式管控：读配置 / 保存（保存后全网广播，立即生效） ---- */
    if (route === 'admin/modes'){
      sendJson(res, { ok: 1, policy: modePolicyPublic(), lock: modeLockPublic(),
                      states: MODE_STATES.slice(), at: Date.now() });
      return;
    }

    if (route === 'admin/modes/save'){
      const clean = modePolicyClean(b.policy);
      /* 允许整表清空（全部恢复正常），所以空对象是合法输入 */
      MODE_POLICY = clean;
      /* lock 只在请求里带了才改：别的工具只提交 policy 时不会把锁定开关清空 */
      if (b.lock !== undefined) MODE_LOCK = modeLockClean(b.lock);
      modePolicySaveNow();
      broadcastModes();
      enforceModePolicy();
      console.log('[admin] 模式管控已保存：' + JSON.stringify(MODE_POLICY)
        + '　单房间锁定：' + JSON.stringify(MODE_LOCK));
      sendJson(res, { ok: 1, policy: modePolicyPublic(), lock: modeLockPublic(),
                      states: MODE_STATES.slice(), at: Date.now() });
      return;
    }

    if (route === 'admin/skinfree'){
      const type = (b.type === 'char') ? 'char' : 'gun';
      const key = String(b.key || '');
      const mode = String(b.mode || '');
      if (['off', 'forever', 'until'].indexOf(mode) < 0) { sendJson(res, { err: 'mode' }); return; }
      let okKey = false;
      if (type === 'char'){
        okKey = CHAR_SKIN_DEFS_SRV.some((d) => d.id === key);
      } else {
        const ci = key.indexOf(':');
        const w = key.slice(0, ci), sid = key.slice(ci + 1);
        okKey = !!GUN_SKIN_DEFS_SRV[w] && GUN_SKIN_DEFS_SRV[w].some((p) => p[0] === sid);
      }
      if (!okKey) { sendJson(res, { err: 'skin' }); return; }
      let until = 0;
      if (mode === 'until'){
        until = parseInt(b.until, 10);
        if (!(until > Date.now())) { sendJson(res, { err: 'time' }); return; }
        if (until > Date.now() + 10 * 365 * 86400000) { sendJson(res, { err: 'time' }); return; }
      }
      skinSetFree(type, key, mode, until);
      console.log('[admin] 皮肤限免 ' + type + ' ' + key + ' -> ' + mode
        + (until ? (' 到 ' + new Date(until).toLocaleString()) : ''));
      sendJson(res, { ok: 1, free: skinFreePublic() });
      return;
    }

    if (route === 'admin/ban'){
      const seat = parseInt(b.seat, 10);
      if (!(seat >= 1 && seat <= ROSTER_MAX_SEAT)) { sendJson(res, { err: 'seat' }); return; }
      const key = accSeatKey(seat);
      const u = ACC.users[key];
      if (!u) { sendJson(res, { err: 'nouser' }); return; }
      if (accIsAdmin(u)) { sendJson(res, { err: 'self' }); return; }
      const min = Math.max(0, Math.min(525600, parseInt(b.minutes, 10) || 0));   // 0 = 解除，最多 1 年
      const until = min > 0 ? Date.now() + min * 60000 : 0;
      u.playBanUntil = until;
      accWriteNow();
      if (until) kickAccount(key, { type: 'playban', until });
      console.log('[admin] ' + (until ? ('限时封禁 座号 ' + seat + ' ' + u.name + ' ' + min + ' 分钟')
                                    : ('解除限制 座号 ' + seat + ' ' + u.name)));
      sendJson(res, { ok: 1, seat: seat, banUntil: until });
      return;
    }
  }

  if (route === 'logout'){
    if (typeof b.token === 'string' && ACC.tokens[b.token]){ delete ACC.tokens[b.token]; accSave(); }
    sendJson(res, { ok: 1 });
    return;
  }

  sendJson(res, { err: 'noroute' });
}

skinLoad();
accLoad();
rosterLoad();
matchesLoad();
noticeLoad();

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { res.writeHead(400).end('Bad Request'); return; }
  if (urlPath === '/ws' || urlPath.startsWith('/ws?')) { res.writeHead(426).end('Upgrade Required'); return; }
  /* 轻量测速端点：大厅选服界面用 fetch 打它来量两地延迟。
     必须带 CORS 头——页面在 3d 上、却要测 33d（跨域）。no-store 防缓存造假数据。 */
  if (urlPath === '/ping') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end('pong ' + Date.now());
    return;
  }
  if (urlPath.endsWith('/')) urlPath += 'index.html';
  /* 账号库在 data/ 里，绝不能能被静态服务当成普通文件吐出去（哈希+token 全在里面）。
     /data 整个目录一律 404，以后往里放对局记录/封禁表也不会漏。
     根目录那份是老路径，留着一起挡（老部署可能还有残留文件）。 */
  if (urlPath === '/accounts.json' || urlPath === '/accounts.json.tmp'
      || urlPath === '/data' || urlPath.startsWith('/data/')
      || urlPath === '/accounts.json.tmp.tmp'){
    res.writeHead(404).end('Not Found'); return;
  }
  /* 账号接口：/api/register /api/login /api/session /api/logout */
  if (urlPath.startsWith('/api/')){
    handleApi(urlPath.slice(5), req, res).catch((e) => {
      console.warn('[auth] 接口异常：' + e.message);
      try { sendJson(res, { err: 'server' }); } catch (_e) {}
    });
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403).end('Forbidden'); return; }
  serveStatic(req, res, filePath).catch(() => {
    try { res.writeHead(500).end('Internal Error'); } catch (_e) {}
  });
});

/* 单文件部署一致性检查：客户端源码在 game.js，index.html 是内联生成物。
   两者对不上时在启动日志里点名 —— 否则改了 game.js 忘了重新内联，
   页面会悄悄继续用旧代码（这类"改了没生效"最难查）。 */
setImmediate(() => {
  try {
    const htmlPath = path.join(PUBLIC_DIR, 'index.html');
    const jsPath = path.join(PUBLIC_DIR, 'game.js');
    if (!fs.existsSync(jsPath) || !fs.existsSync(htmlPath)) return;
    const htmlText = fs.readFileSync(htmlPath, 'utf8');
    const inlined = htmlText.indexOf('INLINE-GAME-SRC') >= 0;
    if (!inlined) {
      console.warn('[static] index.html 未内联客户端：页面会通过网络加载 game.js');
      return;
    }
    const hs = fs.statSync(htmlPath);
    const js = fs.statSync(jsPath);
    if (js.mtimeMs > hs.mtimeMs) {
      console.warn('[static] game.js 比 index.html 新：客户端改动还没内联，先跑 node tools/inline_game.js');
    }
  } catch (_e) {}
});

/* 启动预热：把入口和 three 先压好，避免第一个进来的玩家等压缩 */
setImmediate(() => {
  ['index.html', 'three.min.js'].forEach((name) => {
    loadAsset(path.join(PUBLIC_DIR, name)).then((it) => {
      console.log('[static] 预热 ' + name + '  ' + Math.round(it.raw.length / 1024) + 'KB' +
        (it.gzip ? ' → gzip ' + Math.round(it.gzip.length / 1024) + 'KB' : '') +
        (it.br ? ' → br ' + Math.round(it.br.length / 1024) + 'KB' : '') +
        (it.minified ? '（已瘦身）' : ''));
    }).catch((e) => console.warn('[static] 预热 ' + name + ' 失败：' + e.message));
  });
});


function makeId() { return Math.random().toString(36).slice(2, 10); }
function randHue() { return Math.floor(Math.random() * 360); }

const BUILD = 'r10';  // r10：后台管理（ID 1）：账号列表 / 限时封禁 / 重置密码 / 删除账号
const GUN_COUNT = 16;       // 武器槽索引上限，比当前注册表宽，客户端按自己的 WEAPONS 过滤
const NADE_SLOT_SRV = 4;    // 手雷槽。新增枪一律追加到手雷之后，不要插到它前面
const ALL_GUN_SLOTS = Array.from({length: GUN_COUNT}, (_, i)=>i).filter(i => i !== NADE_SLOT_SRV);
/* 合法地图 id：必须与客户端 MAPS 的键一致（plaza=广场对狙 / square=码头对峙） */
const MAP_IDS = ['plaza', 'square', 'planks', 'wpnadv', 'arcade', 'neighbor', 'sandfort'];   // planks=木板对掏 / wpnadv=武器进阶：特殊模式专用，不进选图 UI；arcade=娱乐场（400×400 空地）
/* 全场时长（秒）。玩法改成爆破回合制之后，"打满 10 分钟就结算"这条已经取消了，
   这里固定为 0 表示不限时：不会再有倒计时归零导致的强制收榜/开新场，
   一局打到炸弹引爆或拆除为止。想恢复限时改成正数即可，下面的判断都还会生效。 */
const MATCH_TIME = 0;
const RANK_SETTLE_MS = 1500;   // 结算后等客户端上报最终命中数据的时间
const RANK_SHOW_MS = 10000;    // 榜单展示时长，到点自动开新一局
const SPAWN_SLOTS = 12;        // 开局出生槽位数：均匀分布在以地图中心为圆心的圆周上

// ---------- 房间 ----------
const rooms = new Map(); // code -> Room
/* 供大厅「服务器状态」用的简易统计：每 5 秒刷新一次 pstate 转发速率 */
const SERVER_STAT = { pstateRate: 0, pstateN: 0, bwBytes: 0, bw: 0, bwBuckets: [], nicTx: null };
/* 整机网卡出口字节数（Linux 读 /proc/net/dev 的 tx_bytes 汇总）。
   Node 没有跨平台网卡计数器 API，读不到（Windows 开发机）时返回 null，
   自动回退到应用层统计（只算本进程发出去的报文）。 */
function readNicTx(){
  try {
    const t = fs.readFileSync('/proc/net/dev', 'utf8');
    const lines = t.split('\n');
    let tx = 0, ok = false;
    for (let i = 2; i < lines.length; i++){
      const s = lines[i].trim();
      if (!s) continue;
      /* 有的内核输出版本没有 "eth0: " 里的空格，所以按冒号切开再分字段，
         避免把接口名和第一个数字粘在一起。 */
      const ci = s.indexOf(':');
      if (ci < 0) continue;
      const name = s.slice(0, ci).trim();
      if (name === 'lo') continue;   // 跳过回环口：nginx 反代的 127.0.0.1 那一跳会重复计数
      const p = s.slice(ci + 1).trim().split(/\s+/);
      const v = +p[8];               // 前 8 个（0..7）是收包字段，第 9 个（下标 8）是 tx_bytes
      if (isFinite(v)){ tx += v; ok = true; }
    }
    return ok ? tx : null;
  } catch(_e){ return null; }
}
/* 大厅在线登记：sid -> 最后一次轮询时间。只用于「在线人数」的统计口径。 */
const LOBBY_SEEN = new Map();
function normalizeCode(c) {
  c = (c || '').toString().trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  return c || 'MAIN';
}
function genRoomCode() {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/1/O/I 等易混字符
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += cs[(Math.random() * cs.length) | 0];
  } while (rooms.has(code));
  return code;
}
/* 联机训练房邀请码：纯数字、短（默认 4 位，冲突时升到 5/6… 最多 8 位）。
   比自建房 6 位字母数字混合更好输入；数字段与字母段天然隔离，不会和普通/自建房房号撞。 */
function genTrainCode(){
  let len = 4;
  for (;;){
    let code = '';
    for (let i = 0; i < len; i++) code += '0123456789'[(Math.random() * 10) | 0];
    if (!rooms.has(code)) return code;
    if (len < 8) len++;     // 4 位池耗尽再升位，始终尽量短
  }
}
function getRoom(code) {
  code = normalizeCode(code);
  let r = rooms.get(code);
  if (!r) {
    r = {
      code, players: new Map(),
      /* 观战者（单房间锁定下，满员后进来的人）：不是参赛者，不占队伍、不计人数、
         不参与任何伤害与回合判定，只收房间广播。见 promoteSpec 的补位逻辑。 */
      specs: new Map(),
      matchRunning: false, matchEndsAt: 0, interEndsAt: 0,
      lastRank: null, rankPool: null, settleT: null, nextT: null,
      guns: ALL_GUN_SLOTS.slice(),  // 房主建房时选定的可用枪械（索引集合），默认全开
      /* 房间类型与房主：normal=团队竞技/爆破（全服匹配），custom=自建房。
         普通房间凑齐 MATCH_NEED 人由服务端自动开局；自建房由房主手动开。 */
      rtype: 'normal',
      hostId: null,
      /* 停在「结算界面」上、还没点「再来一局」的玩家 id。
         结算时全员标进来，谁点「再来一局」谁被移出；凑齐开局条件时要求
         房间里所有人都已移出 —— 否则一个人点重开，会把还看着战绩的人一起拖进新一局。 */
      settled: new Set(),
      minP: 2,                   // 自建房：房主设定的最低开打人数
      maxP: 10,                  // 自建房：房主设定的房间最多人数（上限 50，每队按 maxP 均分）
      /* 房间地图：由"首连者"（建房者）一次性决定，之后进房的人一律沿用。
         没有它，地图就只是各客户端自己的本地变量 —— 同一个房间码会变成
         "两拨人在不同地图上打同一局"，模式阶段又是全房广播的，互相串台。 */
      map: 'plaza',
      bombPhase: 'lobby',         // 爆破玩法阶段：lobby / select / lock / play / end
      gameMode: 'bomb',           // 玩法：bomb=下包拆包 / tdm=团竞（比击杀数），管理员开局前选定
      tdm: null,                  // 团竞计分：{ a, b, endsAt }；非 tdm 局为 null
      tdmEnded: false,            // 本局团竞是否已结算（幂等守卫）：一旦为 true 绝不再二次结算
      teamSelEnd: 0, teamLockEnd: 0, bombT: null, seq: 0, teamSeq: 0,
      /* 炸弹权威状态：A/B 两队各持一枚，各自可下包、可拆对方已下的包；任一队炸弹引爆则该队胜 */
      bomb: { A: mkBomb('A'), B: mkBomb('B') },
      bombWinner: null, bombReason: null,   // 本局最终胜负（引爆/拆包/团灭），与单枚包的 winner 区分
      /* 爆破回合制赛况：round=当前回合（1..total），a/b=已赢回合数，over=整场是否已分胜负 */
      bombMatch: { round:1, a:0, b:0, total:BOMB_ROUNDS_TOTAL, need:BOMB_ROUNDS_WIN, over:false, scored:false },
      bombFuseT: null, roundEndT: null,
      /* 手雷（特殊武器）权威状态：刷新/归属/落地全由服务端说了算 */
      nades: [], nadeSeq: 0, nadeT: 30,
      /* 地面枪械（G 丢出 / F 捡起）：皮肤与弹药随枪走，服务端持有实体并广播增删。
         注意与 room.guns 严格区分：room.guns = 允许使用的武器槽白名单（数字），
         room.groundGuns = 地上的枪实体（对象）。两者混用会让枪凭空出现在地图中心。 */
      groundGuns: [], gunSeq: 0,
      /* 手雷遮挡用的碰撞盒表（客户端 maplos 上传，扁平 [minX,minY,minZ,maxX,maxY,maxZ]×n）
         + 这份表对应的地图 id。没收到表时 los 为 null，退化成"不遮挡"的老行为。 */
      los: null, losMap: null,
      /* 开发者管理「召唤人机」的服务端影子实体：key = 召唤者id + ':' + 召唤者本地编号。
         位置/朝向由召唤者端本地模拟后上报，这里只做转发与存活/血量记账，
         这样房里其他人也能看见、也能打（伤害由这里权威结算）。 */
      bots: new Map(),
      /* 房主是否允许本房刷新手雷（建房面板里的独立勾选框，默认开）。
         手雷不是枪械，不占 room.guns —— 它走地上刷新 + F 拾取的特殊武器流程。 */
      nadeOn: true,
      /* 武器进阶（枪械升级 / gun game）的队伍等级：
         0=M416 1=散弹枪 2=手枪 3=狙击枪 4=手雷 5=空手。
         只有 map === 'wpnadv' 时才作数；其它地图永远停在 0，不影响原玩法。
         全队共享：队里任何人击杀，整队进下一把。 */
      gg: { A: 0, B: 0 }
    };
    rooms.set(code, r);
  }
  return r;
}

function sendTo(p, obj) {
  if (p.ws && p.ws.readyState === 1) {
    const s = JSON.stringify(obj);
    try { p.ws.send(s); SERVER_STAT.bwBytes += (s.length + 6); } catch (e) {}
  }
}
/* 服务器出口带宽统计（只算真正发出去的字节，用于大厅状态行显示占用）。
   机器标称 200 Mbps 是峰值（共享，不是独享 200），按峰值算百分比会长期贴着 0，
   真到拥塞时也看不出危险；这里按可持续的一半作为分母。
   新机器实际可用带宽不同，直接用环境变量覆盖，不用改代码：
     BW_CAP_MBPS=120 pm2 restart 3d-game   （或写进 systemd 的 Environment） */
const BW_CAP_MBPS = Math.max(1, Number(process.env.BW_CAP_MBPS) || 100);
/* 仅向本房间内广播；except 不收（通常是发送者自己）。
   观战者也要收到同一份世界状态，否则观战镜头里没有别人在动。 */
function broadcast(room, obj, except) {
  const s = JSON.stringify(obj);
  const send = (p) => {
    if (p === except) return;
    if (p.ws && p.ws.readyState === 1) {
      try { p.ws.send(s); } catch (e) {}
      SERVER_STAT.bwBytes += (s.length + 6);   // +6 ≈ WebSocket 帧头开销
    }
  };
  for (const p of room.players.values()) send(p);
  if (room.specs) for (const p of room.specs.values()) send(p);
}

/* 开局站位：把 12 个槽位洗牌后逐一发下去，天然保证两人不会站在同一点。 */
function dealSlots(room) {
  const bag = [];
  for (let i = 0; i < SPAWN_SLOTS; i++) bag.push(i);
  for (let i = bag.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    const t = bag[i]; bag[i] = bag[j]; bag[j] = t;
  }
  let k = 0;
  for (const p of room.players.values()) {
    p.slot = bag[k++ % SPAWN_SLOTS];
    sendTo(p, { type: 'spawn', i: p.slot });
  }
}
/* 中途进场的人（当前局已在进行）给一个还没被占用的槽位 */
function freeSlot(room) {
  const used = new Set([...room.players.values()].map(p => p.slot));
  for (let i = 0; i < SPAWN_SLOTS; i++) if (!used.has(i)) return i;
  return (Math.random() * SPAWN_SLOTS) | 0;
}

function playerList(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, seat: p.seat || 0, name: p.name, hue: p.hue, x: p.x, y: p.y, z: p.z,
    yaw: p.yaw, pitch: p.pitch, weapon: p.weapon, flags: p.flags,
    skin: p.skin || 'default', gunSkins: cleanGunSkins(p.gunSkins),
    hp: p.hp == null ? 100 : p.hp,
    team: p.team || null,
    offline: p.offline ? 1 : undefined     // 掉线保留中：队友 HUD 标灰
  }));
}
/* 吃鸡「剩余」：房间内还没被淘汰的人数（倒地未死也算活着）。
   由服务端权威广播，客户端只负责显示。 */
function neighborAliveCount(room) {
  if (!room || room.rtype !== 'neighbor') return 0;
  let n = 0;
  for (const p of room.players.values()) if (!p.dead) n++;
  return n;
}
/* 吃鸡自动分队（服务端权威）：开局按人数一次性分好，没有选队环节。
   人数 → 队数：1→1、2→2、3→3、4→2（2+2）、5→5、6→3（2+2+2）、
   ≥7 → ceil(n/4)（20 人 = 5 队 × 4 人）。轮询均分，队内人数差 ≤1。
   2 队时沿用 A/B（兼容既有敌我判定），其余用 T1..Tk。 */
function neighborTeamPlan(n){
  if (n <= 1) return 1;
  if (n === 2) return 2;
  if (n === 3) return 3;
  if (n === 4) return 2;
  if (n === 5) return 5;
  if (n === 6) return 3;
  return Math.ceil(n / 4);
}
function neighborTeamName(idx, k){
  return (k <= 2) ? (idx === 0 ? 'A' : 'B') : ('T' + (idx + 1));
}
function neighborAssignTeams(room){
  if (!room || room.rtype !== 'neighbor') return;
  /* 按进场顺序分，保证同一批人每次开局的分组结果可预期 */
  const list = [...room.players.values()].sort((a, b) => (a.joinSeq | 0) - (b.joinSeq | 0));
  if (!list.length) return;
  const k = Math.max(1, Math.min(list.length, neighborTeamPlan(list.length)));
  list.forEach((pl, i) => {
    const idx = i % k;
    pl.team = neighborTeamName(idx, k);
    pl.teamSeq = room.teamSeq++;
  });
}
function neighborTeamMap(room){
  const map = {};
  if (room && room.rtype === 'neighbor'){
    for (const p of room.players.values()) if (p.team) map[p.id] = p.team;
  }
  return map;
}
function broadcastNeighborAlive(room) {
  if (!room || room.rtype !== 'neighbor') return;
  broadcast(room, { type: 'nbalive', n: neighborAliveCount(room) });
}
/* 进场 welcome 报文：新进房和"掉线重连接管"共用同一份，字段必须完全一致，
   否则两条路径下发的房间状态会慢慢跑偏。 */
function welcomeMsg(room, p) {
  return {
    type: 'welcome', id: p.id, room: room.code, roomType: room.rtype,
    seat: p.seat, uname: p.name,
    players: playerList(room), timeLeft: leftSec(room), running: room.matchRunning,
    slot: p.slot, guns: room.guns, phase: room.bombPhase,
    /* 单房间锁定：满员进来的是观战者。客户端据此不生成战斗单位，
       直接进观战镜头（顶部「人已满，正在观战」）。 */
    spec: p.spec ? 1 : undefined,
    specCount: room.specs ? room.specs.size : 0,
    specMax: room.players.size,
    /* 吃鸡：本局布局种子 + 开局所需人数（客户端据此显示 n/20 匹配中） */
    seed: (room.rtype === 'neighbor') ? room.lootSeed : undefined,
    need: (room.rtype === 'neighbor') ? NEIGHBOR_NEED : undefined,
    alive: (room.rtype === 'neighbor') ? neighborAliveCount(room) : undefined,
    /* 吃鸡：每人的队伍归属（id → 队名）。客户端据此判定队友/友伤与右上角名单 */
    nbteams: (room.rtype === 'neighbor') ? neighborTeamMap(room) : undefined,
    /* 房内召唤过图鉴枪（AK/P2000/格洛克）：中途进房的人先补齐同一套槽位表 */
    catalog: room.catalogOn ? 1 : undefined,
    /* 竞技房：钱包与已购枪械随 welcome 一起下发（权威值）。 */
    money: arenaIsRoom(room) ? Math.max(0, p.money | 0) : undefined,
    owned: arenaIsRoom(room) ? (p.ownedGuns || []).slice() : undefined,
    smokes: arenaIsRoom(room) ? (p.smokes | 0) : undefined,
    flashes: arenaIsRoom(room) ? (p.flashes | 0) : undefined,
    frags: arenaIsRoom(room) ? (p.nades | 0) : undefined,
    molotovs: arenaIsRoom(room) ? (p.molotovs | 0) : undefined,
    /* 手雷开关随 welcome 下发：客户端据此锁定第 5 槽、决定要不要等地上刷新 */
    nade: room.nadeOn !== false,
    /* 房间地图：客户端收到后强制切到这张图，本地选的那张一律作废 */
    map: room.map,
    /* 门开关状态：中途进房的人立刻和房内一致 */
    doorOpen: room.doorOpen ? 1 : 0,
    doors: room.doors || undefined,
    build: BUILD, matchTime: MATCH_TIME,
    host: room.hostId || null,
    lastRank: room.lastRank,
    mode: room.gameMode || 'bomb',
    tdmA: room.tdm ? room.tdm.a : 0,
    tdmB: room.tdm ? room.tdm.b : 0,
    tdmTarget: TDM_TARGET,
    tdmLeft: room.tdm ? Math.max(0, room.tdm.endsAt - Date.now()) : 0,
    /* 武器进阶：当前两队等级（中途进场的人立刻同步到手，不用等下一次升级） */
    ggA: room.gg ? room.gg.A : 0,
    ggB: room.gg ? room.gg.B : 0,
    bomb: bombPayload(room, 'sync'),
    bans: bansList(),
    devLight: room.devLight || null,
    /* 掉线重连：把上一刻的血量/队伍/生死原样接回去，别让本地以为自己满血 */
    hp: p.hp == null ? 100 : p.hp,
    dead: p.dead ? 1 : undefined,
    team: p.team || null
  };
}
/* 进场同步：地上已有的手雷/枪、召唤的机兵、开发者召唤的车。
   新进房和掉线接管都要补这一份，否则会看不见房里已经存在的东西。 */
function sendEntrySync(p) {
  const room = p.room;
  if (!room) return;
  sendTo(p, { type: 'grenadesync', nades: room.nades.filter(n => n.state === 'ground')
    .map(n => ({ id: n.id, x: n.x, z: n.z, gskin: n.gskin || 'default', knd: n.knd || 'frag' })) });
  sendTo(p, { type: 'gunsync', guns: room.groundGuns
    .filter(g => g && isFinite(g.x) && isFinite(g.z))
    .map(g => ({ id: g.id, x: g.x, y: g.y, z: g.z, wid: g.wid, skin: g.skin, mag: g.mag, res: g.res })) });
  if (room.bots.size) {
    const byOwner = new Map();
    for (const rec of room.bots.values()) {
      if (rec.dead) continue;
      if (!byOwner.has(rec.owner)) byOwner.set(rec.owner, []);
      byOwner.get(rec.owner).push({ s: rec.s, name: rec.name, x: rec.x, y: rec.y, z: rec.z, yaw: rec.yaw,
        hp: rec.hp, maxHp: rec.maxHp || rec.hp, boss: rec.boss || 0, scale: rec.scale || 1,
        skin: rec.skin || undefined });
    }
    for (const [owner, list] of byOwner) sendTo(p, { type: 'botspawn', o: owner, b: list });
  }
  if (room.devCars) {
    for (const k of Object.keys(room.devCars)) {
      const car = +k;
      const d = room.devCars[car];
      if (!d) continue;
      sendTo(p, { type: 'carrevive', car, dev: 1, ctype: (d.type != null ? d.type : 0),
                  x: +d.x || 0, y: 0, z: +d.z || 0, yaw: +d.yaw || 0,
                  size: (d.size != null ? d.size : 5),
                  tires: [TIRE_HP_MAX, TIRE_HP_MAX, TIRE_HP_MAX, TIRE_HP_MAX] });
    }
  }
}

/* 新一局开始时，把上一局"掉线保留"的人统一清掉：他们没回来就说明这局不打了。
   （上一局的战绩在 endPhaseMsg / publishRank 时已经落盘。） */
function purgeOffline(room) {
  let purged = false;
  for (const p of [...room.players.values()]) {
    if (!p.offline) continue;
    room.players.delete(p.id);
    releaseCar(room, p.id);
    if (room.settled) room.settled.delete(p.id);
    broadcast(room, { type: 'leave', id: p.id });
    {
      const gone = [];
      for (const rec of room.bots.values()) if (rec.owner === p.id) gone.push(rec.s);
      if (gone.length) {
        for (const s of gone) room.bots.delete(p.id + ':' + s);
        broadcast(room, { type: 'botdespawn', o: p.id, s: gone });
      }
    }
    if (room.hostId === p.id) {
      const nx = room.players.values().next().value;
      room.hostId = nx ? nx.id : null;
    }
    purged = true;
    console.log('[net] 新一局清理掉线保留', p.id, p.name, '房间', room.code);
  }
  if (purged) {
    broadcast(room, { type: 'players', players: playerList(room) });
    broadcastNeighborAlive(room);
    sendRoomInfo(room);
  }
  return purged;
}

/* 掉线要不要原地保留：只要这局已经真正开打（play），不要求人满 ——
   官方配对被开发者手动开局、自建房少人开局，都算正经对局，都得保留。
   不保留的只有：
     · 木板对掏 / 武器进阶 这种快对局（2V2 打完就散，没必要拉人）
     · 训练房 / 娱乐场（没有"一局"的概念）
   淘汰赛/结算阶段（end）也不保留。 */
function isRetainableMatch(room){
  if (!room || room.train) return false;
  if (room.rtype === 'train' || room.rtype === 'arcade') return false;
  if (room.map === 'planks' || room.map === 'wpnadv') return false;
  if (room.bombPhase !== 'play') return false;
  const mode = room.gameMode || 'bomb';
  return mode === 'bomb' || mode === 'tdm';
}
/* 房里还有没有"活人在线"（掉线保留的不算） */
function hasLivePlayer(room){
  for (const q of room.players.values()) if (!q.offline) return true;
  return false;
}
/* 统一回收：清计时器、清观战、删房间。别在几个地方各抄一份。 */
function destroyRoom(room){
  flushSpecsIfRoomEmpty(room);
  room.matchRunning = false;
  clearTimeout(room.settleT); clearTimeout(room.nextT);
  clearTimeout(room.bombT); clearTimeout(room.roundEndT);
  room.bombPhase = 'lobby';
  bombClearFuse(room);
  rooms.delete(room.code);
  console.log('[net] 房间', room.code, '已回收');
}

function startMatch(room) {
  room.rosterLocked = false;        // 新一场开始前解锁：观战者这才会被补进来
  purgeOffline(room);
  room.leftStats = [];
  room.matchRunning = true;
  room.interEndsAt = 0;
  room.matchStartAt = Date.now();
  room.matchSeq = (room.matchSeq || 0) + 1;
  room.matchEndsAt = MATCH_TIME > 0 ? Date.now() + MATCH_TIME * 1000 : 0;
  for (const p of room.players.values()) {
    p.kills = 0; p.headshots = 0; p.shots = 0; p.hits = 0; p.deaths = 0;
    /* 新一场也要复位生死：上一场结束时还躺着的人，服务端 dead 不复位的话
       会带着"无敌"进入下一场，直到第一局爆破开局才被 startBomb 兜回来 */
    if (p.dead){ p.dead = false; p.downHp = 0; p.downed = false; p.hp = 100; p.armor = 50; broadcast(room, { type:'hp', id:p.id, hp:p.hp }); }
  }
  dealSlots(room);
  broadcast(room, { type: 'tick', timeLeft: MATCH_TIME, running: true, build: BUILD, matchTime: MATCH_TIME });
}

/* 命中率必须由客户端上报（服务端看不到开火次数），击杀/爆头则由服务端
   自己按 kill 报文累加 —— 这样即使某个客户端掉线，榜单也不会整列丢失。 */
const accRate  = p => (p.shots > 0 ? p.hits / p.shots : 0);
const headRate = p => (p.kills > 0 ? p.headshots / p.kills : 0);
function rankEntry(p, title, value) {
  return {
    name: p.name, hue: p.hue, title, value,
    kills: p.kills | 0,
    headPct: Math.round(headRate(p) * 100),
    accPct: Math.round(accRate(p) * 100)
  };
}
/**
 * 三个名次依次分配：击杀最多 → 爆头率最高 → 命中率最高。
 * 每个名额只认领第一个"还没被别人占过"的玩家，所以同一人不可能同时
 * 占据两个名次 —— 他占掉第一之后，第二名会自动顺延给下一位。
 */
function computeRank(room) {
  const rows = [...room.players.values()].filter(p => room.rankPool && room.rankPool.has(p.id));
  if (!rows.length) return [];
  const byKills = rows.slice().sort((a, b) => b.kills - a.kills);
  const byHead  = rows.slice().sort((a, b) => headRate(b) - headRate(a) || b.kills - a.kills);
  const byAcc   = rows.slice().sort((a, b) => accRate(b)  - accRate(a)  || b.kills - a.kills);
  const taken = new Set();
  const take = arr => arr.find(p => !taken.has(p.id));
  const out = [];
  let p;
  if ((p = take(byKills))) { taken.add(p.id); out.push(rankEntry(p, '击杀数最多',  (p.kills | 0) + ' 击杀')); }
  if ((p = take(byHead)))  { taken.add(p.id); out.push(rankEntry(p, '爆头率最高',  Math.round(headRate(p) * 100) + '%')); }
  if ((p = take(byAcc)))   { taken.add(p.id); out.push(rankEntry(p, '命中率最高',  Math.round(accRate(p) * 100) + '%')); }
  return out;
}
function publishRank(room) {
  room.settleT = null;
  room.lastRank = computeRank(room);
  recordMatch(room);          // 本局战绩落盘（后台「战绩」页签读它）
  console.log('[rank] 房间', room.code, '上一局前三名', JSON.stringify(room.lastRank));
  broadcast(room, { type: 'rank', list: room.lastRank });
}
function endMatch(room) {
  room.matchRunning = false;
  room.rankPool = new Set(room.players.keys());   // 锁定本局参赛者，之后进来的人不参与本榜
  room.lastRank = null;
  // interMs 告诉客户端还要多久开新一局（收榜 1.5s + 展示 10s），
  // 由它来画倒计时，避免两端各写一个数字对不上
  broadcast(room, { type: 'ended', interMs: RANK_SETTLE_MS + RANK_SHOW_MS });
  clearTimeout(room.settleT);
  clearTimeout(room.nextT);
  // 先等各端把最终开火/命中数报上来，评选并广播前三名
  room.settleT = setTimeout(() => {
    publishRank(room);
    // 榜单展示 10 秒后自动开启新一局（各端收到 running:true 自动接上）
    room.interEndsAt = Date.now() + RANK_SHOW_MS * 1000;
    room.nextT = setTimeout(() => { if (room.players.size > 0 && !room.matchRunning) startMatch(room); }, RANK_SHOW_MS);
  }, RANK_SETTLE_MS);
}
function leftSec(room) { return Math.max(0, Math.ceil((room.matchEndsAt - Date.now()) / 1000)); }

// ---------- 爆破玩法：队伍与开局状态（A=下包 / B=拆包）----------
/* 每队上限不再写死：按房间规模均分，见 teamMaxOf()（普通房 10 人 → 5v5，
   自建房最多 50 人 → 25v25）。 */
const MATCH_NEED = 10;         // 普通模式（团队竞技/爆破）凑齐这么多人，服务端自动开选队
const SELECT_MS = 10000;       // 选队时间（快节奏：10 秒，选不完自动编入人少的一队）
const LOCK_MS = 3000;          // 定格后查看时间
/* 竞技房（rtype='arena'）的定格 = 准备阶段买枪时间：**10 秒**定身 + 可购买。
   10 秒一过立刻开打，开打后还有 5 秒无敌但**人是自由的**（能跑能打，只是不掉血）。
   普通爆破仍然是 3 秒，一行不受影响。 */
const ARENA_LOCK_MS = 10000;
/* 中场（第 6 局）攻防互换：定格阶段先留 5 秒做"换边展示"，再接 10 秒买枪，
   所以互换回合的定格总时长 = ARENA_LOCK_MS + ARENA_SWAP_INTRO_MS。 */
const ARENA_SWAP_INTRO_MS = 5000;
/* 攻防互换发生在第几局（与竞技房 arenaAttackTeam：round<=5 为 A 攻 对齐） */
const ARENA_SWAP_ROUND = 6;
/* 竞技房开局的选队阶段（只有整场第一局有）：10 秒，全部选完立刻进准备阶段 */
const ARENA_SELECT_MS = 10000;
/* ===== 竞技回合规则（2026-11-14 定稿）====================================
   准备阶段 10 秒（不能移动/开枪，可蹲/丢枪/捡枪），这 10 秒就是购买窗口。
   开打后前 5 秒全员无敌（防对面狙）但可以自由移动，**不再能买**（窗口在开打那一刻关掉）。
   回合 2 分钟：没下包超时 = 防守方（无弹方）胜；
   下包后顶部倒计时换成 40 秒引爆倒计时（服务端权威 fuseAt）。
   攻方（持弹方）：第 1~5 局 A 队、第 6 局（中场）起换 B 队；防守方不能捡弹。
   先赢 10 回合整场结束（最多 19 回合）。 */
const ARENA_PROTECT_MS = 5000;
const ARENA_ROUND_SEC  = 120;
const ARENA_WIN_ROUNDS = 10;
const ARENA_TOTAL_ROUNDS = ARENA_WIN_ROUNDS * 2 - 1;
const ARENA_BUY_R = 14;              // 出生点购买区半径（米）
/* 出生点坐标必须与客户端 TEAM_SPAWNS 一致（购买区域判定的服务端权威基准） */
const ARENA_SPAWNS = {
  plaza : { A:{x:-57, z:-9}, B:{x: 57, z:-9} },
  square: { A:{x:-23, z:-8}, B:{x: 25, z:-26} }
};
/* 服务端侧的弹匣表：死亡掉枪 / 买枪顶枪丢地上时按满弹匣+整夹备弹交付。
   5=P2000、6=格洛克18型：两把都是 13 发弹匣 + 3 个备用弹匣（共 39 发），
   枪里那一夹不算"备弹"（与前端 ARENA_MAG_RULE.pistol=3 对齐）。 */
const ARENA_GUN_AMMO = { 0:[30,90], 1:[7,21], 2:[7,28], 3:[5,10], 5:[13,39], 6:[13,39], 7:[30,90] };
const ARENA_PISTOL   = { A:5, B:6 };      // A 队出生 P2000 / B 队出生格洛克18型（都不是沙鹰）
function arenaAttackTeam(room){
  const bm = room.bombMatch;
  return (!bm || bm.round <= 5) ? 'A' : 'B';        // 中场（第 6 局）换边
}
/* 购买窗口：**每回合独立**的 10 秒（= 准备阶段本身，开打即关）。
   唯一基准是 room.arenaBuyUntil —— 回合一开始就重算一次，绝不按整场计时：
   第 2 局起同样从回合起点重新给满 10 秒。 */
function arenaBuyUntilOf(room){
  if (!room || !arenaIsRoom(room)) return 0;
  /* ⚠ 这里绝不能写 `| 0`：arenaBuyUntil 是毫秒时间戳（约 1.79e12），
     32 位按位运算会把它截成负数，于是"窗口永远已过、谁都不能买"。
     以前正是这个 `| 0` 让每回合的购买期彻底失效。 */
  const v = Number(room.arenaBuyUntil);
  return isFinite(v) ? v : 0;
}
function arenaBuyWindowOpen(room){
  const until = arenaBuyUntilOf(room);
  return !!until && Date.now() < until;
}
/* 回合开始（定格起点）调用：把这一回合的购买截止时间钉死 */
function arenaSetBuyWindow(room){
  if (!arenaIsRoom(room)) return;
  /* 准备阶段 = 定格总时长：互换回合是 15 秒（前 5 秒换边展示、后 10 秒买枪），
     其它回合是 10 秒。买枪窗口从回合起点重新钉满，开打即关。 */
  room.arenaBuyUntil = Date.now() + lockMsOf(room);
}
function arenaInBuyZone(room, p){
  const sp = (ARENA_SPAWNS[room.map] || {})[p.team];
  if (!sp) return false;
  return Math.hypot((p.x || 0) - sp.x, (p.z || 0) - sp.z) <= ARENA_BUY_R;
}
/* 回合开始给没枪的人补发出生手枪：A 队 P2000 / B 队格洛克18型。
   死亡掉枪会把枪从 ownedGuns 移除，所以只有死过且没枪的人才拿得到补发。 */
function arenaIssuePistols(room){
  for (const pl of room.players.values()){
    if (!pl.team) continue;
    if (Array.isArray(pl.ownedGuns) &&
        (pl.ownedGuns.indexOf(5) >= 0 || pl.ownedGuns.indexOf(6) >= 0)) continue;   // 已有手枪
    const want = ARENA_PISTOL[pl.team] || 5;
    if (!Array.isArray(pl.ownedGuns)) pl.ownedGuns = [];
    pl.ownedGuns.push(want);
    pl.ownedGuns.sort((a, b) => a - b);
    arenaShopSend(pl, { issued:[want] });
  }
}
function lockMsOf(room){
  if (room && room.rtype === 'arena'){
    const bm = room.bombMatch;
    if (bm && bm.round === ARENA_SWAP_ROUND) return ARENA_LOCK_MS + ARENA_SWAP_INTRO_MS;  // 中场换边：先 5 秒换边展示，再 10 秒买枪
    return ARENA_LOCK_MS;
  }
  return LOCK_MS;
}

/* ---- 竞技模式经济（服务端权威）------------------------------------------
   金币与已购枪械只存在服务端的 room.players 上：客户端发 'buy' 请求，
   服务端校验余额与是否已拥有后扣钱、记账，再回一包 'shop' 下发权威快照。
   客户端那侧只是一个显示镜像，改客户端改不出钱，也改不出枪。 */
const ARENA_MONEY = { start: 1000, kill: 300, win: 3000, lose: 2000 };
/* 竞技金币奖励总开关（开发者面板 → 竞技金币）：关掉后击杀/胜负奖励一律停发，
   手动设置金币（devcoin set）不受影响 —— "能不能获得"和"手动发多少"是两件事。 */
let ARENA_EARN = true;
/* 槽位价格：索引与客户端 WEAPONS 顺序一致
   0=M416  1=SPAS  2=沙漠之鹰  3=AWR  4=手雷(走字符串 wid，见下)  5=P2000  6=格洛克18  7=AK-47
   手雷 / 投掷物一律走字符串 wid（frag / flash / smoke / molotov），不走槽位号；
   以后客户端加枪时这里同步加一行即可。 */
const ARENA_PRICE = { 0:2000, 1:2000, 2:1000, 3:5000, 5:500, 6:500, 7:3000,
                      frag:200, smoke:300, flash:300, molotov:400,
                      helmet:400, armor:600 };
/* 投掷物随身上限（与客户端 ARENA_NADE_CAP 保持一致）：
   手雷 1、烟雾 1、燃烧瓶 1、闪光 2 —— 只有闪光弹能带两颗。 */
const ARENA_FRAG_MAX    = 1;
const ARENA_SMOKE_MAX   = 1;
const ARENA_FLASH_MAX   = 2;
const ARENA_MOLOTOV_MAX = 1;
const ARENA_NADE_KINDS  = ['frag', 'smoke', 'flash', 'molotov'];
function arenaNadeCapOf(k){
  if (k === 'flash')   return ARENA_FLASH_MAX;
  if (k === 'smoke')   return ARENA_SMOKE_MAX;
  if (k === 'molotov') return ARENA_MOLOTOV_MAX;
  return ARENA_FRAG_MAX;
}
function arenaNadeCountOf(p, k){
  if (k === 'smoke')   return p.smokes | 0;
  if (k === 'flash')   return p.flashes | 0;
  if (k === 'molotov') return p.molotovs | 0;
  return p.nades | 0;
}
function arenaNadeSetOf(p, k, n){
  const v = Math.max(0, n | 0);
  if (k === 'smoke')        p.smokes = v;
  else if (k === 'flash')   p.flashes = v;
  else if (k === 'molotov') p.molotovs = v;
  else                      p.nades = v;
}
/* 投掷消耗（出手 / 捂炸 / 传递共用一个口）：按雷种扣一颗，并把权威数量推回给本人。
   竞技房用 nadekindcount（四种雷各算各的），普通房仍用老的 grenadecount（只有手雷）。 */
function spendThrowable(p, knd){
  const k = (knd === 'smoke' || knd === 'flash' || knd === 'molotov') ? knd : 'frag';
  const cur = arenaNadeCountOf(p, k);
  if (cur <= 0) return;
  arenaNadeSetOf(p, k, cur - 1);
  if (arenaIsRoom(p.room)) sendTo(p, { type:'nadekindcount', knd:k, count:cur - 1 });
  else                     sendTo(p, { type:'grenadecount', count: p.nades | 0 });
}
/* 槽位分类：主武器 / 副武器。规则是「每类只能带一把」——
   买同一类里的另一把会把手上的那把顶掉（不退款，和 CS 一样）。 */
const ARENA_CAT = { 0:'primary', 1:'primary', 2:'secondary', 3:'primary',
                    5:'secondary', 6:'secondary', 7:'primary' };
/* 刀：默认装备、白送、不进商店。槽位号必须与客户端注入顺序一致（图鉴 3 把之后）。
   客户端会把它写进 owned，服务端直接发给新进房的人。 */
const ARENA_KNIFE_SLOT = 8;
function arenaIsRoom(room){ return !!room && room.rtype === 'arena'; }
/* 把某人的权威钱包 + 已购枪械推给他自己（不带广播，别人看不到你的钱） */
function arenaShopSend(p, extra){
  if (!p || !p.ws || p.ws.readyState !== 1) return;
  const msg = { type:'shop', money: Math.max(0, p.money | 0),
                owned: Array.isArray(p.ownedGuns) ? p.ownedGuns.slice() : [],
                frags: p.nades | 0,
                smokes: p.smokes | 0,
                flashes: p.flashes | 0,
                molotovs: p.molotovs | 0,
                helmet: p.helmet ? 1 : 0,
                armor: p.armor | 0, armorMax: p.armorMax | 0 };
  if (extra) Object.assign(msg, extra);
  try { p.ws.send(JSON.stringify(msg)); } catch(_e){}
}
/* 单人加钱（击杀奖励）。加完立刻回一包 shop，客户端无需自己算钱。
   ARENA_EARN 关闭时直接跳过：奖励不发放，也不回 shop（余额没变）。 */
function arenaAddMoney(p, n){
  if (!p) return;
  if (!ARENA_EARN) return;
  p.money = Math.max(0, (p.money | 0) + (n | 0));
  arenaShopSend(p);
}
/* 新的一场（或刚进房）给初始钱包与空枪栏 */
function arenaResetLoadout(p){
  p.money = ARENA_MONEY.start;
  /* 刀白送：开局就装备，不进商店也不扣钱（主/副武器才需要买） */
  p.ownedGuns = [ARENA_KNIFE_SLOT];
  p.smokes = 0;            // 投掷物不带到下一场（新一场重新买）
  p.flashes = 0;
  p.molotovs = 0;
  p.nades = 0;
  /* 护甲 / 头盔：默认一样都没有，必须花钱买 */
  p.helmet = false; p.armorMax = 0; p.armor = 0; p.diedLastRound = false;
}
/* ===== 护甲 / 头盔（仅竞技）==============================================
   默认 = 什么都没有。商店：头盔 400、护甲 600。
   规则（用户定死）：
     · 上一回合死了 → 这一回合头盔和护甲都不带（想有就重新买）；
     · 上一回合活着 → 护甲每回合恢复成"买过的原样"，头盔保留；
     · 护甲不能丢、不会掉在地上，死亡只是"下回合不给"。
   ★ 护甲没有耐久：armor 只有 0 / 100 两个值，100 = "有甲"（受力固定减半），
   不会被打光、不掉、不丢，也不在 HUD 上显示耐久条。
   armorMax = 买过的上限（0 或 100），只用来判断商店里"已装备"。 */
const ARENA_ARMOR_MAX = 100;
function arenaRoundStartArmor(pl){
  if (pl.diedLastRound){
    pl.helmet = false; pl.armorMax = 0; pl.armor = 0;
  } else {
    pl.armor = Math.max(0, pl.armorMax | 0);
  }
  pl.diedLastRound = false;
}
function arenaMarkDeath(room, v){
  if (!v || !arenaIsRoom(room)) return;
  v.diedLastRound = true;
  /* 死亡掉落投掷物（用户要求）：手雷 / 闪光 / 烟雾 / 燃烧瓶全掉在尸体周围，
     别人能捡。这是竞技房唯一的投掷物掉落入口 —— 所有死亡点都经过这里。 */
  try { arenaDropThrowables(room, v); } catch(_e){}
}
/* 团竞玩法参数：先到 TDM_TARGET 杀的时间到时击杀多者胜；平局按平局结算 */
const TDM_TARGET = 30;
const TDM_TIME_SEC = 900;      // 团竞一局时长（秒）：15 分钟，先到 TDM_TARGET 杀可直接终局
/* 重生保护：死亡复活后 3 秒无敌（全模式），期间金光护体，子弹/手雷/拳头都不结算 */
const SPAWN_SHIELD_MS = 3000;
/* 掉线保留的人也必须照常"重生"：他不像在线玩家那样能自己点复活，
   死在原地就永远躺着 —— 等于被杀一次就废掉一个对手/队友，还白赚一条命。
   这里由服务端按固定间隔把他原地复活（团竞 3 秒，其它模式稍慢一点）。 */
const OFFLINE_RESPAWN_TDM_MS = 3000;
const OFFLINE_RESPAWN_MS = 5000;
/* 爆破回合制：一场比赛最多 BOMB_ROUNDS_TOTAL 回合，先赢 BOMB_ROUNDS_WIN 回合者获胜（五局三胜）。
   回合之间不重新选队，只做短暂备战（复活+回出生点）；整场打完才回到选队界面开新一场。 */
const BOMB_ROUNDS_TOTAL = 5;
const BOMB_ROUNDS_WIN   = 3;
/* 统一的阶段广播：玩法名跟着每一条走，客户端任何时刻收到广播都知道当前玩法 */
function bombPhaseMsg(room, phase, extra){
  const m = Object.assign({ type:'bombphase', phase, mode: room.gameMode || 'bomb' }, extra || {});
  /* 回合赛况跟着每一条阶段广播走：客户端任何时刻都能知道"第几回合、比分多少"，
     不用额外再开一种报文，也不会因为漏收某条而长期停在旧比分上。 */
  const bm = room.bombMatch;
  if (bm && m.round == null){
    m.round = bm.round; m.roundTotal = bm.total;
    m.scoreA = bm.a; m.scoreB = bm.b; m.needWins = bm.need; m.matchOver = !!bm.over;
  }
  /* 竞技房每条阶段广播都带"这一回合还剩多少毫秒能买"：
     客户端只认这个数（本地换算成绝对截止时刻），不再自己按阶段猜窗口，
     任何一条报文漏收，下一条也能把截止时间纠回来。 */
  if (arenaIsRoom(room)) m.buyLeft = Math.max(0, arenaBuyUntilOf(room) - Date.now());
  /* 竞技房：把本回合攻方（持弹方）随阶段广播一起下发 —— 客户端要在"中场换边"
     的 5 秒换边展示里就告诉玩家"你是攻方还是守方"，不能等开打才发（那时展示早收了）。 */
  if (arenaIsRoom(room) && bm){
    m.attackTeam = arenaAttackTeam(room);
    if (bm.round === ARENA_SWAP_ROUND){
      m.swap = true;                                  // 中场换边回合
      m.swapLeft = ARENA_SWAP_INTRO_MS;               // 换边展示时长（毫秒）
    }
  }
  return m;
}
function teamCounts(room){
  let a = 0, b = 0;
  for (const pl of room.players.values()){ if (pl.team === 'A') a++; else if (pl.team === 'B') b++; }
  return { a, b };
}
/* 房间人数/门槛：客户端顶部「匹配中 n/10」「等待开始 n/max」和房主开局按钮都读它。
   普通房间 need=max=房间自身容量（默认 MATCH_NEED=10，木板对掏由客户端指定 2/4）；
   自建房 need=minP、max=maxP。 */
function roomInfoMsg(room){
  const custom = room.rtype === 'custom';
  const cap = room.maxP || MATCH_NEED;
  return { type:'roominfo', count: room.players.size,
    /* ready = 已回到匹配的人数（剔除还停在结算界面的）。客户端顶部那根管子
       显示的就是它，否则"1 人在结算界面 + 1 人在等待"会显示成 2/2 却开不了局。 */
    ready: readyCount(room),
    min: custom ? room.minP : cap,
    max: cap,
    need: custom ? room.minP : cap,
    host: room.hostId || null, rtype: room.rtype || 'normal',
    /* 训练房邀请开关：房主中途换人时，新队长要能看到当前是开还是关 */
    open: room.open !== false,
    /* 吃鸡剩余人数：随房间信息一起下发，进人/掉线/淘汰都能刷新 */
    alive: (room.rtype === 'neighbor') ? neighborAliveCount(room) : undefined,
    mode: room.gameMode || 'bomb', phase: room.bombPhase };
}
function sendRoomInfo(room){ broadcast(room, roomInfoMsg(room)); }

/* ---------- 普通模式房间分配（玩法 × 地图，各自成池） ----------
   普通模式没有房间码概念：玩家只表达"我要玩 团竞/爆破 + 哪张图"。
   服务端按 (gameMode, map) 独立成池，找第一个还有空位的房间，没有就新建一间。

   · 地图隔离：广场的房间和码头的房间是两批。以前两个玩法各只有一个固定房号，
     地图又由"首连者"定死，于是第 2 个选广场的人会被强行拉进码头的房间——
     现在先按 (玩法, 地图) 选池，选广场的人永远不会被塞进码头。
   · 超员顺位：池里第一个房间满了就去下一个房间（第 2、3…间），
     不再回一句"房间已满，最多 10 人"把人踢回大厅。
   · prefer：重连/再来一局时客户端会带上服务端分配过的房号，
     只要那间房还在、玩法地图对得上、还有位置，就回到同一间——
     否则结算后重连会被打散到别的房间，队友全换人。 */
const NORMAL_ROOM_CAP = MATCH_NEED;     // 普通房默认上限（客户端的 need 未指定时用它）
/* 联机训练房（roomType='train'）容量：纯好友小局，默认 8 人足够。 */
const TRAIN_MAX = 8;
/* 官方娱乐场：固定房间码 + 不限人数。
   任何人点「娱乐场」都进同一间房，不走创建/邀请码，也不需要房主。
   房间码用 14 位字母，和纯数字训练房码、6 位普通房号天然隔离。 */
const ARCADE_ROOM_CODE = 'ARCADEOFFICIAL';
const ARCADE_MAX = 9999;
/* 每队人数上限：按房间规模均分（向上取整）。
   普通房默认 10 人 → 5v5；木板对掏 2 人/4 人 → 1v1 / 2v2；自建房 50 人 → 25v25。
   以前固定写 5，房主把房间开到 50 人时，选队阶段只坐得下 10 个人，
   自动补队也会在第 10 个人之后直接放弃，剩下的人没有队伍。 */
function teamMaxOf(room){
  const cap = (room && (room.maxP || (room.rtype === 'custom' ? MATCH_NEED : NORMAL_ROOM_CAP))) || NORMAL_ROOM_CAP;
  return Math.max(1, Math.ceil(cap / 2));
}
function normalRoomCode(mode, map, n, need){
  const p = (mode === 'tdm' ? 'TDM' : 'BOMB');
  /* 地图段必须唯一：plaza=PL、square=SQ、planks=PLK<人数>（1V1/2V2 各自一间池） */
  const t = (map === 'square') ? 'SQ'
          : (map === 'planks') ? ('PLK' + (need || MATCH_NEED))
          : (map === 'wpnadv') ? ('WPN' + (need || MATCH_NEED))
          : 'PL';
  return p + t + n;
}
/* need：本池的房间容量（普通模式默认 10，木板对掏 2 或 4）。
   同一张图不同人数是**两个独立池**（PLK2 / PLK4），否则 1V1 的人会被塞进 2V2 的房。 */
function allocNormalRoom(mode, map, prefer, need){
  const cap = (Number.isInteger(need) && need >= 2 && need <= 50) ? need : NORMAL_ROOM_CAP;
  /* 上一场刚打完、还没走完"回大厅"清场的房间不再收人：
     它此刻是 end 阶段，新进来的人会卡在一个永远不会开局的房间里。 */
  const usable = r => r && !r.returning && r.bombPhase !== 'end';
  /* 单房间锁定：这一池只留一间房 —— 满员也照样把人交给它，
     由进房逻辑把超出的人转成观战，绝不再开第 2/3 间。 */
  const lock = lockOnAlloc(mode, map);
  /* 名单已锁（对局开打中）：这一间不能再收新玩家。
     普通匹配直接跳过 → 新人另开一间；单房锁定模式照旧交给它 → 进观战。 */
  const closed = r => r.rosterLocked && !lock;
  const samePool = (r) => {
    if (!r) return false;
    if (r.rtype === 'custom' || r.rtype === 'train' || r.rtype === 'arcade' || r.rtype === 'arena') return false;
    if ((r.gameMode || 'bomb') !== mode) return false;
    if ((r.map || 'plaza') !== map) return false;
    return (r.maxP || NORMAL_ROOM_CAP) === cap;   // 人数档不同 = 不同池
  };
  if (prefer){
    const r = rooms.get(normalizeCode(prefer));
    if (usable(r) && !closed(r) && samePool(r) && (lock || r.players.size < cap)) return { room: r, fresh: false };
  }
  for (const r of rooms.values()){
    if (!samePool(r)) continue;
    if (!usable(r) || closed(r)) continue;
    if (lock || r.players.size < cap) return { room: r, fresh: false };
  }
  /* 池里全满（或这玩法+地图+人数档还没有房间）：往后开一间新房，绝不把人堵在门外 */
  let n = 1, code;
  do { code = normalRoomCode(mode, map, n++, cap); } while (rooms.has(code));
  const room = getRoom(code);
  room.rtype    = 'normal';
  room.gameMode = (map === 'planks' || map === 'wpnadv') ? 'tdm' : mode;   // 木板对掏 / 武器进阶强制团竞
  room.map      = map;
  room.minP = room.maxP = cap;
  room.guns  = ALL_GUN_SLOTS.slice();  // 普通模式固定全枪，没有枪械自定义入口
  room.nadeOn = true;
  console.log('[match] 新建普通房间', code, 'mode=' + mode, 'map=' + map, 'need=' + cap);
  return { room, fresh: true };
}

/* ---------- 竞技模式房间（rtype='arena'）：独立爆破池 ----------
   玩法与普通爆破**完全一样**（回合制 / A 队下包 B 队拆包 / 同一套胜负与计时），
   唯一的区别是**匹配池隔离**：普通池跳过 arena，arena 池也只找 arena 房间，
   两边的人永远不会被塞进同一间房。房号前缀 ABOMB/ATDM，普通模式那套
   BOMBPL1/TDMPL1 完全不受影响。 */
function arenaRoomCode(mode, map, n){
  const p = (mode === 'tdm') ? 'ATDM' : 'ABOMB';
  const t = (map === 'square') ? 'SQ' : 'PL';
  return p + t + n;
}
function allocArenaRoom(mode, map, prefer, need){
  const cap = (Number.isInteger(need) && need >= 2 && need <= 50) ? need : NORMAL_ROOM_CAP;
  const usable = r => r && !r.returning && r.bombPhase !== 'end';
  const lock = lockOnAlloc('arena', map);
  const closed = r => r.rosterLocked && !lock;
  const samePool = (r) => {
    if (!r || r.rtype !== 'arena') return false;
    if ((r.gameMode || 'bomb') !== mode) return false;
    if ((r.map || 'plaza') !== map) return false;
    return (r.maxP || NORMAL_ROOM_CAP) === cap;
  };
  if (prefer){
    const r = rooms.get(normalizeCode(prefer));
    if (usable(r) && !closed(r) && samePool(r) && (lock || r.players.size < cap)) return { room: r, fresh: false };
  }
  for (const r of rooms.values()){
    if (!samePool(r)) continue;
    if (!usable(r) || closed(r)) continue;
    if (lock || r.players.size < cap) return { room: r, fresh: false };
  }
  let n = 1, code;
  do { code = arenaRoomCode(mode, map, n++); } while (rooms.has(code));
  const room = getRoom(code);
  room.rtype    = 'arena';
  room.gameMode = (map === 'planks' || map === 'wpnadv') ? 'tdm' : mode;
  room.map      = map;
  room.minP = room.maxP = cap;
  room.guns     = ALL_GUN_SLOTS.slice();
  room.nadeOn   = true;
  console.log('[match] 新建竞技房间', code, 'mode=' + mode, 'map=' + map, 'need=' + cap);
  return { room, fresh: true };
}

/* 「已回到匹配」的人数：还停在结算界面（没点再来一局）的人不算。
   没有这个区分，一个人点「再来一局」就会把其他人一起拖进新一局。 */
function readyCount(room){
  if (!room) return 0;
  const s = room.settled;
  if (!s || !s.size) return room.players.size;
  let n = 0;
  /* 掉线保留的人点不了「再来一局」：算他已就绪，否则一个人掉线就能把全房卡在结算界面 */
  for (const p of room.players.values()) if (p.offline || !s.has(p.id)) n++;
  return n;
}
/* 普通房间（团队竞技/爆破）凑齐房间容量自动开局，不再需要任何人手动按开局键。
   只在大厅状态下触发一次，已经选队/开局/结算的房间不会被打断。
   容量读房间自己的 maxP：普通房 10 人、木板对掏 2 人（1V1）/4 人（2V2）。 */
/* ---------- 吃鸡（rtype='neighbor'）：独立池，满 20 人才开局 ---------- */
const NEIGHBOR_NEED = 20;
function neighborRoomCode(n){ return 'BR' + n; }
function allocNeighborRoom(prefer){
  /* 已锁名单 / 正在打的房间绝不能再放进新玩家：
     否则匹配分配觉得"还有空位"，进房那一步又因 rosterLocked 拒绝，
     客户端收到 roomfull —— 表现就是"点吃鸡弹一下房间已满，然后状态全乱"。 */
  const usable = r => r && !r.returning && r.bombPhase !== 'end' && !r.rosterLocked;
  const samePool = r => !!(r && r.rtype === 'neighbor' && (r.maxP || NEIGHBOR_NEED) === NEIGHBOR_NEED);
  if (prefer){
    const r = rooms.get(normalizeCode(prefer));
    if (usable(r) && samePool(r) && r.players.size < NEIGHBOR_NEED) return { room: r, fresh: false };
  }
  for (const r of rooms.values()){
    if (!samePool(r) || !usable(r)) continue;
    if (r.players.size < NEIGHBOR_NEED) return { room: r, fresh: false };
  }
  let n = 1, code;
  do { code = neighborRoomCode(n++); } while (rooms.has(code));
  const room = getRoom(code);
  room.rtype    = 'neighbor';
  room.gameMode = 'tdm';
  room.map      = 'neighbor';
  room.minP = room.maxP = NEIGHBOR_NEED;
  room.guns  = ALL_GUN_SLOTS.slice();
  room.nadeOn = true;
  /* 一局一颗随机种子：枪 / 雷 / 车的位置由它决定，欢迎报文下发给全房，
     各端据此生成同一套布局（是谁先连进来都不影响结果）。 */
  room.lootSeed = (Math.random() * 1e9) | 0;
  console.log('[match] 新建吃鸡房间', code, '满', NEIGHBOR_NEED, '人开局 seed=' + room.lootSeed);
  return { room, fresh: true };
}

function maybeAutoStart(room){
  if (room.bombPhase !== 'lobby') return;
  const custom = (room.rtype === 'custom');
  /* 自建房：人满（达到房主设定的最多人数）也直接开，不再等房主——
     房主挂机时到齐的人不会永远卡在等待界面。房主仍可在达到最低人数时手动提前开。 */
  const need = room.maxP || MATCH_NEED;
  if (room.players.size < need) return;
  /* 还有人停在结算界面：不自动开局。结算广播一发，全场都算"未回匹配"，
     必须各自点过「再来一局」才算回来 —— 否则先点的人会替所有人按下重开。 */
  if (readyCount(room) < room.players.size) return;
  console.log('[match] 房间', room.code, (custom ? '自建房满员' : '已满'), need, '人，自动开局 mode=' + (room.gameMode || 'bomb'));
  startBomb(room, room.gameMode || 'bomb');
}

/* ===== 单房间锁定：观战者 =================================================
   · 满员后进来的人挂进 room.specs，不占队伍 / 槽位 / 人数，不参与任何判定；
   · 玩家离开（刷新、退出、掉线）产生空位时，随机挑一名观战者转正。
   转正走和"中途进场"完全同一条路：补进人少的一队、给空槽位、全场同步。
   客户端收到 seat 报文后退出观战镜头、按队伍出生点重生。 */
/* 新一场开始前，把观战者按空位补进对局（只在整场之间补，不在回合之间补）。
   满了就一个都不补，直接开打。 */
function fillSpecs(room){
  if (!room || !room.specs || !room.specs.size) return;
  const cap = (room.rtype === 'custom') ? room.maxP : (room.maxP || NORMAL_ROOM_CAP);
  let guard = 0;
  while (room.specs.size && room.players.size < cap && guard++ < 64){
    if (!promoteSpec(room)) break;
  }
}
function promoteSpec(room){
  if (!room || !room.specs || !room.specs.size) return false;
  /* 名单锁着 = 这一整场还在进行：回合之间也不许补人，观战者等整场结束。
     （fillSpecs 在下一场开局前会先解锁，再调用本函数补位。） */
  if (room.rosterLocked) return false;
  /* 结算/回大厅过程中不补位：那会儿空位本来就会随 resetRoomState 一起重排，
     这时候塞人进去会撞上"回大厅清场"的广播。 */
  if (room.returning || room.bombPhase === 'end') return false;
  const cap = (room.rtype === 'custom') ? room.maxP : (room.maxP || NORMAL_ROOM_CAP);
  if (room.players.size >= cap) return false;
  const arr = [...room.specs.values()];
  const p = arr[(Math.random() * arr.length) | 0];
  if (!p) return false;
  room.specs.delete(p.id);
  p.spec = false;
  p.hp = 100; p.downHp = 0; p.downed = false; p.dead = false; p.team = null;
  const autoTeamJoin = (room.map === 'planks' || room.map === 'wpnadv')
                    || ((room.gameMode || 'bomb') === 'bomb')
                    || (room.rtype === 'train' || room.rtype === 'arcade');
  /* 补位不受阶段限制：大厅里补进来也要有队伍，否则客户端没队可站、
     出生点算不出来，人会被丢在默认位置。观战者本来就只在锁定房里出现。 */
  if (autoTeamJoin && !p.team){
    const c0 = teamCounts(room);
    p.team = c0.a <= c0.b ? 'A' : 'B';
    p.teamSeq = room.teamSeq++;
  }
  room.players.set(p.id, p);
  p.slot = freeSlot(room);
  if (arenaIsRoom(room) && (typeof p.money !== 'number' || !Array.isArray(p.ownedGuns))) arenaResetLoadout(p);
  /* 转正报文：队伍 / 槽位 / 阶段都按服务端权威值下发，客户端据此摆人 */
  sendTo(p, { type:'seat', id: p.id, team: p.team || null, slot: p.slot, hp: 100,
              phase: room.bombPhase, map: room.map, mode: room.gameMode || 'bomb',
              specLeft: room.specs.size });
  /* 其他人：先补一份玩家列表（新转正的人立刻出现在场上） */
  broadcast(room, { type:'players', players: playerList(room) }, p);
  broadcast(room, { type:'playerjoin', id: p.id, name: p.name }, p);
  sendTeams(room);
  sendRoomInfo(room);
  console.log('[lock] 观战者补位：' + p.name + ' → 房间 ' + room.code
    + ' 队伍 ' + (p.team || '-') + ' 观战剩余 ' + room.specs.size);
  return true;
}
/* 房间里的参赛者全走光、只剩观战者：把观战者送回大厅再回收房间，
   否则他们会对着一间没有人的空房一直看空气。 */
function flushSpecsIfRoomEmpty(room){
  if (!room) return false;
  if (room.players.size > 0) return false;
  if (!room.specs || !room.specs.size) return false;
  for (const p of [...room.specs.values()]){
    room.specs.delete(p.id);
    p.spec = false;
    p.room = null;
    try { sendTo(p, { type:'backlobby' }); } catch(_e){}
    /* 房间马上就回收了，连接一起断掉：客户端按正常掉线回大厅重连，
       否则会留一条挂在已删除房间上的连接，再也收不到任何东西。 */
    try { if (p.ws && p.ws.readyState === 1) p.ws.close(); } catch(_e){}
  }
  return true;
}
function teamsPayload(room){
  const a = [], b = [], pa = [], pb = [];
  for (const pl of room.players.values()){
    if (pl.team === 'A') a.push(pl.id);
    else if (pl.team === 'B') b.push(pl.id);
  }
  /* 竞技模式的开局展示要画 3D 人物，需要皮肤与名字，不能只有 id。
     单独放 pa / pb，a / b 保持原来的 id 数组不动（客户端多处依赖 indexOf 判队）。
     slot = 队内固定站位号（按进队顺序 0,1,2…）：选队展示按 teamMax 个槽位摆放，
     没选队的人不占位 —— 客户端那边空着的位置就是"地板空着"，选完立刻站过去。 */
  const _teamMax = teamMaxOf(room);
  const _slotOf = { A:new Map(), B:new Map() };
  {
    const _arr = [...room.players.values()].sort((x, y) => (x.teamSeq | 0) - (y.teamSeq | 0));
    for (const pl of _arr){
      if (pl.team !== 'A' && pl.team !== 'B') continue;
      const m = _slotOf[pl.team];
      m.set(pl.id, m.size);
    }
  }
  for (const pl of room.players.values()){
    const info = { id: pl.id, name: (pl.name || '玩家').slice(0, 16),
                   skin: pl.skin || 'default', kills: pl.kills | 0,
                   /* 头盔 / 护甲：射击方要用它算伤害档位（有甲 4 枪 / 无甲 3 枪） */
                   helm: pl.helmet ? 1 : 0, arm: pl.armor | 0,
                   slot: (pl.team === 'A' || pl.team === 'B') ? (_slotOf[pl.team].get(pl.id) | 0) : -1 };
    if (pl.team === 'A') pa.push(info);
    else if (pl.team === 'B') pb.push(info);
  }
  return { type:'teams', a, b, pa, pb, counts: teamCounts(room), phase: room.bombPhase,
    teamMax: _teamMax,
    mode: room.gameMode || 'bomb',
    /* 回合赛况（第几回合 / 比分 / 是否已分胜负）：随编队广播一起下发 */
    round: room.bombMatch ? room.bombMatch.round : 1,
    roundTotal: room.bombMatch ? room.bombMatch.total : BOMB_ROUNDS_TOTAL,
    scoreA: room.bombMatch ? room.bombMatch.a : 0,
    scoreB: room.bombMatch ? room.bombMatch.b : 0,
    needWins: room.bombMatch ? room.bombMatch.need : BOMB_ROUNDS_WIN,
    matchOver: !!(room.bombMatch && room.bombMatch.over),
    selEnd: room.teamSelEnd, lockEnd: room.teamLockEnd,
    /* 剩余毫秒一起下发：客户端据此换算本地倒计时，
       避免两端时钟不同步时倒计时一上来就是 0（看起来像"15 秒瞬间结束"）。 */
    selLeft:  room.teamSelEnd  ? Math.max(0, room.teamSelEnd  - Date.now()) : 0,
    lockLeft: room.teamLockEnd ? Math.max(0, room.teamLockEnd - Date.now()) : 0,
    /* 这一回合还能买多久（毫秒）：客户端用它钉死本地购买窗口 */
    buyLeft:  arenaIsRoom(room) ? Math.max(0, arenaBuyUntilOf(room) - Date.now()) : 0,
    /* 本回合攻方（持弹方）：随编队广播下发，客户端中场换边展示要立刻显示"你是攻方/守方" */
    attackTeam: arenaIsRoom(room) ? arenaAttackTeam(room) : undefined };
}
function sendTeams(room){ broadcast(room, teamsPayload(room)); }
function setTeam(room, p, team){
  /* 满员观战者没有席位：选队报文一律忽略。
     否则会出现"点了队、客户端面板不关、人永远进不来"—— 观战者不在 room.players，
     sendTeams 不会发给他，面板靠 teams 广播才收，永远等不到。
     补位时由 seat 报文下发队伍；没队伍的转正后再走中途进场选队。 */
  if (!p || p.spec) return;
  /* 爆破行动自动编队：回合制、整场不换边，队伍由服务端按进场顺序分配，
     玩家发来的选队报文一律丢弃（客户端面板只展示"已编入 X 队"，不给点选）。
     竞技房例外：准备阶段（lock 的 10 秒）开放自由选队 —— 目标队没满就能选/换。 */
  const isArena = arenaIsRoom(room);
  if ((room.gameMode || 'bomb') === 'bomb' && !isArena) return;
  if (isArena){
    /* 竞技房只有一个选队窗口：整场第一局的 **select 阶段**（10 秒）。
       准备阶段（lock，10 秒买枪）开始后阵容就定死了 —— 那时候只能买东西，
       不能再换边；后面每回合更没有选队这回事（第 6 局只是展示攻防互换）。 */
    if (room.bombPhase !== 'select') return;
    if ((room.bombMatch ? room.bombMatch.round : 1) !== 1) return;
  } else {
  /* 中途进场（对局已在 lock/play）首次编队也放行：只允许"从无到有"这一次，
     已有队伍的人在非选队阶段仍然改不了队。 */
  const midJoin = (room.bombPhase === 'play' || room.bombPhase === 'lock') && !p.team;
  if (room.bombPhase !== 'select' && !midJoin) return;
  }
  if (team !== 'A' && team !== 'B'){ p.team = null; sendTeams(room); return; }
  const c = teamCounts(room);
  const cur = p.team;
  const tgt = team === 'A' ? c.a : c.b;
  if (team !== cur && tgt >= teamMaxOf(room)) return;       // 目标队已满，拒绝
  p.team = team;
  p.teamSeq = room.teamSeq++;                         // 记录进队顺序：越晚进队越可能被平衡移走
  sendTeams(room);
  /* 竞技换队：按新队重发出生手枪（A=P2000 / B=格洛克18），再回一份商店快照对齐 */
  if (isArena) arenaIssuePistols(room);
  /* 全员都选好了：不再硬等满 SELECT_MS，留 1.2s 让最后一笔选择能被看见，
     就直接进入最终确定（autoFill+balance+定格）。有人改选/掉线导致不再全选
     也无妨：定时器照走，finalizeTeams 里 autoFill 会兜底未选者。
     remaining>1500 守卫防止重复收口（已收口时 remaining<=1200 不会再进来）。 */
  if (room.bombPhase === 'select'){
    const allPicked = [...room.players.values()].every(pl => pl.team);
    if (allPicked && room.teamSelEnd - Date.now() > 1500){
      room.teamSelEnd = Date.now() + 1200;
      broadcast(room, bombPhaseMsg(room, 'select', { selEnd: room.teamSelEnd, selLeft: room.teamSelEnd - Date.now() }));
      clearTimeout(room.bombT);
      room.bombT = setTimeout(() => { if (room.bombPhase === 'select') finalizeTeams(room); }, 1200);
    }
  }
}
function startBomb(room, mode){
  /* 已经在选队/定格中：不重开，但把当前权威阶段再推一遍。
     否则"重复按 0 / 开局报文丢了重发"时，请求者拿不到任何回包，
     面板只能靠本地兜底收起，其他人更是完全不知道已经开局。 */
  if (room.bombPhase === 'select' || room.bombPhase === 'lock'){
    const endAt = room.bombPhase === 'select' ? room.teamSelEnd : room.teamLockEnd;
    if (endAt && Date.now() < endAt + 2000){
      sendTeams(room);
      broadcast(room, bombPhaseMsg(room, room.bombPhase, {
        selEnd: room.teamSelEnd, lockEnd: room.teamLockEnd,
        selLeft:  room.teamSelEnd  ? Math.max(0, room.teamSelEnd  - Date.now()) : 0,
        lockLeft: room.teamLockEnd ? Math.max(0, room.teamLockEnd - Date.now()) : 0 }));
      return;
    }
    /* 结束时刻早就过了却还停在这个阶段 = 计时器丢了（进程重启/被清理）。
       直接当作一局新的选队开始，别让房间永远卡死在选队或定格。 */
    console.log('[bomb] 房间', room.code, '阶段过期(' + room.bombPhase + ')，重新开始选队');
  }
  /* 管理员指定的玩法只在这一刻生效：bomb=下包拆包，tdm=团竞。
     自动开下一局（bombScheduleNext）不带 mode，沿用本局玩法。 */
  if (mode === 'bomb' || mode === 'tdm') room.gameMode = mode;
  /* 新一局开始：结算界面作废，所有人都算"已回到对局"。
     正常流程里开局前已经全员点过「再来一局」，这里是兜底（如开发者面板强制开局）：
     否则那几个还挂在 settled 里的人会一直挡住下一轮的自动开局。 */
  if (room.settled) room.settled.clear();
  /* 新一场开始：先解锁名单，再清掉上一局掉线保留的人。
     顺序很重要 —— 锁着的时候观战者补不进来，清完人再补。 */
  room.rosterLocked = false;
  purgeOffline(room);
  room.leftStats = [];               // 上一局中途退出者的数据已在上一局落盘，别带进新一局
  /* 清完发现一个人都没了（全员掉线且没回来）：别开一场空局，回大厅等回收 */
  if (!room.players.size){ room.bombPhase = 'lobby'; return; }
  room.matchStartAt = Date.now();
  room.matchSeq = (room.matchSeq || 0) + 1;
  room.tdm = null;
  room.tdmEnded = false;        // 新一局：清掉团竞结算守卫
  /* 新一场比赛：比分与回合号归零（回合之间走 startNextBombRound，不会经过这里）
     竞技房：先到 10 回合胜（最多 19 回合），普通爆破保持五局三胜 */
  const _needR = arenaIsRoom(room) ? ARENA_WIN_ROUNDS : BOMB_ROUNDS_WIN;
  const _totR  = arenaIsRoom(room) ? ARENA_TOTAL_ROUNDS : BOMB_ROUNDS_TOTAL;
  room.bombMatch = { round:1, a:0, b:0, total:_totR, need:_needR, over:false, scored:false };
  room.teamSeq = 0;
  /* 竞技房：一整场新开 → 钱包回到初始资金、枪栏清空（回合之间不走这里，
     所以钱与已买的枪在回合之间照常保留，和 CS 一样能攒钱）。 */
  const arenaFresh = arenaIsRoom(room);
  for (const pl of room.players.values()){
    pl.team = null; pl.teamSeq = 0;
    /* 每场重新记个人战绩：上一条记录已经在 endPhaseMsg 落盘，
       新一场的击杀/死亡不能接着上一场累加（结算界面与个人战绩都按"本场"算）。 */
    pl.kills = 0; pl.deaths = 0; pl.headshots = 0; pl.shots = 0; pl.hits = 0;
    if (arenaFresh){ arenaResetLoadout(pl); arenaShopSend(pl); }
    /* 上一局被打死的人必须在这里复位。服务端 p.dead 不复位的话，下一局 hit
       结算第一行 `if (v.dead) return` 会把所有伤害吞掉 —— 整队变成打不死的幽灵。 */
    pl.dead = false; pl.downHp = 0; pl.downed = false; pl.hp = 100;
    pl.armor = arenaFresh ? 0 : 50;      // 竞技房默认无甲，必须自己买
    if (arenaFresh){ pl.helmet = false; pl.armorMax = 0; pl.diedLastRound = false; }
    /* 新一场同样把满血状态广播给所有人（残血/死亡状态不能带进下一场） */
    broadcast(room, { type:'hp', id: pl.id, hp: pl.hp, armor: pl.armor|0, helmet: pl.helmet?1:0 });
  }
  bombReset(room);        // 新一局开始，先把上一局的包清掉
  resetNades(room);       // 手雷同样清场重置：身上归零、地上清空、30s 计时重新走
  resetGuns(room);        // 地面枪清场：上一局丢的枪不带到新一局
  /* 吃鸡：服务端自动分队（规则见 neighborTeamPlan），没有选队/挑边环节。
     分完短暂定格展示后直接开打；队伍名单随 nbteams 报文下发。 */
  if (room.rtype === 'neighbor'){
    clearTimeout(room.bombT);
    room.rosterLocked = true;
    neighborAssignTeams(room);
    /* 整队淘汰判定从开局这一刻开始记：先把所有已编队记成"存活队伍" */
    room.nbEnded = false;
    room.nbAliveTeams = new Set([...room.players.values()].map(p => p.team).filter(Boolean));
    for (const p of room.players.values()) p.rv = null;   // 上一局的救援读条作废
    /* 新一局：上一局打爆的车要复位（遗骸只在这一局里持久，不是永久） */
    room.carHp = Object.create(null);
    room.carDead = Object.create(null);
    room.carTire = Object.create(null);
    /* 不带坐标：吃鸡图的车位是客户端按本局种子随机撒的（NB_CAR_SPAWNS），
       服务端只知道固定出生点，带着坐标发会把车瞬移到建筑里。 */
    for (let ci=1; ci<=CAR_SPAWNS_SRV.length; ci++){
      broadcast(room, { type:'carrevive', car: ci,
                        tires: [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX] });
    }
    /* 飞机：新一局满血复活（车身 2000 / 四个螺旋桨各 300），权威位姿回停机位 */
    room.planeDead = false;
    room.planeHp = 2000;
    room.planeProps = [300, 300, 300, 300];
    room.planeRiders = [];
    room.planePilot = null;
    room.planeX = PLANE_HOME.x; room.planeY = PLANE_HOME.y; room.planeZ = PLANE_HOME.z;
    room.planeYaw = 0; room.planePitch = 0; room.planeRoll = 0;
    broadcast(room, { type:'planerevive' });
    broadcast(room, { type:'planehp', hp: room.planeHp, props: room.planeProps });
    room.bombPhase = 'lock';
    room.teamLockEnd = Date.now() + 5000;
    sendTeams(room);
    broadcast(room, { type:'nbteams', map: neighborTeamMap(room) });
    broadcast(room, bombPhaseMsg(room, 'lock',
      { lockEnd: room.teamLockEnd, lockLeft: 5000 }));
    room.bombT = setTimeout(() => beginPlay(room), 5000);
    console.log('[neighbor] 自动分队 ' + [...room.players.values()]
      .map(p => p.team).join(',') + '  房间 ' + room.code);
    return;
  }
  /* 木板对掏：没有 A队/B队 选队环节，也没有定格——按进场顺序交替分队
     （1V1 天然一人一队，2V2 第一人 A、第二人 B……），分完直接开打。
     胜利机制就是团竞的先到 30 杀。 */
  if (room.map === 'planks' || room.map === 'wpnadv'){
    autoFill(room);
    balance(room);
    beginPlay(room);
    return;
  }
  /* 爆破行动是回合制、整场不换边：没有"选队"这件事。
     按进场顺序自动编队（autoFill 补到人少的一队 + balance 拉平），
     只保留一段定格展示"已编入 X 队"，然后直接开打。
     团竞（tdm）不是回合制、允许挑边，仍然保留 10 秒选队。 */
  /* 竞技房：整场第一件事是 10 秒**选队**（客户端那时才画两边 3D 站位，
     没选的地板空着，点了队名人物连同头顶名字直接站过去）。
     全部选完会提前收口进准备阶段；10 秒准备阶段才是买枪时间。 */
  if (arenaIsRoom(room)){
    clearTimeout(room.bombT);
    room.bombPhase = 'select';
    room.teamSelEnd = Date.now() + ARENA_SELECT_MS;
    room.teamLockEnd = 0;
    room.arenaBuyUntil = 0;          // 选队阶段不能买枪（商店开不了）
    broadcast(room, bombPhaseMsg(room, 'select',
      { selEnd: room.teamSelEnd, selLeft: ARENA_SELECT_MS }));
    sendTeams(room);
    fillSpecs(room);                 // 整场结束后的空位：观战者在这里补进来
    room.bombT = setTimeout(() => {
      if (room.bombPhase === 'select') finalizeTeams(room);
    }, ARENA_SELECT_MS);
    console.log('[arena] 选队阶段开始，房间', room.code, ARENA_SELECT_MS / 1000, '秒');
    return;
  }
  if ((room.gameMode || 'bomb') === 'bomb'){
    clearTimeout(room.bombT);       // 清掉可能残留的旧定时器，避免重复开打
    room.bombPhase = 'lock';        // 先落阶段，finalizeTeams 内部会再置一次
    fillSpecs(room);                // 整场结束后的空位：观战者在这里补进来
    finalizeTeams(room);
    return;
  }
  room.bombPhase = 'select';
  room.teamSelEnd = Date.now() + SELECT_MS;
  room.teamLockEnd = 0;
  clearTimeout(room.bombT);
  broadcast(room, bombPhaseMsg(room, 'select', { selEnd: room.teamSelEnd, selLeft: room.teamSelEnd - Date.now() }));
  sendTeams(room);
  fillSpecs(room);                   // 整场结束后的空位：观战者在这里补进来
  room.bombT = setTimeout(() => finalizeTeams(room), SELECT_MS);
}
function autoFill(room){
  // 未选者补入人数较少的一队（都满则保持未分配）
  const TM = teamMaxOf(room);
  for (const pl of room.players.values()){
    if (pl.team) continue;
    const c = teamCounts(room);
    let t = c.a <= c.b ? 'A' : 'B';
    if ((t === 'A' ? c.a : c.b) >= TM) t = (t === 'A' ? 'B' : 'A');
    if ((t === 'A' ? c.a : c.b) >= TM) continue;
    pl.team = t;
    pl.teamSeq = room.teamSeq++;
  }
}
function balance(room){
  // 大队晚加入者优先移到少队，使两边尽量均衡（差值 <=1 或 少队已满为止）
  const TM = teamMaxOf(room);
  let guard = 0;
  while (guard++ < 300){
    const c = teamCounts(room);
    const diff = c.a - c.b;
    if (Math.abs(diff) <= 1) break;
    const larger = diff > 0 ? 'A' : 'B';
    const smaller = diff > 0 ? 'B' : 'A';
    if ((smaller === 'A' ? c.a : c.b) >= TM) break;
    const movers = [...room.players.values()].filter(pl => pl.team === larger).sort((x, y) => y.teamSeq - x.teamSeq);
    if (!movers.length) break;
    movers[0].team = smaller;
  }
}
function finalizeTeams(room){
  autoFill(room);
  balance(room);
  room.bombPhase = 'lock';
  /* 官方对局：队伍一定稿就锁名单 —— 整场（所有回合）不再进人、空位不补。
     自建房/训练房保留"朋友中途进来"的玩法，不锁。
     团队竞技（tdm）例外：它没有回合，整场就是一条连续命；而且要允许中途挑边
     （客户端本来就有"中途进场弹选队面板"的流程）。锁了名单会让单房间模式下
     所有后进来的玩家被永远丢进满员观战，人就卡在那里进不了场。 */
  if (room.rtype !== 'custom' && room.rtype !== 'train' && room.rtype !== 'arcade'
      && (room.gameMode || 'bomb') !== 'tdm'){
    room.rosterLocked = true;
  }
  room.teamLockEnd = Date.now() + lockMsOf(room);
  /* 竞技房：编队定稿后立刻配发出生手枪（A 队 P2000 / B 队格洛克18型） */
  if (arenaIsRoom(room)){ arenaIssuePistols(room); arenaSetBuyWindow(room); }
  sendTeams(room);
  broadcast(room, bombPhaseMsg(room, 'lock', { lockEnd: room.teamLockEnd, lockLeft: room.teamLockEnd - Date.now() }));
  clearTimeout(room.bombT);
  room.bombT = setTimeout(() => beginPlay(room), lockMsOf(room));
}
/* 定格结束 → 正式开打。两种玩法在这里分岔：
   bomb：照旧发包（随机一名已编队玩家持有）；
   tdm ：不发任何包，初始化计分与限时，纯比击杀。 */
function beginPlay(room){
  room.bombPhase = 'play';
  room.planePilot = null;      // 开局收回归航线，停机坪驾驶权作废
  room.planeRiders = [];       // 乘员队列同样清空（航线上大家坐的是"航线机"）
  sendTeams(room);
  if (room.rtype === 'neighbor'){
    /* 航线阶段由所有客户端各自跑同一条确定性航路：通知全员"现在没人开"，
       清掉停机坪遗留的 netPilot，避免旁观者还在等某个人的 planepos */
    broadcast(room, { type:'planepilot', id:0, me:0 });
    /* 吃鸡：没有团竞计时/计分，也没有炸弹；存活人数由 nbalive 单独广播 */
    broadcast(room, bombPhaseMsg(room, 'play'));
  } else if ((room.gameMode || 'bomb') === 'tdm'){
    room.tdm = { a:0, b:0, endsAt: Date.now() + TDM_TIME_SEC * 1000 };
    ggReset(room);                       // 武器进阶：两队回到 M416（非该图时不发消息）
    broadcast(room, bombPhaseMsg(room, 'play', {
      tdmA:0, tdmB:0, tdmTarget:TDM_TARGET, tdmLeft: TDM_TIME_SEC * 1000 }));
    console.log('[tdm] 开打，房间', room.code, '目标', TDM_TARGET, '杀 /', TDM_TIME_SEC, '秒');
  } else {
    if (arenaIsRoom(room)){
      /* 竞技回合开打：① 前 5 秒全员无敌（防开局被对面拿狙秒）——复用复活保护
         字段，hit / 手雷 / C4 的伤害结算都会被它拦住；
         ② 回合 2 分钟倒计时从这里起表（playStartAt 同时是购买窗口的基准）；
         ③ 炸弹只发给攻方（第 1~5 局 A、第 6 局起 B），防守方碰都碰不到。 */
      room.playStartAt = Date.now();
      room.roundEndsAt = Date.now() + ARENA_ROUND_SEC * 1000;
      for (const pl of room.players.values()){
        if (!pl.dead) pl.shieldUntil = Date.now() + ARENA_PROTECT_MS;
      }
      broadcast(room, bombPhaseMsg(room, 'play', {
        roundLeft: ARENA_ROUND_SEC * 1000, protectMs: ARENA_PROTECT_MS }));
      bombAssignArena(room);
    } else {
      broadcast(room, bombPhaseMsg(room, 'play'));
      bombAssign(room);       // 开局给 A 队随机一人发包
    }
  }
}
/* 竞技房发包：只有攻方队拿到一枚包（旧版两队各一枚、对面还能捡） */
function bombAssignArena(room){
  bombClearFuse(room);
  room.bomb = { A: mkBomb('A'), B: mkBomb('B') };
  room.bombWinner = null; room.bombReason = null;
  const atk = arenaAttackTeam(room);
  const members = [...room.players.values()].filter(p => p.team === atk);
  if (members.length){
    const p = members[(Math.random() * members.length) | 0];
    room.bomb[atk].state = 'carried';
    room.bomb[atk].holder = p.id;
    room.bomb[atk].holderTeam = atk;
  }
  bombBroadcast(room, 'assign', { attackTeam: atk });
}
/* 团竞结算：比分定格在 phase='end' 的广播里，客户端弹横幅；
   ROUND_NEXT_MS 后自动开下一局（沿用当前玩法，重新选队）。 */
/* 整场结束时随 end 广播下发每个玩家的终局快照，供客户端结算界面使用：
   名字、所属队、击杀数（=战绩）、对局前一刻手持的武器。这样客户端不用再
   依赖本地可能滞后的远端缓存，VIP（每队战绩最高者）也由权威数据算出来。
   weapon 钳到 0..4：枪械进阶到空手级（5）没有第三人称徒手建模，落回步枪外观。 */
function matchPlayers(room){
  const out = [];
  for (const p of room.players.values()){
    out.push({
      id: p.id,
      name: (p.name || '玩家').slice(0, 16),
      team: p.team || null,
      skin: p.skin || 'default', gunSkins: cleanGunSkins(p.gunSkins),
      kills: p.kills | 0,
      weapon: (typeof p.weapon === 'number') ? Math.max(0, Math.min(GUN_COUNT, p.weapon | 0)) : 0
    });
  }
  return out;
}
/* 统一的"整场结束"广播构造器：任何玩法结束都从这里出报文。
   players（名字/队伍/击杀/武器）+ backMs 由这里**强制**带上，
   客户端据此渲染全局胜利结算界面。
   关键：不再让各玩法各自内嵌 players —— 那样漏一个就静默失效。
   新增玩法只需调用 endPhaseMsg，结算人物数据自动带齐。 */
function endPhaseMsg(room, extra){
  /* 整场结束 = 所有人都进了结算界面：先把"已回匹配"标记清空、把在场所有人标成未就绪。
     之后谁点「再来一局」谁才从里面移除（见 rematch 分支），
     这样"有人点了重开"不会把还看着战绩的人一起拖进下一局。 */
  if (room){
    room.settled = new Set(room.players.keys());
    /* 整场结束：本局战绩落盘（团竞/爆破/开发者结算都走这里）。
       extra 里带 winner / 比分，个人战绩页据此显示"我方胜/负"。 */
    recordMatch(room, extra);
  }
  const o = Object.assign({ players: matchPlayers(room), backMs: MATCH_BACK_MS }, extra || {});
  return bombPhaseMsg(room, 'end', o);
}
function tdmWin(room, winner, reason){
  if (room.bombPhase !== 'play') return;
  /* 幂等守卫：本局一旦结算过（无论先由击杀达标还是限时看门狗触发），
     后续任何再次调用都直接丢弃。这正是"A 队胜利后紧接着又弹一次平局"的根因：
     击杀达标先结算了一次，看门狗在限时到点后又用当时比分补结算一次，
     同一个 'end' 被广播两遍，客户端先显示胜方、再显示平局。 */
  if (room.tdmEnded) return;
  room.tdmEnded = true;
  room.bombPhase = 'end';
  const t = room.tdm || { a:0, b:0 };
  clearTimeout(room.bombT);
  /* 任何玩法结束都走 endPhaseMsg：players + backMs 由全局构造器强制带上，
     客户端据此渲染全局胜利结算界面（左右两队 3D 人物）。 */
  broadcast(room, endPhaseMsg(room, { winner: winner || null, reason, tdmA:t.a, tdmB:t.b, tdmTarget:TDM_TARGET }));
  console.log('[tdm] 结束，胜方', winner || '平局', reason, '比分', t.a + ':' + t.b, '房间', room.code);
  /* 不再服务端自动回大厅：结算界面上的「再来一局 / 返回大厅」由客户端点按钮驱动，
     服务端只把房间停在 end 阶段等客户端决策（不会卡死——见 rematch 报文与断线回收）。 */
  clearTimeout(room.roundEndT);
}
/* ===== 开发者面板「胜利」=====
   调试工具：直接把整场判给指定队伍并进入结算，不等击杀达标/回合打完。
   与 tdmWin 共用 tdmEnded 这道幂等守卫 —— 否则「手动结算」之后再被击杀达标/限时
   看门狗补一刀，客户端会收到两条 end（先显示胜方、再变平局）。
   两套玩法各带自己的比数字段：团竞带 tdmA/tdmB，爆破带 scoreA/scoreB + 回合号。 */
function devWin(room, team){
  if (!room) return false;
  if (room.bombPhase === 'lobby' || room.bombPhase === 'end') return false;   // 没开局 / 已结算
  if (room.tdmEnded) return false;
  room.tdmEnded = true;
  room.bombPhase = 'end';
  clearTimeout(room.bombT); clearTimeout(room.roundEndT);
  const t  = room.tdm || { a:0, b:0 };
  const bm = room.bombMatch;
  /* 爆破整场才有「打满几回合」的概念；木板对掏 / 武器进阶虽然也走团竞，但 map 是独立的。 */
  const bombGame = ((room.gameMode || 'bomb') === 'bomb')
                   && !!bm && room.map !== 'planks' && room.map !== 'wpnadv';
  if (bombGame){
    bm.over = true;
    broadcast(room, endPhaseMsg(room, {
      reason:'dev', matchOver:true, winner: team,
      scoreA: bm.a, scoreB: bm.b, round: bm.round, roundTotal: bm.total,
      tdmA: t.a, tdmB: t.b, tdmTarget: TDM_TARGET }));
  } else {
    broadcast(room, endPhaseMsg(room, {
      reason:'dev', winner: team, tdmA: t.a, tdmB: t.b, tdmTarget: TDM_TARGET }));
  }
  console.log('[dev] 强制结算，胜方', team, '房间', room.code, 'phase', room.bombPhase);
  return true;
}
/* ===== 武器进阶（枪械升级 / gun game）=====
   等级 0=M416 1=散弹枪 2=沙鹰 3=P2000 4=格洛克18型 5=AK-47 6=狙击枪 7=手雷 8=空手；
   全队共享：队里任何人完成一次击杀，整队立刻进下一把，不能回退、不能自选。
   到第 8 级（空手）后，只有「空手击杀」才判胜——用枪/雷打死的照常算分，但不算赢，
   防止"收枪补一拳偷胜"。只有 map === 'wpnadv' 时生效，其它地图完全不介入。
   等级号与武器槽位的对应写在客户端 GG_LADDER 里（5/6/7 = P2000 / 格洛克 / AK）。 */
const GG_MAX = 8;
const GG_NAMES = ['M416', '散弹枪', '沙漠之鹰', 'P2000', '格洛克18型', 'AK-47', '狙击枪', '手雷', '空手'];
function ggReset(room){
  room.gg = { A: 0, B: 0 };
  if (room && room.map === 'wpnadv') broadcast(room, { type:'gunlvl', a:0, b:0 });
}
function ggOnKill(room, team, wname){
  if (!room || room.map !== 'wpnadv' || !team) return false;
  if (!room.gg) room.gg = { A:0, B:0 };
  const lv = room.gg[team] | 0;
  if (lv >= GG_MAX){
    if (String(wname || '') === '空手'){
      tdmWin(room, team, 'knife');
      return true;                       // 已终局
    }
    return false;                        // 空手级用枪/雷打死：只是普通击杀
  }
  room.gg[team] = Math.min(GG_MAX, lv + 1);
  broadcast(room, { type:'gunlvl', a: room.gg.A, b: room.gg.B, up: team, name: GG_NAMES[room.gg[team]] });
  console.log('[gg]', team, '队升级到', room.gg[team], GG_NAMES[room.gg[team]], '房间', room.code);
  return false;
}
function stopBomb(room){
  clearTimeout(room.bombT);
  room.bombPhase = 'lobby';
  room.teamSelEnd = 0; room.teamLockEnd = 0;
  room.tdm = null; room.tdmEnded = false;
  room.gg = { A: 0, B: 0 };            // 武器进阶等级回到 M416，下一局重新开始
  /* 等级归零必须通知客户端：不然回大厅/重开后顶部那条还挂着上一局的 2:2 */
  broadcast(room, { type:'gunlvl', a:0, b:0 });
  broadcast(room, { type:'tdmscore', a:0, b:0, target:TDM_TARGET, left:0 });
  room.bombMatch = { round:1, a:0, b:0, total:BOMB_ROUNDS_TOTAL, need:BOMB_ROUNDS_WIN, over:false, scored:false };
  for (const pl of room.players.values()) pl.team = null;
  bombReset(room);
  sendTeams(room);
  broadcast(room, bombPhaseMsg(room, 'lobby'));
  sendRoomInfo(room);
}

/* 房间状态复位成"大厅里一间干净的空房"（不动 players，收人或销毁由调用方决定）。
   阶段/比分/等级/包/雷/机兵全部归零，避免下一批人进来看到上一场的残影。 */
function resetRoomState(room){
  /* 旧局的定时器必须一起掐掉：否则"清理"完 10 秒后它还会再触发一次回大厅，
     把刚进房的新一批人一起踢出去。 */
  clearTimeout(room.bombT); clearTimeout(room.roundEndT);
  clearTimeout(room.settleT); clearTimeout(room.nextT);
  room.bombT = null; room.roundEndT = null;
  room.matchRunning = false; room.matchEndsAt = 0; room.interEndsAt = 0;
  room.bombPhase = 'lobby';
  /* 回大厅必须重新开放名单：吃鸡开局会 rosterLocked=true，不复位的话
     上一局退出的人再点「吃鸡」会被服务端当成"房间已满"直接拒之门外。 */
  room.rosterLocked = false;
  room.nbEnded = false; room.nbAliveTeams = null;
  room.fires = [];
  /* 上一局死掉 / 倒地的人回大厅必须恢复成活人：
     否则"再来一局"的匹配阶段一直 0 血趴在地上，刷新浏览器也救不回来
     （服务端保存的 dead/downed 会一直跟着这个实体）。 */
  for (const p of room.players.values()){
    p.dead = false; p.downed = false; p.downHp = 0; p.hp = 100; p.armor = 0;
    p.fireUntil = 0; p.fireDps = 0; p.fireIn = false; p.rv = null;
    p.shieldUntil = 0; p._offlineDeadAt = 0;
    sendTo(p, { type:'hp', id:p.id, hp:100, armor:0 });
  }
  broadcast(room, { type:'lobbyreset' });
  room.teamSelEnd = 0; room.teamLockEnd = 0;
  room.tdm = null; room.tdmEnded = false;
  room.gg = { A: 0, B: 0 };
  room.bombMatch = { round:1, a:0, b:0, total:BOMB_ROUNDS_TOTAL, need:BOMB_ROUNDS_WIN, over:false, scored:false };
  room.bomb = { A: mkBomb('A'), B: mkBomb('B') };
  room.bombWinner = null; room.bombReason = null;
  room.nades = []; room.nadeSeq = 0;
  room.bots.clear();
  room.lastRank = null; room.rankPool = null;
  room.seq = 0; room.teamSeq = 0;
  /* 娱乐场载具：新一局所有人下车、车位与车血量全部复位 */
  room.carSeat = Object.create(null);
  room.carHp = Object.create(null);
  room.carDead = Object.create(null);
  room.planePilot = null;                // 停机坪飞机驾驶权：新一局重新抢
  /* 飞机战斗状态归位：上一局的残血/爆炸不带进新一局（真正的广播在 startBomb） */
  room.planeDead = false;
  room.planeHp = 2000;
  room.planeProps = [300, 300, 300, 300];
  room.planeRiders = [];
  room.planePilot = null;
  room.planeX = PLANE_HOME.x; room.planeY = PLANE_HOME.y; room.planeZ = PLANE_HOME.z;
  room.planeYaw = 0; room.planePitch = 0; room.planeRoll = 0;
  room.devCars = Object.create(null);   // 本局经开发者面板召唤过的车：销毁后直接消失，不自动复活
}

/* 释放某玩家占用的座位（断线 / 被请出 / 手动下车都会走到这里）。
   即使某条路径漏了调用，state 分支也会用 players.get(holder) 做有效性校验自愈。 */
function releaseCar(room, id){
  if (!room || !room.carSeat) return;
  for (const k of Object.keys(room.carSeat)){
    if (room.carSeat[k] === id) delete room.carSeat[k];
  }
}

/* 整场结束 → 全员回大厅。
   流程：广播 backlobby（各端自己断线回主界面）→ 清空房间；
   普通房（全服匹配）直接销毁房号，下次有人匹配会新建一间干净的；
   自建房保留房号，房主还能用同一个码重新开一局。 */
function returnToLobby(room){
  if (!room || room.returning) return;
  if (rooms.get(room.code) !== room) return;   // 房间已被回收/换成了新的同码房，别再动它
  room.returning = true;          // 清理完成前，看门狗不许把这间房再开起来
  clearTimeout(room.bombT); clearTimeout(room.roundEndT);
  clearTimeout(room.settleT); clearTimeout(room.nextT);
  /* 先把上一局的数字清零再送人走：客户端回大厅后顶部不该还挂着 2:2 / 等级条 */
  broadcast(room, { type:'gunlvl', a:0, b:0 });
  broadcast(room, { type:'tdmscore', a:0, b:0, target:TDM_TARGET, left:0 });
  broadcast(room, { type:'backlobby' });
  console.log('[match] 房间', room.code, '整场结束，全员回大厅');
  const players = [...room.players.values()];
  const specs = room.specs ? [...room.specs.values()] : [];
  setTimeout(() => {
    const custom = (room.rtype === 'custom');
    for (const p of players){
      p.room = null; p.team = null;
      /* 断链兜底：客户端没处理 backlobby（旧缓存页面）也不会留下"没有房间的幽灵连接"，
         它重连后会按普通匹配重新分配房间。 */
      try { if (p.ws && p.ws.readyState === 1) p.ws.close(); } catch (e) {}
    }
    room.players.clear();
    room.settled.clear();          // 人都清空了，"未回匹配"的标记也一起作废
    room.hostId = null;
    /* 观战者：这间房要销毁了，跟着参赛者一起回大厅，别留一条挂在死房间上的连接 */
    for (const p of specs){
      p.room = null; p.spec = false;
      try { if (p.ws && p.ws.readyState === 1) p.ws.close(); } catch (e) {}
    }
    if (room.specs) room.specs.clear();
    resetRoomState(room);
    room.returning = false;
    /* 只删自己这一次的房间：这期间房号可能已经被回收又新建了同码的新房 */
    if (!custom && rooms.get(room.code) === room) rooms.delete(room.code);
  }, 700);
}

/* 阶段值班：定时器一旦丢失（进程被重启/定时器被清掉/异常中断），
   房间就会永远停在 select 或 lock —— 之后所有人按 0 都拿不到任何广播，
   看起来就像"服务端根本没收到开局请求"。这里每 2 秒扫一遍房间，
   发现结束时刻早就过了就按正确顺序往前推进，保证阶段永远不会卡死。 */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()){
    if (!room.players.size) continue;
    if (room.bombPhase === 'select' && room.teamSelEnd && now > room.teamSelEnd + 2000){
      console.log('[bomb] 房间', room.code, '选队超时未推进，自动收尾');
      finalizeTeams(room);
    } else if (room.bombPhase === 'lock' && room.teamLockEnd && now > room.teamLockEnd + 2000){
      console.log('[bomb] 房间', room.code, '定格超时未推进，直接开打');
      beginPlay(room);
    } else if (room.bombPhase === 'play' && (room.gameMode || 'bomb') === 'tdm'
               && room.tdm && room.tdm.endsAt && now > room.tdm.endsAt + 2000){
      /* 团竞限时已过 2 秒还没结算 = 计时判定丢失，这里兜底按当前比分定胜负 */
      const w = room.tdm.a > room.tdm.b ? 'A' : (room.tdm.b > room.tdm.a ? 'B' : null);
      console.log('[bomb] 房间', room.code, '团竞超时未结算，按比分兜底');
      tdmWin(room, w, 'time');
    } else if (room.bombPhase === 'lobby' && !room.returning){
      /* 大厅满员兜底：hello 那一刻没触发的自动开局，在这里补一次。
         以前只有"有人进房"才会调 maybeAutoStart，房间一旦因为结算/重置回到 lobby
         就再没人推动 —— 表现就是人明明满了、顶部却一直「匹配中 n/n」不开局。 */
      maybeAutoStart(room);
    }
  }
}, 2000);

// ---------- 炸弹：持有 / 掉落 / 下包 / 拆包（服务端权威）----------
const BOMB_PLANT_SEC = 5;
const BOMB_DEFUSE_SEC = 5;
const BOMB_FUSE_SEC = 40;
// 单一中心包点 C点：任意一队均可下包，无 A→B / B→A 目标映射
/* 包点权威坐标（与客户端 BOMB_SITES 一致）。落点一律由服务端吸到中心，
   客户端自报的 x/z 只用来核对"他到底在不在这个点附近"，不直接采信。
   ★ 必须按地图分开：包点是地图属性，广场和码头不可能共用同一套坐标。
     之前这里是单一全局常量，等于强行让所有地图用广场的包点。 */
const BOMB_SITE_BY_MAP = {
  plaza : { C:{ x:0, z:0 } },
  square: { C:{ x:0, z:0 } },      // 码头对峙的 C 点坐标待定，占位与 plaza 相同
  /* 沙堡：原版 A/B 两点。中心格 22,22；A 点中心(37.2,6.2)、B 点中心(6.2,7.0)，格宽 1.6 */
  sandfort: { A:{ x:(37.2-22)*1.6, z:(6.2-22)*1.6 }, B:{ x:(6.2-22)*1.6, z:(7.0-22)*1.6 } },
};
const DEFAULT_SITE_TABLE = BOMB_SITE_BY_MAP.plaza;
function bombSitePos(room, site){
  const tbl = (room && BOMB_SITE_BY_MAP[room.map]) || DEFAULT_SITE_TABLE;
  return tbl[site] || null;
}
const BOMB_SITE_R = 6;
const NEAR_TOL = 2;                     // 网络抖动余量（米）

/* ---------- 手雷（特殊武器）权威状态 ----------
   刷新位置、在谁手上、落在哪里，全部由服务端裁决；
   客户端只负责表现（画模型/弹道/爆炸特效）和上报请求。 */
function nadeGroundAt(room, x, z, gskin, fl, knd){
  const k = (knd === 'smoke' || knd === 'flash' || knd === 'molotov') ? knd : 'frag';
  const n = { id: ++room.nadeSeq, state: 'ground', x, z, gskin: gskin || 'default', knd: k };
  room.nades.push(n);
  const msg = { type: 'grenadestate', id: n.id, state: 'ground', x, z, gskin: n.gskin, knd: k };
  /* 带抛掷参数（起点+初速）：各端先播同一段真实飞行，落地再摆成地上实体 */
  if (fl){
    msg.sx = fl.sx; msg.sy = fl.sy; msg.sz = fl.sz;
    msg.vx = fl.vx; msg.vy = fl.vy; msg.vz = fl.vz;
    /* 起点也存一份：飞行途中可以被"在线附近"接走（判定见 grenadetake） */
    n.sx = fl.sx; n.sz = fl.sz; n.t = Date.now();
  }
  broadcast(room, msg);
  return n;
}
const NADE_GROUND_SPAWN = false;        // 用户设定：任何模式都不刷新手榴弹（改回 true 即恢复）
function spawnNadeServer(room){
  if (!NADE_GROUND_SPAWN) return;       // 全局关闭：服务端不刷新手雷
  if (room.nadeOn === false) return;    // 房主关掉了手雷：不再刷新手雷
  if (room.nades.filter(n => n.state === 'ground').length >= 4) return;
  for (let i = 0; i < 24; i++){
    const a = Math.random() * Math.PI * 2, r = 9 + Math.random() * 11;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (Math.hypot(x, z) <= 8) continue;                    // 避开中心与下包点（点半径6+余量）
    let ok = true;
    for (const n of room.nades){
      if (n.state === 'ground' && Math.hypot(n.x - x, n.z - z) < 3){ ok = false; break; }
    }
    if (!ok) continue;
    room.nades.push({ id: ++room.nadeSeq, state: 'ground', x, z, gskin: 'default' });
    broadcast(room, { type: 'grenadespawn', id: room.nadeSeq, x, z, gskin: 'default' });
    return;
  }
}
function resetNades(room){
  room.nades.length = 0;
  room.nadeT = 30;
  broadcast(room, { type: 'grenadeclear' });   // 各端清掉地上模型
  /* 竞技房：地上清空，但**随身投掷物跨回合保留**（花钱买的，没扔就带进下一回合；
     死了会在死亡那一刻掉光，见 arenaDropThrowables）。这里清零会把每回合刚买的
     手雷/闪光直接吞掉，所以必须跳过。 */
  if (arenaIsRoom(room)) return;
  for (const pl of room.players.values()){
    pl.nades = 0;
    sendTo(pl, { type: 'grenadecount', count: 0 });
  }
}
/* 玩家死亡/掉线：随身投掷物原地散落，别人都能捡（按雷种各生成一个地上实体）。
   竞技房走 arenaDropThrowables（四种雷都掉），这里只处理普通房的手雷。
   ★ 竞技房必须在调用方跳过本函数，否则手雷会被掉两次。 */
function dropPlayerNades(room, v){
  if (arenaIsRoom(room)) return;
  const cnt = v.nades | 0;
  if (cnt <= 0) return;
  for (let i = 0; i < cnt; i++){
    const a = Math.random() * Math.PI * 2, rr = 0.5 + Math.random() * 0.8;
    nadeGroundAt(room, v.x + Math.cos(a) * rr, v.z + Math.sin(a) * rr);
  }
  v.nades = 0;
  sendTo(v, { type: 'grenadecount', count: 0 });
  broadcast(room, { type: 'grenadecount', id: v.id, count: 0 }, v);
}
/* 竞技房死亡掉落：手雷 / 闪光 / 烟雾 / 燃烧瓶各自散落在尸体周围，计数清零。
   捡起来的规则与商店上限一致（见 grenadetake）。 */
function arenaDropThrowables(room, v){
  let dropped = 0;
  for (const k of ARENA_NADE_KINDS){
    let n = arenaNadeCountOf(v, k);
    if (n <= 0) continue;
    n = Math.min(n, 2);                       // 一个人最多带 2 颗同种，防御性上限
    for (let i = 0; i < n; i++){
      const a = Math.random() * Math.PI * 2, rr = 0.5 + Math.random() * 0.9;
      nadeGroundAt(room, v.x + Math.cos(a) * rr, v.z + Math.sin(a) * rr,
                   'default', null, k);
    }
    arenaNadeSetOf(v, k, 0);
    sendTo(v, { type:'nadekindcount', knd:k, count:0 });
    dropped++;
  }
  if (dropped) arenaShopSend(v);
}
/* ---------- 地面枪械：G 丢出 / F 捡起（皮肤与弹药随枪走）----------
   与手雷同一套权威模式：服务端持有实体列表并广播增删，客户端只上报请求。
   皮肤过白名单（枪皮 id 未登记的一律回退 default，杜绝伪造）；
   丢弃落点照实采用客户端上报（正常跳跑/隔墙丢远都生效），反作弊由初速上限 16m/s 兜底。
   死亡不掉枪（用户设定）：只有 G 键主动丢这一条产生路径。 */
/* 槽位 → 皮肤白名单类别。5=P2000、6=格洛克18（手枪），7=AK-47（步枪）——
   漏在这里的后果是：这三把枪丢地上时皮肤被强制打回 default（不是不能丢，
   但皮肤跟着枪走这条就废了）。 */
const GUN_SLOT_CAT = { 0:'rifle', 1:'shotgun', 2:'pistol', 3:'sniper',
                       5:'pistol', 6:'pistol', 7:'rifle' };
const GUN_GROUND_CAP = 30;     // 地面实体上限：防恶意刷屏，超出时挤掉最老的
/* 点到线段距离（XZ 平面）：枪还在飞的时候人可能在出手点与落点之间，
   捡枪判定要认这条"飞行走廊"，不能只认最终落点 */
function segDistXZ(px, pz, ax, az, bx, bz){
  const vx = bx - ax, vz = bz - az;
  const len2 = vx*vx + vz*vz;
  let t = len2 > 1e-6 ? ((px-ax)*vx + (pz-az)*vz)/len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + vx*t), pz - (az + vz*t));
}
function gunGroundAt(room, x, z, wid, skin, mag, res, sx, sy, sz, y, vx, vy, vz){
  const cat = GUN_SLOT_CAT[wid] || null;
  const list = cat ? GUN_SKIN_ALLOWED[cat] : ['default'];
  const sk = (list && list.indexOf(skin) >= 0) ? skin : 'default';
  const g = { id: ++room.gunSeq, x, z, wid: wid|0, skin: sk,
              mag: Math.max(0, mag|0), res: Math.max(0, res|0) };
  /* 真实抛掷落点高度：由投掷端按地图几何算出来，可能比脚高（抛上了台沿/台阶）。
     存进来后 gunsync 才能把"台上的枪"原样补给后来的人。 */
  if (typeof y === 'number' && isFinite(y) && y > -50 && y < 300) g.y = y;
  /* 存抛出起点 + 时间：枪还在空中时，捡枪可以按"飞行走廊"判定（1.5 秒内有效） */
  if (typeof sx === 'number' && typeof sz === 'number'
      && (Math.abs(sx) > 0.01 || Math.abs(sz) > 0.01)){
    g.sx = sx; g.sz = sz; g.t = Date.now();
  }
  /* 地面枪实体必须放 groundGuns —— 绝不能再用 room.guns：
     room.guns 是「本房允许使用的武器槽白名单」（[0,1,2,3] 这种数字），
     两个概念共用一个数组时，gunsync 会把 0/1/2/3 当枪发下去，
     客户端 +g.x||0 全变 0 → 每张图中心地上凭空多一把枪（本 bug 的根因）。 */
  if (room.groundGuns.length >= GUN_GROUND_CAP) room.groundGuns.shift();
  room.groundGuns.push(g);
  const msg = { type: 'gunspawn', id: g.id, x: g.x, z: g.z, wid: g.wid,
                skin: g.skin, mag: g.mag, res: g.res };
  if (g.y != null) msg.y = g.y;
  /* 带抛出起点 → 各端播放抛掷飞行（没有起点就原地出现：gunsync 补发）。
     初速一并下发：客户端用同一个物理步进复现整条抛物线，而不是各自拟合一条弧。 */
  if (typeof sx === 'number' && typeof sz === 'number' && (Math.abs(sx) > 0.01 || Math.abs(sz) > 0.01)){
    msg.sx = sx; msg.sz = sz; msg.sy = (typeof sy === 'number' && sy > 0) ? sy : 1.2;
    if (typeof vx === 'number' && typeof vy === 'number' && typeof vz === 'number'
        && (vx || vy || vz)){ msg.vx = vx; msg.vy = vy; msg.vz = vz; }
  }
  broadcast(room, msg);
  return g;
}
function resetGuns(room){
  room.groundGuns.length = 0;
  broadcast(room, { type: 'gunclear' });   // 各端清掉地上枪模型
}
/* 武器进阶不开丢枪：等级锁枪，丢了就再也拿不回等级对应的枪。
   木板对掏不拦：两把枪只是"同时携带上限"，丢枪 / 互相给枪 / 换成第三把都允许。 */
function roomIsGunDropBlocked(room){
  return room.map === 'wpnadv';
}
/* ---- 手雷遮挡：隔墙免伤 ----
   服务端没有地图几何（地图是客户端程序化生成的），所以由客户端进房时把本图
   碰撞盒 AABB 表传上来（maplos），存 room.los。
   格式：扁平数组 [minX,minY,minZ,maxX,maxY,maxZ] × n。
   判定与客户端 nadeLosBlocked 完全一致：爆点 → 目标胸口拉一条线，
   穿过任意一个「顶面够高」的实体即视为隔墙，不结算任何伤害。
   矮掩体（箱子/栏杆，顶面不到 1m）不挡破片，用 NADE_LOS_UP 排除，
   否则蹲在矮箱后面会变成绝对免疫。 */
const NADE_LOS_UP = 0.9;
function nadeLosBlocked(boxes, x0, y0, z0, x1, y1, z1){
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  const loY = Math.min(y0, y1);
  for (let i = 0; i < boxes.length; i += 6){
    const minX = boxes[i], minY = boxes[i+1], minZ = boxes[i+2];
    const maxX = boxes[i+3], maxY = boxes[i+4], maxZ = boxes[i+5];
    if (maxY < loY + NADE_LOS_UP) continue;      // 太矮：破片从上面过去了
    let t0 = 0, t1 = 1;
    if (Math.abs(dx) < 1e-6){ if (x0 < minX || x0 > maxX) continue; }
    else {
      let a = (minX - x0) / dx, b = (maxX - x0) / dx;
      if (a > b){ const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) continue;
    }
    if (Math.abs(dy) < 1e-6){ if (y0 < minY || y0 > maxY) continue; }
    else {
      let a = (minY - y0) / dy, b = (maxY - y0) / dy;
      if (a > b){ const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) continue;
    }
    if (Math.abs(dz) < 1e-6){ if (z0 < minZ || z0 > maxZ) continue; }
    else {
      let a = (minZ - z0) / dz, b = (maxZ - z0) / dz;
      if (a > b){ const t = a; a = b; b = t; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) continue;
    }
    /* 贴住两端（站在盒顶/台阶边沿）不算被隔断，避免站在箱子上也吃不到雷 */
    if (t0 > 0.015 && t0 < 0.985) return true;
  }
  return false;
}
/* ===== 吃鸡两阶段死亡：所有伤害源共用的服务端权威入口 =====
   子弹 / 手雷 / 燃烧瓶 / 车爆 / C4 都走这里。返回 true 表示这条伤害已被接管：
   第一次血空只倒地（广播 downed），倒地期间累计 downHp，满 100 才广播 kill。
   非吃鸡房一律返回 false，原逻辑一字不改。 */
/* 倒地流血：每秒 +1，100 秒流干；救援：队友贴身长按 F 10 秒，救起 30 血。 */
const NB_BLEED_PER_SEC = 1;
const NB_REVIVE_MS = 10000;
const NB_REVIVE_DIST = 3.0;
const NB_REVIVE_HP = 30;

function neighborReviveCancel(room, target){
  if (!target || !target.rv) return;
  target.rv = null;
  broadcast(room, { type:'revivecancel', id: target.id });
}
/* 每 250ms 推进一次救援进度：距离、存活、同队、目标仍倒地，任何一条不满足就取消。 */
function neighborReviveTick(room){
  if (!room || room.rtype !== 'neighbor' || room.bombPhase !== 'play' || room.nbEnded) return;
  for (const t of room.players.values()){
    if (!t.rv) continue;
    const by = room.players.get(t.rv.by);
    let ok = !!(by && !by.dead && !by.downed && !by.offline && t.downed && !t.dead);
    if (ok && by.team && t.team && by.team !== t.team) ok = false;
    if (ok){
      const d = Math.hypot((by.x || 0) - (t.x || 0), (by.z || 0) - (t.z || 0));
      if (d > NB_REVIVE_DIST) ok = false;
    }
    if (!ok){ neighborReviveCancel(room, t); continue; }
    t.rv.ms += 250;
    if (t.rv.ms >= NB_REVIVE_MS){
      t.rv = null;
      t.downed = false; t.downHp = 0; t.hp = NB_REVIVE_HP; t.armor = 0;
      broadcast(room, { type:'revived', id: t.id, by: by.id, hp: NB_REVIVE_HP });
    } else if ((t.rv.ms % 500) === 0){
      broadcast(room, { type:'reviveprog', id: t.id, by: by.id,
                        prog: t.rv.ms / NB_REVIVE_MS });
    }
  }
}
setInterval(() => {
  for (const room of rooms.values()) neighborReviveTick(room);
}, 250);
/* 吃鸡整队淘汰 + 最后一队胜利：每次有人真死都查一遍。
   倒地不算淘汰（还能被救），全队都 dead 才算这一队出局。 */
function neighborTeamCheck(room){
  if (!room || room.rtype !== 'neighbor' || room.nbEnded) return;
  if (room.bombPhase !== 'play') return;
  const teams = new Set();
  for (const p of room.players.values()) if (p.team) teams.add(p.team);
  if (!teams.size) return;
  const alive = new Set();
  for (const p of room.players.values()) if (!p.dead && p.team) alive.add(p.team);
  const prev = room.nbAliveTeams;
  if (prev instanceof Set){
    for (const t of prev) if (!alive.has(t)) broadcast(room, { type:'nbteamout', team:t });
  }
  room.nbAliveTeams = alive;
  if (alive.size > 1) return;
  room.nbEnded = true;
  room.bombPhase = 'end';
  clearTimeout(room.bombT); clearTimeout(room.roundEndT);
  const winner = alive.size === 1 ? [...alive][0] : null;
  broadcast(room, endPhaseMsg(room, { winner, reason:'lastteam', nbwin:true }));
  console.log('[neighbor] 最后一队', winner || '平局', '房间', room.code);
}
/* 真淘汰：广播击杀、掉落手雷、查整队淘汰。枪由被淘汰端自己上报 deathdrop。 */
function neighborEliminate(room, v, kId, killerName, w, head){
  v.dead = true; v.downHp = 100; v.downed = false;
  if (v.rv){ v.rv = null; broadcast(room, { type:'revivecancel', id: v.id }); }
  v.deaths = (v.deaths || 0) + 1;
  const k = kId ? room.players.get(kId) : null;
  if (k && k !== v){ k.kills = (k.kills || 0) + 1; if (head) k.headshots = (k.headshots || 0) + 1; }
  broadcast(room, kId
    ? { type:'kill', killer:kId, victim:v.id, head:!!head, w: w || undefined }
    : { type:'kill', killer:null, killerName: killerName || w || '环境', victim:v.id, head:!!head, w: w || undefined });
  broadcastNeighborAlive(room);
  v.fireUntil = 0; v.fireDps = 0; v.fireIn = false;
  sendTo(v, { type:'burn', left:0, inFire:false });
  try { dropPlayerNades(room, v); } catch(_e){}
  neighborTeamCheck(room);
}

function neighborDamage(room, v, dmg, killerId, killerName, w, head, x, y, z){
  if (!room || room.rtype !== 'neighbor' || !v || v.dead || !(dmg > 0)) return false;
  const kId = killerId || null;
  const src = { type:'hurt', from:kId, dmg, head:!!head, fromName: killerName || undefined,
                x: (typeof x === 'number' && isFinite(x)) ? x : v.x,
                y: (typeof y === 'number' && isFinite(y)) ? y : (v.y || 0),
                z: (typeof z === 'number' && isFinite(z)) ? z : v.z };
  if (v.downed){
    /* 倒地期间再挨枪：正在救他的进度立刻作废（读条被打断） */
    if (v.rv) neighborReviveCancel(room, v);
    v.downHp = (v.downHp || 0) + dmg;
    sendTo(v, Object.assign({}, src, { hp:0, armor:v.armor, downed:1, downHp:v.downHp }));
    broadcast(room, { type:'hp', id:v.id, hp:0 });
    if (v.downHp < 100) return true;
  } else {
    v.hp = Math.max(0, v.hp - dmg);
    sendTo(v, Object.assign({}, src, { hp:v.hp, armor:v.armor, downed:0, downHp:v.downHp || 0 }));
    broadcast(room, { type:'hp', id:v.id, hp:v.hp });
    if (v.hp > 0) return true;
    v.downed = true; v.downHp = 0; v.armor = 0;   // 倒地后护甲不再吃伤害，补枪满 100 才淘汰
    broadcast(room, { type:'downed', victim:v.id, killer:kId,
      killerName: killerName || undefined, w: w || undefined, head:!!head });
    return true;
  }
  /* 倒地血量满 100：真淘汰。 */
  neighborEliminate(room, v, kId, killerName, w, head);
  return true;
}
/* 手雷爆炸：服务端权威结算，无视护甲；队友免伤，投掷者自己不豁免 */
function grenadeBoom(room, thrower, bx, by, bz, boom, knd){
  /* 回合已定：空白期不结算任何爆炸伤害（特效也不需要）。
     否则落后方复活后一颗雷就能把对方幸存者带走，下一回合人数被改写。 */
  if (arenaIsRoom(room) && room.bombWinner) return;
  /* 兼容老客户端：燃烧瓶仍按 grenadeboom(knd:'fire') 上报时，
     不要再走手雷的 8.5m/220 爆炸，改成铺火区（竞技房与吃鸡都支持）。 */
  if (knd === 'fire' && (arenaIsRoom(room) || room.rtype === 'neighbor')){
    arenaFireAdd(room, bx, by, bz, ARENA_FIRE_R, ARENA_FIRE_DUR, thrower);
    broadcast(room, { type:'grenadeblast', kind:'firezone',
                      x:bx, y:by, z:bz, r:ARENA_FIRE_R, dur:ARENA_FIRE_DUR }, thrower);
    return;
  }
  /* 爆炸表现广播给除投掷者外的所有人：投掷者本地已经放过特效，
     其他人靠这条报文看见雷炸（伤害仍由本函数权威结算，互不干扰）。
     boom：投掷者手雷皮肤的爆炸色，从客户端 grenadeboom 透传，保证别人看到同色爆炸。
     knd='fire'：燃烧瓶 —— 别人端据此额外铺一团火（火色爆炸由 boom 表现）。 */
  const blastMsg = { type:'grenadeblast', x: bx, y: by, z: bz, boom: boom || 'default' };
  if (knd === 'fire') blastMsg.knd = 'fire';
  broadcast(room, blastMsg, thrower);
  const R = 8.5, DMG = 220;   // 用户要求：最高伤害 220、范围调大
  /* 垂直作用半径：二楼甲板顶面约 4.21m，一层与二层高差 ~3.2m（含手雷出手抬高 1m）。
     旧版只用 Math.hypot(x,z) 算水平距离、完全忽略 Y，站在二楼的人会被一楼的雷满血炸到。
     这里硬性限制垂直作用距离：超过 NADE_VERT 视为不同楼层，一律不结算伤害；
     同时把 Y 差并入衰减距离，同层但被抬高（跳起/箱子）也会正常衰减。 */
  const NADE_VERT = 3.0;
  for (const v of [...room.players.values()]){
    if (v.dead || v.invincible) continue;
    if (v.shieldUntil && Date.now() < v.shieldUntil) continue;   // 复活保护期内手雷也免伤
    if (v !== thrower && thrower.team && v.team && thrower.team === v.team) continue;
    const dy = (v.y || 0) - by;
    if (Math.abs(dy) >= NADE_VERT) continue;          // 楼上 / 楼下：不在同一层，免伤
    /* 隔墙免伤：爆点 → 胸口（脚底 +1.2m）的连线被实体挡住时，破片穿不过去，
       这里一点伤害都不结算。遮挡表由客户端进房时上传（见 maplos 报文）。 */
    if (room.los && room.losMap === room.map &&
        nadeLosBlocked(room.los, bx, by, bz, v.x, (v.y || 0) + 1.2, v.z)) continue;
    const d = Math.sqrt((v.x - bx) * (v.x - bx) + (v.z - bz) * (v.z - bz) + dy * dy);
    if (d >= R) continue;
    const dmg = Math.round(DMG * (1 - d / R));
    if (dmg < 4) continue;
    if (neighborDamage(room, v, dmg, thrower.id, undefined, '手雷', false, bx, 0, bz)) continue;
    v.hp = Math.max(0, v.hp - dmg);
    sendTo(v, { type: 'hurt', from: thrower.id, dmg, head: false, hp: v.hp, armor: v.armor, x: bx, y: 0, z: bz });
    broadcast(room, { type: 'hp', id: v.id, hp: v.hp });
    if (v.hp <= 0){
      v.dead = true;
      v.deaths = (v.deaths || 0) + 1;
      arenaMarkDeath(room, v);          // 本回合死了 → 下回合不带护甲/头盔
      thrower.kills = (thrower.kills || 0) + 1;
      broadcast(room, { type: 'kill', killer: thrower.id, victim: v.id, head: false, w: '手雷' });
      dropPlayerNades(room, v);
      if ((room.gameMode || 'bomb') === 'tdm' && room.tdm && thrower.team){
        const ggOver = ggOnKill(room, thrower.team, '手雷');
        if (!ggOver){
          const t = room.tdm;
          if (thrower.team === 'A') t.a++; else if (thrower.team === 'B') t.b++;
          broadcast(room, { type: 'tdmscore', a: t.a, b: t.b, target: TDM_TARGET,
            left: Math.max(0, t.endsAt - Date.now()) });
          if (t.a >= TDM_TARGET){ tdmWin(room, 'A', 'kills'); }
          else if (t.b >= TDM_TARGET){ tdmWin(room, 'B', 'kills'); }
        }
      }
      const tA = [...room.players.values()].filter(x => x.team === 'A');
      const tB = [...room.players.values()].filter(x => x.team === 'B');
      if (tA.length && tB.length){
        const aAlive = tA.some(x => !x.dead);
        const bAlive = tB.some(x => !x.dead);
        if (!aAlive && bAlive) bombEliminate(room, 'B');
        else if (!bAlive && aAlive) bombEliminate(room, 'A');
      }
    }
  }
}

/* ===== 燃烧瓶地面火区（仅竞技）============================================
   燃烧瓶不再复用 grenadeBoom 的 8.5m / 220 爆炸：它在落点铺一片火。
   · 火区本身由客户端上报（服务端没有地图几何，无法自己算落点），
     服务端只校验房间/阶段/数值范围，并把它作为**伤害唯一权威**；
   · 站在火里：每秒 15 血；离开火区后仍按每秒 5 血继续烧 5 秒；
   · 火焰不区分敌我？——和手雷保持一致：队友免伤，投掷者自己会被烧；
   · 伤害无视护甲（和手雷/爆炸同一档），并走正常的 hurt / hp / kill 链路。 */
const ARENA_FIRE_R = 3.4;
const ARENA_FIRE_DUR = 7;
const ARENA_FIRE_IN_DPS = 15;
const ARENA_FIRE_AFTER_DPS = 5;
const ARENA_FIRE_AFTER_MS = 5000;
function arenaFireAdd(room, x, y, z, r, dur, owner){
  /* 竞技房与吃鸡都使用这一套火区（吃鸡的燃烧瓶同样要能烧人） */
  if (!arenaIsRoom(room) && !(room && room.rtype === 'neighbor')) return null;
  const rr = Math.max(1, Math.min(6, Number(r) || ARENA_FIRE_R));
  const dd = Math.max(2, Math.min(15, Number(dur) || ARENA_FIRE_DUR));
  if (!room.fires) room.fires = [];
  const f = { x:+x || 0, y:+y || 0, z:+z || 0, r:rr, until: Date.now() + dd*1000,
              owner: owner ? owner.id : null, ownerTeam: owner ? (owner.team || null) : null };
  room.fires.push(f);
  return f;
}
/* 每秒结算一次火焰伤害（挂在上面的 1s 房间 tick 里） */
function arenaFireTick(room){
  if ((!arenaIsRoom(room) && !(room && room.rtype === 'neighbor'))
      || room.bombPhase !== 'play' || room.bombWinner) return;
  const now = Date.now();
  if (!room.fires) room.fires = [];
  if (room.fires.length) room.fires = room.fires.filter(f => f.until > now);
  for (const v of [...room.players.values()]){
    if (!v || v.dead){ if (v) v.fireUntil = 0; continue; }
    if (v.shieldUntil && now < v.shieldUntil) continue;
    let zone = null;
    for (const f of room.fires){
      if (Math.abs((v.y || 0) - f.y) > 2.5) continue;
      if (Math.hypot((v.x || 0) - f.x, (v.z || 0) - f.z) <= f.r){ zone = f; break; }
    }
    const wasIn = !!v.fireIn;
    v.fireIn = !!zone;
    if (zone){
      v.fireUntil = now + ARENA_FIRE_AFTER_MS;
      v.fireDps   = ARENA_FIRE_IN_DPS;
      v.fireOwner = zone.owner;
    } else if (wasIn){
      /* 刚离开火区：从这一刻重新给满 5 秒余烬 */
      v.fireUntil = now + ARENA_FIRE_AFTER_MS;
      v.fireDps   = ARENA_FIRE_AFTER_DPS;
    } else if (v.fireUntil && now < v.fireUntil){
      v.fireDps = ARENA_FIRE_AFTER_DPS;
    } else {
      v.fireUntil = 0; v.fireDps = 0; v.fireOwner = null; v.fireIn = false;
      continue;
    }
    const owner = (v.fireOwner != null) ? room.players.get(v.fireOwner) : null;
    /* 队友免伤（与手雷一致）；自己站在自己的火里照样烧 */
    if (v !== owner && owner && owner.team && v.team && owner.team === v.team){
      sendTo(v, { type:'burn', left: Math.max(0, v.fireUntil - now), inFire: !!zone });
      continue;
    }
    const dmg = v.fireDps | 0;
    if (dmg <= 0) continue;
    if (neighborDamage(room, v, dmg, v.fireOwner, undefined, '燃烧瓶', false, v.x, v.y || 0, v.z)){
      if (!v.dead) sendTo(v, { type:'burn', left: Math.max(0, v.fireUntil - now), inFire: !!zone });
      continue;
    }
    v.hp = Math.max(0, v.hp - dmg);
    sendTo(v, { type:'hurt', from: v.fireOwner, dmg, head:false, hp:v.hp, armor:v.armor,
                x: v.x, y: v.y, z: v.z, w:'燃烧瓶' });
    sendTo(v, { type:'burn', left: Math.max(0, v.fireUntil - now), inFire: !!zone });
    broadcast(room, { type:'hp', id:v.id, hp:v.hp });
    if (v.hp <= 0){
      v.dead = true; v.deaths = (v.deaths || 0) + 1;
      v.fireUntil = 0; v.fireDps = 0; v.fireIn = false;
      sendTo(v, { type:'burn', left:0, inFire:false });
      arenaMarkDeath(room, v);
      if (owner && owner !== v) owner.kills = (owner.kills || 0) + 1;
      broadcast(room, { type:'kill', killer:(owner && owner !== v) ? owner.id : null,
                        victim:v.id, head:false, w:'燃烧瓶' });
      dropPlayerNades(room, v);
      const tA = [...room.players.values()].filter(x => x.team === 'A');
      const tB = [...room.players.values()].filter(x => x.team === 'B');
      if (tA.length && tB.length){
        const aAlive = tA.some(x => !x.dead);
        const bAlive = tB.some(x => !x.dead);
        if (!aAlive && bAlive) bombEliminate(room, 'B');
        else if (!bAlive && aAlive) bombEliminate(room, 'A');
      }
    }
  }
}

/* 车辆爆炸：车血量归零时由服务端权威结算一次近距离伤害。
   爆炸不认护甲（和手雷同一档），也不做队友免伤 —— 娱乐场没有分队，
   站在车边（包括车里的两个人）都会被炸；距离越近伤害越高，贴脸必死。 */
const CAR_BOOM_R   = 7.5;    // 爆炸半径（米）
const CAR_BOOM_DMG = 260;    // 圆心最高伤害（无视护甲，足以直接带走满血满甲）
const CAR_BOOM_VERT = 3.0;   // 垂直作用范围：楼上/楼下不结算
/* ================= 飞机（初级权威） =================
   飞机仍然是"驾驶者客户端模拟"，但状态归服务端记：
   最后一个通过校验的 planepos 就是权威位姿；谁在开、血量、是否已炸也都在 room 上。
   中途进房的人拿到这份状态后直接摆到飞机真正所在的位置，
   不会在停机位再"生成"一架属于自己的飞机。 */
const PLANE_HOME = { x: 0, y: 7.75, z: 46 };
function planeStateMsg(room){
  const hp = (room.planeHp == null) ? 2000 : room.planeHp;
  const props = (room.planeProps || [300, 300, 300, 300]).slice(0, 4);
  let pilot = room.planePilot;
  if (pilot && !room.players.get(pilot)) pilot = null;   // 驾驶者已经不在房里：当作没人开
  return {
    type: 'planestate',
    x: (room.planeX == null ? PLANE_HOME.x : room.planeX),
    y: (room.planeY == null ? PLANE_HOME.y : room.planeY),
    z: (room.planeZ == null ? PLANE_HOME.z : room.planeZ),
    yaw: room.planeYaw || 0,
    pitch: room.planePitch || 0,
    roll: room.planeRoll || 0,
    pilot: pilot || 0,
    dead: room.planeDead ? 1 : 0,
    hp: hp,
    props: props
  };
}

/* 按"上机顺序"给每个玩家发驾驶权：me=1 只发给真正坐在驾驶位上的那个人。
   驾驶者退出时由队列里的下一位自动接手，不需要任何弹窗提示。 */
function sendPlanePilotAll(room){
  const pid = room.planePilot;
  for (const v of room.players.values()){
    const me = (pid && String(pid) === String(v.id)) ? 1 : 0;
    sendTo(v, { type:'planepilot', id: pid || 0, me });
  }
}
/* 从乘员队列里移除某个玩家（数字/字符串 id 都能比） */
function planeRiderDrop(room, id){
  if (!Array.isArray(room.planeRiders)) { room.planeRiders = []; return; }
  room.planeRiders = room.planeRiders.filter(v => String(v) !== String(id));
}
/* 重选驾驶者：乘员队列里还留在房间的第一个人接手；没人就空着 */
function planePromote(room){
  if (!Array.isArray(room.planeRiders)) room.planeRiders = [];
  room.planeRiders = room.planeRiders.filter(id => room.players.get(id));
  room.planePilot = room.planeRiders[0] || null;
  return room.planePilot;
}

function carBoom(room, bx, by, bz, killerId){
  if (!room || room.bombPhase !== 'play') return;
  for (const v of [...room.players.values()]){
    if (!v || v.dead || v.invincible) continue;
    if (v.shieldUntil && Date.now() < v.shieldUntil) continue;   // 复活保护期内免伤
    const dy = (v.y || 0) - by;
    if (Math.abs(dy) >= CAR_BOOM_VERT) continue;
    const d = Math.sqrt((v.x - bx) * (v.x - bx) + (v.z - bz) * (v.z - bz) + dy * dy);
    if (d >= CAR_BOOM_R) continue;
    const dmg = Math.round(CAR_BOOM_DMG * (1 - d / CAR_BOOM_R));
    if (dmg < 4) continue;
    if (neighborDamage(room, v, dmg, killerId, undefined, '车辆爆炸', false, bx, by, bz)) continue;
    v.hp = Math.max(0, v.hp - dmg);
    sendTo(v, { type:'hurt', from:null, dmg, head:false, hp:v.hp, armor:v.armor,
                x:bx, y:by, z:bz });
    broadcast(room, { type:'hp', id:v.id, hp:v.hp });
    if (v.hp <= 0){
      v.dead = true;
      v.deaths = (v.deaths || 0) + 1;
      arenaMarkDeath(room, v);          // 本回合死了 → 下回合不带护甲/头盔
      /* 有人把车打爆 → 击杀记在这个人名下（播报「A 使用 车辆爆炸 淘汰了 某某」）；
         找不到肇事者时才退回环境击杀。 */
      const k = killerId ? room.players.get(killerId) : null;
      if (k) k.kills = (k.kills || 0) + 1;
      broadcast(room, killerId
        ? { type:'kill', killer:killerId, victim:v.id, head:false, w:'车辆爆炸' }
        : { type:'kill', killer:null, killerName:'车辆爆炸', victim:v.id, head:false, w:'车辆爆炸' });
      dropPlayerNades(room, v);
    }
  }
}

function bombPayload(room, act){
  const b = room.bomb || {};
  const pack = (x) => ({
    state: x.state || 'idle',
    holder: x.holder || null,
    holderTeam: x.holderTeam || null,
    site: x.site || null,
    plantTeam: x.plantTeam || null,
    x: x.x || 0, y: x.y || 0, z: x.z || 0,
    winner: x.winner || null,
    reason: x.reason || null,
    fuseLeft: (x.state === 'planted') ? Math.max(0, Math.ceil((x.fuseAt - Date.now()) / 1000)) : 0
  });
  return {
    type:'bomb', act: act || 'sync',
    A: pack(b.A || {}),
    B: pack(b.B || {}),
    winner: room.bombWinner || null,
    reason: room.bombReason || null,
    /* 回合赛况：回合结果横幅与顶部条要显示"第几回合 / 比分 / 是否整场结束" */
    round: room.bombMatch ? room.bombMatch.round : 1,
    roundTotal: room.bombMatch ? room.bombMatch.total : BOMB_ROUNDS_TOTAL,
    scoreA: room.bombMatch ? room.bombMatch.a : 0,
    scoreB: room.bombMatch ? room.bombMatch.b : 0,
    needWins: room.bombMatch ? room.bombMatch.need : BOMB_ROUNDS_WIN,
    matchOver: !!(room.bombMatch && room.bombMatch.over),
    matchWinner: (room.bombMatch && room.bombMatch.over)
      ? ((room.bombMatch.a > room.bombMatch.b) ? 'A' : (room.bombMatch.b > room.bombMatch.a ? 'B' : null))
      : null
  };
}
/* extra 用来告诉客户端"这次事件发生在哪一枚包上"（slot:'A'|'B'）。
   没有它，客户端只能拿全局 act 去套自己队的槽，敌方掉包会被误报成我方掉包。 */
function bombBroadcast(room, act, extra){ broadcast(room, Object.assign(bombPayload(room, act), extra || {})); }
function bombClearFuse(room){
  if (room.bomb) for (const t of ['A','B']){
    const b = room.bomb[t];
    if (b && b.fuseTimer){ clearTimeout(b.fuseTimer); b.fuseTimer = null; }
  }
  if (room.bombFuseT){ clearTimeout(room.bombFuseT); room.bombFuseT = null; }
}
/* 一回合分出胜负后的推进：
   · 整场还没结束 → 直接开下一回合（不重新选队，只复活/清场/短暂备战）；
   · 已经三胜（或打满 5 回合）→ 广播整场结果，横幅看完再开新一场（重新选队）。
   ROUND_NEXT_MS / MATCH_NEXT_MS / ROUND_PREP_MS 想改节奏就改这三个常量。 */
const ROUND_NEXT_MS  = 6000;    // 回合结果横幅停留 → 下一回合备战
const MATCH_NEXT_MS  = 9000;    // 整场结果横幅停留 → 开新一场
const ROUND_PREP_MS  = 5000;    // 回合间备战：复活、回出生点，期间不能下包
/* 整场打完（分出胜方）后：先亮出胜方横幅，再等这么久把全员送回大厅。
   这段时间里玩家可以自己刷新/退出；不刷新的到点由服务端统一送回大厅 ——
   以前是把房间翻回 lobby 就撒手不管，人还留在房里、人满不开局，
   客户端就永远停在「匹配中 n/n」上（顶部还挂着上一局的比分）。 */
const MATCH_BACK_MS  = 10000;

/* 记一回合胜负：赢家 +1 分并判断整场是否已分胜负。
   必须在广播回合结果之前调用，否则广播里的比分还是旧的。 */
function bombScoreRound(room, team){
  const bm = room.bombMatch;
  if (!bm || bm.over) return;
  /* 每回合只记一次分：引爆/拆包/团灭理论上互斥，但任何一个漏网的二次结算
     都会给同一回合多算一分，所以这里再加一道硬守卫（bombReset 时清零）。 */
  if (bm.scored) return;
  bm.scored = true;
  if (team === 'A') bm.a++;
  else if (team === 'B') bm.b++;
  /* 竞技房回合经济：胜方全队 +3000、负方 +2000。这里是全场唯一"记一次回合胜负"
     的入口（上面 scored 守卫保证每回合只走一次），所以发钱不会重复。
     钱只推给本人，不广播：对手不该知道你有多少钱。 */
  if (arenaIsRoom(room)){
    for (const pl of room.players.values()){
      if (!pl.team) continue;
      arenaAddMoney(pl, pl.team === team ? ARENA_MONEY.win : ARENA_MONEY.lose);
    }
    /* 回合结果已定 → 到下一回合开始前是"空白期"：所有人无敌。
       不这么做的话，落后方可以在倒计时里复活后反杀对方幸存者，
       下一次开局人数/状态就被改写，甚至重复触发回合结算。
       直接复用 shieldUntil：hit / 手雷 / C4 / 燃烧瓶全部会读它。 */
    const shieldUntil = Date.now() + ROUND_NEXT_MS + 1000;
    for (const pl of room.players.values()){
      pl.shieldUntil = Math.max(pl.shieldUntil || 0, shieldUntil);
    }
  }
  if (bm.a >= bm.need || bm.b >= bm.need || (bm.a + bm.b) >= bm.total){
    bm.over = true;
    console.log('[bomb] 整场结束，比分', bm.a + ':' + bm.b, '房间', room.code);
  }
}

/* 回合之间：队伍保持不变，只做复活补满 + 清包清雷 + 备战倒计时。 */
function startNextBombRound(room){
  const bm = room.bombMatch;
  if (!bm || bm.over){ startBomb(room); return; }   // 兜底：整场已结束就该走新一场
  bm.round = Math.min(bm.round + 1, bm.total);
  clearTimeout(room.bombT);
  /* 中场换边（第 6 局）：双方经济与枪械全部清零重置 —— 不管之前攒了多少钱、
     买了什么枪，统统回到开局默认（1000 块 + 出生手枪）。等价于一场新比赛的开局负载，
     但队伍归属不变。resetGuns 在下面会把地上的枪也一并清掉，所以"全部回收"是彻底的。 */
  const swapReset = arenaIsRoom(room) && bm.round === ARENA_SWAP_ROUND;
  if (swapReset){
    for (const pl of room.players.values()) arenaResetLoadout(pl);
  }
  for (const pl of room.players.values()){
    pl.dead = false; pl.downHp = 0; pl.downed = false; pl.hp = 100;
    if (arenaIsRoom(room)){ arenaRoundStartArmor(pl); arenaShopSend(pl); }   // 装备状态变了，推一包权威快照
    else pl.armor = 50;
    /* 每回合开始必须把血量回满并广播给**所有人**：
       旧版只在"上一回合死过"时补发 hp，活着但残血进下一回合的玩家
       服务端已经是 100、客户端还停在残血，HUD 和实际受击完全对不上。 */
    broadcast(room, { type:'hp', id: pl.id, hp: pl.hp, armor: pl.armor|0, helmet: pl.helmet?1:0 });
  }
  bombReset(room);
  resetNades(room);
  resetGuns(room);
  room.bombPhase = 'lock';
  /* 备战时长用 lockMsOf 统一取：竞技普通回合 10 秒、中场换边回合 15 秒（前 5 秒换边展示 + 后 10 秒买枪）、
     普通爆破 5 秒。teamLockEnd / 购买窗口 / 开打定时器三处必须一致，否则会出现"定格早结束但买枪窗口还开着"。 */
  const prepMs = lockMsOf(room);
  room.teamLockEnd = Date.now() + prepMs;
  arenaSetBuyWindow(room);                 // 这一回合的 10 秒购买窗口，从回合起点重新算
  /* 回合开始：给死亡掉枪后没手枪的人补发（活着的已有手枪不动） */
  arenaIssuePistols(room);
  sendTeams(room);
  broadcast(room, bombPhaseMsg(room, 'lock', { lockEnd: room.teamLockEnd, lockLeft: prepMs }));
  room.bombT = setTimeout(() => beginPlay(room), prepMs);
  console.log('[bomb] 第', bm.round, '回合备战，房间', room.code, '比分', bm.a + ':' + bm.b);
}

function bombScheduleNext(room){
  clearTimeout(room.roundEndT);
  const bm = room.bombMatch;
  const over = !!(bm && bm.over);
  room.roundEndT = setTimeout(() => {
    if (!room.players.size) return;
    if (room.bombPhase !== 'play') return;      // 已经重开或回大厅了
    if (!over){ startNextBombRound(room); return; }
    /* 整场结束：阶段推到 end 并广播最终比分，横幅看完再回大厅 */
    room.bombPhase = 'end';
    broadcast(room, endPhaseMsg(room, {
      reason:'match', matchOver:true,
      winner: bm.a > bm.b ? 'A' : (bm.b > bm.a ? 'B' : null),
      scoreA: bm.a, scoreB: bm.b, round: bm.round, roundTotal: bm.total }));
    console.log('[bomb] 整场结算，胜方', bm.a > bm.b ? 'A' : 'B', '比分', bm.a + ':' + bm.b, '房间', room.code);
    /* 不再服务端自动回大厅：同上，由客户端「再来一局 / 返回大厅」按钮驱动。 */
    clearTimeout(room.roundEndT);
  }, ROUND_NEXT_MS);
}
function mkBomb(team){ return { state:'idle', holder:null, holderTeam:team, site:null, plantTeam:null,
                x:0, y:0, z:0, fuseAt:0, fuseTimer:null, winner:null, reason:null }; }

function bombReset(room){
  bombClearFuse(room);
  clearTimeout(room.roundEndT); room.roundEndT = null;
  room.bomb = { A: mkBomb('A'), B: mkBomb('B') };
  room.bombWinner = null; room.bombReason = null;
  /* 燃烧瓶火区只属于当前回合：换回合/换局立刻清掉，灼烧状态也一并复位 */
  room.fires = [];
  for (const pl of room.players.values()){
    pl.fireUntil = 0; pl.fireDps = 0; pl.fireOwner = null; pl.fireIn = false;
  }
  if (room.bombMatch) room.bombMatch.scored = false;   // 新回合：允许再记一次分
  bombBroadcast(room, 'reset');
}
/* 开局给包：所有已编队玩家中随机一人（任意一队均可持包） */
function bombAssign(room){
  bombClearFuse(room);
  room.bomb = { A: mkBomb('A'), B: mkBomb('B') };
  room.bombWinner = null; room.bombReason = null;
  /* A、B 两队各随机抽一名已编队成员持有本国炸弹 */
  for (const team of ['A', 'B']){
    const members = [...room.players.values()].filter(p => p.team === team);
    if (members.length){
      const p = members[(Math.random() * members.length) | 0];
      room.bomb[team].state = 'carried';
      room.bomb[team].holder = p.id;
      room.bomb[team].holderTeam = team;
    }
  }
  bombBroadcast(room, 'assign');
}
/* 掉包：任何原因（主动丢 / 被打死）都走这里。
   广播里带上 slot（哪一枚包掉的）和 dropTeam（掉落方队伍），
   客户端据此把"已掉落"只提示给掉落方，不再误报给打死他的人。 */
function bombDropAt(room, id, x, y, z){
  for (const team of ['A', 'B']){
    const b = room.bomb[team];
    if (b && b.state === 'carried' && b.holder === id){
      const owner = room.players.get(id);
      const dropTeam = (owner && owner.team) || b.holderTeam || null;
      b.state = 'ground';
      b.holder = null; b.holderTeam = null;
      b.x = +x || 0; b.y = +y || 0; b.z = +z || 0;
      bombBroadcast(room, 'drop', { slot: team, dropTeam });
      return true;
    }
  }
  return false;
}
/* 捡包：炸弹是公共道具，不分队伍、不分是谁，谁走到旁边谁就能捡。
   唯一的物理限制是"手上已经有一枚就不再捡第二枚"。 */
function bombTake(room, p){
  if (!p.team || p.dead) return;             // 没编队/死了不给捡
  /* 已经持有一枚：不再捡第二枚（一个人同时抱两枚 C4 说不通） */
  for (const t of ['A','B']){
    const h = room.bomb[t];
    if (h && h.state === 'carried' && h.holder === p.id) return;
  }
  /* 竞技房：包只属于攻方 —— 防守方不能捡（更不能拿去引爆），只看攻方那枚 */
  if (arenaIsRoom(room)){
    const atk = arenaAttackTeam(room);
    if (p.team !== atk) return;
    const b = room.bomb[atk];
    if (!b || b.state !== 'ground') return;
    if (Math.hypot(p.x - b.x, p.z - b.z) > 6) return;
    b.state = 'carried'; b.holder = p.id; b.holderTeam = atk;
    bombBroadcast(room, 'take', { slot: atk });
    return;
  }
  /* 找脚边最近的一枚落包（两枚都算，不区分归属） */
  let slot = null, bestD = Infinity;
  for (const t of ['A','B']){
    const b = room.bomb[t];
    if (!b || b.state !== 'ground') continue;
    const d = Math.hypot(p.x - b.x, p.z - b.z);
    /* 必须真的走到包旁边（客户端 3m 判定只是表现，这里留点网络余量） */
    if (d <= 6 && d < bestD){ bestD = d; slot = t; }
  }
  if (!slot) return;
  const b = room.bomb[slot];
  b.state = 'carried'; b.holder = p.id; b.holderTeam = p.team;
  bombBroadcast(room, 'take', { slot });
}
function bombPlant(room, p, site, x, y, z){
  if (!p.team || p.dead) return;
  if (p.team !== 'A' && p.team !== 'B') return;
  /* 本回合已经分出胜负（等下一回合备战的几秒里）：不允许再下包，
     否则会冒出第二条 planted 广播，客户端顶部条和倒计时都会错乱 */
  if (room.bombWinner) return;
  /* 竞技房：只有攻方能下包（包本来就在攻方手里，这里是权威兜底） */
  if (arenaIsRoom(room) && p.team !== arenaAttackTeam(room)) return;
  /* 下包下的是"自己手上那枚"：包不再绑队伍，可能捡了对面的包，
     所以不能按 p.team 去取槽位。 */
  let slot = null;
  for (const t of ['A','B']){
    const h = room.bomb[t];
    if (h && h.state === 'carried' && h.holder === p.id){ slot = t; break; }
  }
  if (!slot) return;
  const b = room.bomb[slot];
  const sp = bombSitePos(room, site);
  if (!sp) return;
  /* 人在不在包点里，以服务端记录的坐标为准（客户端那边只是长按进度条） */
  if (Math.hypot(p.x - sp.x, p.z - sp.z) > BOMB_SITE_R + NEAR_TOL) return;
  b.state = 'planted'; b.holder = null; b.holderTeam = null;
  b.plantTeam = p.team; b.site = site;
  b.x = sp.x; b.y = 0; b.z = sp.z;             // 落点强制吸到包点中心
  b.fuseAt = Date.now() + BOMB_FUSE_SEC * 1000;
  /* 竞技房：包一落地，2 分钟回合倒计时作废 —— 顶部的表换成 40 秒引信（服务端权威） */
  if (arenaIsRoom(room)) room.roundEndsAt = 0;
  b.winner = null; b.reason = null;
  const team = p.team;
  const slotName = slot;                        // 引信挂回同一枚槽，不能用队伍名代替
  /* 每包独立引信：只重置这枚包的计时器，不打断另一枚 */
  clearTimeout(b.fuseTimer);
  b.fuseTimer = setTimeout(() => {
    const bb = room.bomb[slotName];
    if (!bb || bb.state !== 'planted') return;
    bombClearFuse(room);                       // 取消另一枚包的引信，避免二次结算
    bb.state = 'exploded';
    bb.winner = team;                          // 谁下的包炸了，谁胜
    bb.reason = 'explode';
    room.bombWinner = team; room.bombReason = 'explode';
    /* C4 引爆：对附近的人按距离结算伤害（服务端权威），全场都要有震屏 ——
       由 explode 广播触发客户端特效，这里只管扣血与击杀记账。 */
    c4Explosion(room, bb.x, bb.y || 0, bb.z, team);
    bombScoreRound(room, team);                // 本回合结果记入赛况（必须在广播之前）
    bombBroadcast(room, 'explode', { slot: slotName });
    console.log('[bomb] 引爆，胜方', team, '房间', room.code);
    bombScheduleNext(room);
  }, BOMB_FUSE_SEC * 1000);
  bombBroadcast(room, 'planted', { slot: slotName });
  console.log('[bomb] 下包', p.name, site, '槽' + slotName, '房间', room.code);
}
/* ===== C4 引爆伤害（服务端权威）==========================================
   旧版引爆只切阶段不扣血，炸弹"炸了但人没事"。现在按距离结算：
   半径 18m、圆心 350、垂直作用 6m（楼上的免伤），隔墙由遮挡表拦。
   killerTeam：击杀记账给下包方（w='C4'，播报里能看到是被炸弹炸死的）。 */
function c4Explosion(room, bx, by, bz, killerTeam){
  const R = 18, DMG = 350, VERT = 6;
  const kt = (killerTeam === 'A' || killerTeam === 'B') ? killerTeam : null;
  for (const v of [...room.players.values()]){
    if (v.dead || v.invincible) continue;
    if (v.shieldUntil && Date.now() < v.shieldUntil) continue;   // 开局无敌 5 秒内免伤
    const dy = (v.y || 0) - by;
    if (Math.abs(dy) >= VERT) continue;
    if (room.los && room.losMap === room.map &&
        nadeLosBlocked(room.los, bx, by, bz, v.x, (v.y || 0) + 1.2, v.z)) continue;
    const d = Math.sqrt((v.x - bx) * (v.x - bx) + (v.z - bz) * (v.z - bz) + dy * dy);
    if (d >= R) continue;
    const dmg = Math.round(DMG * (1 - d / R));
    if (dmg < 4) continue;
    if (neighborDamage(room, v, dmg, null, 'C4', 'C4', false, bx, by, bz)) continue;
    v.hp = Math.max(0, v.hp - dmg);
    sendTo(v, { type:'hurt', from:null, dmg, head:false, hp:v.hp, armor:v.armor,
                fromName:'C4', x:bx, y:by, z:bz });
    broadcast(room, { type:'hp', id:v.id, hp:v.hp });
    if (v.hp <= 0){
      v.dead = true;
      v.deaths = (v.deaths || 0) + 1;
      arenaMarkDeath(room, v);          // 本回合死了 → 下回合不带护甲/头盔
      broadcast(room, { type:'kill', killer:null, victim:v.id, head:false, w:'C4' });
      dropPlayerNades(room, v);
    }
  }
  /* C4 炸死的人也可能恰好改变团灭格局：炸完补一次判定（有结果就跳过） */
  if (!room.bombWinner){
    const tA = [...room.players.values()].filter(x => x.team === 'A');
    const tB = [...room.players.values()].filter(x => x.team === 'B');
    if (tA.length && tB.length){
      const aAlive = tA.some(x => !x.dead);
      const bAlive = tB.some(x => !x.dead);
      if (!aAlive && bAlive) bombEliminate(room, 'B');
      else if (!bAlive && aAlive) bombEliminate(room, 'A');
    }
  }
}
/* 团灭：一方全灭，另一方直接胜 */
function bombEliminate(room, team){
  if (!room.bomb) return;
  /* 竞技房是**一条命**的回合制：一队全灭，另一队立刻拿下这一回合，
     不需要等包炸 / 拆包 / 2 分钟超时。RESPAWN_MODE 只对娱乐房间生效。 */
  if (RESPAWN_MODE && !arenaIsRoom(room)) return;
  /* 已经有结果了（任一包引爆/拆包/团灭）就不再重复结算 */
  const done = ['A','B'].some(t => { const b = room.bomb[t]; return b && (b.state === 'exploded' || b.state === 'defused' || b.state === 'ended'); });
  if (done || room.bombWinner) return;
  for (const t of ['A','B']) room.bomb[t].state = 'ended';
  room.bombWinner = team;
  room.bombReason = 'eliminate';
  bombClearFuse(room);
  bombScoreRound(room, team);                  // 本回合结果记入赛况（必须在广播之前）
  bombBroadcast(room, 'eliminate');
  console.log('[bomb] 团灭，胜方', team, '房间', room.code);
  bombScheduleNext(room);
}
function bombDefuse(room, p){
  if (!p.team || p.dead) return;
  /* 本回合已经有结果了（比如某枚包先炸了）：不能再拆出一个第二结果，
     否则同一回合会给两队各记一分。 */
  if (room.bombWinner) return;
  /* 拆包：找一枚"对方下的、已经安放"的包。包不再绑队伍，
     所以判定看 plantTeam 而不是槽位；多枚可拆时取最近的那枚。 */
  let slot = null, bestD = Infinity;
  for (const t of ['A','B']){
    const b = room.bomb[t];
    if (!b || b.state !== 'planted') continue;
    if (b.plantTeam && b.plantTeam === p.team) continue;   // 自家下的包不拆
    /* 拆包也必须真的站在炸弹旁边（客户端 3 秒读条只是表现，判定在服务端） */
    const d = Math.hypot(p.x - b.x, p.z - b.z);
    if (d <= BOMB_SITE_R + NEAR_TOL && d < bestD){ bestD = d; slot = t; }
  }
  if (!slot) return;
  const b = room.bomb[slot];
  b.state = 'defused';
  b.winner = p.team;                            // 拆掉对方的包，本方胜
  b.reason = 'defuse';
  room.bombWinner = p.team; room.bombReason = 'defuse';
  bombClearFuse(room);
  bombScoreRound(room, p.team);                // 本回合结果记入赛况（必须在广播之前）
  bombBroadcast(room, 'defused', { slot });
  console.log('[bomb] 拆包', p.name, '胜方', p.team, '房间', room.code);
  bombScheduleNext(room);
}

/* 关掉 Nagle：默认算法会把小包攒一会儿再发（最多 ~40ms，叠加延迟 ACK 能到 200ms+），
   对 15Hz 的位置同步来说是纯延迟。关掉后每个 state 立即出网。 */
server.on('connection', (sock) => { try { sock.setNoDelay(true); } catch (_e) {} });

const wss = new WebSocketServer({ server, path: '/ws' });

/* ---------- 封禁管理（开发者面板：禁止别人玩某玩法/某地图） ----------
   key = '模式:地图'，例如 'bomb:square'（爆破·码头对峙）、'planks:planks'（木板对掏整个模式）。
   与 'refresh' 一样信任客户端管理员（面板有口令保护），服务端不做二次鉴权。
   生效链条：管理员点面板 → devban 报文 → 这里改表 + 全网广播 bans
   → 所有客户端立即拦截入口；同时正在玩该玩法+地图的普通房间被当场解散，
   房里的人（管理员自己除外）收到 banclose 退回主界面。 */
const MAP_BANS = new Set();
const BAN_KEY_RE = /^(training|tdm|bomb|planks|wpnadv|custom|arcade|neighbor|sandfort):(plaza|square|planks|wpnadv|arcade|neighbor|sandfort)$/;
function bansList(){ return [...MAP_BANS]; }
function broadcastBans(){
  const msg = JSON.stringify({ type:'bans', list: bansList() });
  for (const c of wss.clients){
    if (c.readyState === 1){ try { c.send(msg); } catch (e) {} }
  }
}
/* 封禁立即生效：把正在玩该 玩法+地图 的普通房间解散。
   自建房(custom)不归封禁管；training 离线没有服务端房间，无需处理。 */
function disbandBannedRooms(key, admin){
  const ci = key.indexOf(':');
  const bMode = key.slice(0, ci), bMap = key.slice(ci + 1);
  const kickMsg = JSON.stringify({ type:'banclose', key });
  for (const room of [...rooms.values()]){
    const rt = room.rtype || 'normal';
    const rm = room.map || 'plaza';
    /* 自建房只归 custom:* 锁管；其余锁只管普通房间。
       木板对掏房间 gameMode 被强制为 tdm，按 map==='planks' 识别即可 */
    let hit;
    if (bMode === 'custom')      hit = rt === 'custom' && rm === bMap;
    else if (bMode === 'planks' || bMode === 'wpnadv') hit = rt !== 'custom' && rm === bMode;
    else                         hit = rt !== 'custom' && rm === bMap && (room.gameMode || 'bomb') === bMode;
    if (!hit) continue;
    for (const pl of [...room.players.values()]){
      if (admin && pl.id === admin.id) continue;     // 设置封禁的管理员自己不被请出
      room.players.delete(pl.id);
      releaseCar(room, pl.id);
      pl.room = null;
      if (pl.ws && pl.ws.readyState === 1){ try { pl.ws.send(kickMsg); } catch (e) {} }
    }
    console.log('[ban] 房间', room.code, '因封禁', key, '已解散');
    if (room.players.size === 0){
      flushSpecsIfRoomEmpty(room);   // 房间散了，观战者也送回大厅
      room.matchRunning = false;
      clearTimeout(room.settleT); clearTimeout(room.nextT);
      room.bombPhase = 'lobby'; clearTimeout(room.bombT); clearTimeout(room.roundEndT);
      bombClearFuse(room);
      rooms.delete(room.code);
      console.log('[ban] 房间', room.code, '已空，回收');
    } else {
      /* 只剩管理员一人时同步一次房间状态，别让面板显示幽灵成员 */
      broadcast(room, { type:'players', players: playerList(room) });
      sendRoomInfo(room);
    }
  }
}

wss.on('connection', (ws, req) => {
  /* let：掉线重连时要"接管"房间里原实体的 id，让其他人的远端列表无感 */
  let id = makeId();
  /* 连接来源 IP：只用于「在线人数」去重（同一台机器开对局连接 + 控制连接 + 页面轮询
     时不要把一个人算成三个人），不参与任何鉴权。 */
  try { ws._ip = accClientIp(req); } catch (_e) { ws._ip = ''; }
  /* 连接健康标记：浏览器会自动回协议层 pong，下面 5 秒一次的扫描据此判断
     这条连接是不是已经"能发不能收"的半开状态（跨境链路很常见）。
     不处理的话，僵尸连接会一直占着 1V1/2V2 的房间名额，重连的人被"房间已满"挡在外面。 */
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const p = { id, name: '玩家', hue: randHue(), color: '#7ee081', x: 0, y: 0, z: 24, yaw: 0, pitch: 0, weapon: 0, flags: 0, ws, skin: 'default', gunSkins: cleanGunSkins(null),
              kills: 0, headshots: 0, shots: 0, hits: 0, slot: 0, hp: 100, armor: 50, dead: false, room: null,
              downed: false, downHp: 0,   /* 吃鸡两阶段死亡：倒地状态 + 倒地期间累计伤害（满100真淘汰） */
              nades: 0, smokes: 0, flashes: 0, molotovs: 0,
              team: null, joinSeq: 0, teamSeq: 0 };
  ws.on('message', (raw) => {
    /* 入口流量也计入带宽占用：只统计出口的话，自己一个人对局时（没有别的接收者）
       出口是 0，数字永远是 0%，看起来就像统计坏了。 */
    SERVER_STAT.bwBytes += (typeof raw === 'string' ? raw.length : (raw && raw.byteLength) || 0) + 6;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    /* 观战者只收世界状态，不上报任何东西：state / ps / hit / bomb 这些报文
       在这里一刀切掉，否则观战端会把自己的位置当成参战者发进房间广播。 */
    if (p.spec && m.type !== 'hello' && m.type !== 'chat' && m.type !== 'leave') return;
    /* 大厅私聊：只允许 social 连接发，且必须是双向好友；服务端补 from，不信客户端 */
    if (m.type === 'dm'){
      if (!p.social || !p.seat) return;
      const to = parseInt(m.to, 10);
      if (!Number.isInteger(to) || to < 1 || to > ROSTER_MAX_SEAT) return;
      if (!socialIsFriend(p.seat, to)) return;
      if (!socialValidCipher(m.cipher, 4096)) return;
      const msg = { id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8),
                    from: p.seat, to: to, kind: 'text', cipher: m.cipher, t: Date.now() };
      SOCIAL.messages.push(msg);
      if (SOCIAL.messages.length > SOCIAL_MSG_KEEP)
        SOCIAL.messages.splice(0, SOCIAL.messages.length - SOCIAL_MSG_KEEP);
      socialSave();
      const out = { type:'dm', id: msg.id, from: msg.from, to: msg.to,
                    kind: 'text', cipher: m.cipher, t: msg.t };
      socialPush(msg.from, out);
      socialPush(msg.to, out);
      return;
    }
    if (m.type === 'hello') {
      /* 控制连接（开发者面板专用）：不进任何游戏房间，只收发封禁管理报文。
         大厅/训练场没有对局连接，面板靠这条独立轻量连接也能操作服务器。 */
      if (m.ctl){
        p.ctl = true;
        p.room = null;
        ws._ctl = true;                     // 标记：控制连接不计入在线人数
        p.name = (m.name || '管理员').slice(0, 16);
        sendTo(p, { type:'bans', list: bansList() });
        sendTo(p, { type:'modes', policy: modePolicyPublic(), lock: modeLockPublic() });
        console.log('[ctl] 控制连接建立：', p.name);
        return;
      }
      /* 大厅社交长连接：只收发好友申请 / 私聊 / 处理结果，不进房间、不抢位置。
         和游戏连接共用 token，但座号在这里就绑定，方便按座号精准推送。 */
      if (m.social){
        const sess = accSession(m.token);
        if (!sess || sess.banned){
          sendTo(p, { type:'authfail', why: sess ? 'banned' : 'needlogin' });
          try { ws.close(); } catch (_e) {}
          return;
        }
        p.social = true;
        p.seat = sess.user.seat || 0;
        p.accKey = sess.key || accKey(sess.user.name);
        ws.accKey = p.accKey; ws._social = true;
        if (p.seat){
          let set = SOCIAL_SOCKETS.get(p.seat);
          if (!set){ set = new Set(); SOCIAL_SOCKETS.set(p.seat, set); }
          set.add(ws);
        }
        sendTo(p, { type:'socialready', seat: p.seat, pending: socialPendingCount(p.seat) });
        return;
      }
      /* 账号校验（放在房间分配之前）：hello 必须带有效 token。
         房内的显示名一律取账号名，客户端传的 name 完全不采信 ——
         这样改名外挂冒充不了别人，被封号的人下一次连接也进不来。 */
      const sess = accSession(m.token);
      if (!sess || sess.banned){
        sendTo(p, { type:'authfail', why: sess ? 'banned' : 'needlogin' });
        try { ws.close(); } catch (e) {}
        console.log('[auth] 拒绝未登录连接：' + (sess ? 'banned' : 'no-token'));
        return;
      }
      /* 连上游戏（含断线重连）也是一次上线：大厅免密进来的人、页面一直开着
         几个小时的玩家都要能反映到后台「最近在线」。accSession 已 accSave()。 */
      sess.user.lastLogin = Date.now();
      /* 管理员标记（后台同一判定：座位表里的座号 57）。开发者画面设置 devlight 只认这个身份 */
      p.isAdmin = accIsAdmin(sess.user);
      /* 账号键挂到连接上：后台封禁/删号时据此把这条连接找出来立刻断开 */
      ws.accKey = sess.key || accKey(sess.user.name);
      /* 限时封禁：登录/大厅不受影响，但进对局这一步必须挡住（客户端也能拦，这里才是权威）。
         断线后不发 token 之外的任何东西，客户端收到 why='playban' 会退回大厅而不是退出登录。 */
      const pb = playBanLeft(sess.user);
      if (pb){
        sendTo(p, { type:'authfail', why:'playban', until: pb });
        try { ws.close(); } catch (e) {}
        console.log('[auth] 拒绝受限账号进对局：' + sess.user.name + ' 到 ' + new Date(pb).toLocaleString());
        return;
      }
      /* 模式管控兜底：dev（正在开发）/ hidden（隐藏）的模式不给进。
         客户端入口已经拦过一层，这里再挡一次，改客户端也进不来。
         管理员自己豁免，方便在「正在开发」的模式里调试。 */
      {
        const reqMode = (m.roomType === 'custom') ? 'custom'
          : (m.roomType === 'train') ? 'training'
          : (m.roomType === 'arcade') ? 'arcade'
          : (m.roomType === 'arena') ? 'arena'
          : (m.map === 'planks') ? 'planks'
          : (m.map === 'wpnadv') ? 'wpnadv'
          : (m.mode === 'tdm') ? 'tdm' : 'bomb';
        /* 请求里带了地图就按"模式:地图"判，没带就只看整个模式。
           木板对掏 / 武器进阶按人数档判（need 2 = 1V1，need 4 = 2V2）。 */
        const reqMap = MAP_IDS.includes(m.map) ? m.map : '';
        let reqSt = 'on';
        let reqKey = reqMode;
        if (reqMode === 'planks' || reqMode === 'wpnadv'){
          const vk = reqMode + ':' + ((Number(m.need) === 4) ? '2v2' : '1v1');
          reqKey = vk;
          reqSt = Object.prototype.hasOwnProperty.call(MODE_POLICY, vk) ? MODE_POLICY[vk] : modeState(reqMode);
        } else if (reqMap && Object.prototype.hasOwnProperty.call(MODE_POLICY, reqMode + ':' + reqMap)){
          reqKey = reqMode + ':' + reqMap;
          reqSt = MODE_POLICY[reqKey];
        } else {
          reqSt = modeState(reqMode);
        }
        if (!p.isAdmin && reqSt !== 'on'){
          sendTo(p, { type:'modeclose', key: reqMode, st: reqSt,
                      modeKey: reqKey, map: reqMap || null });
          try { ws.close(); } catch (e) {}
          console.log('[modes] 拒绝进入受控模式', reqKey, 'by', sess.user.name);
          return;
        }
      }
      /* 房间归属：
         · 自建房(custom)：按客户端给的房间码进（建房 / 输码加入），码由玩家掌握。
         · 普通模式(normal)：客户端只表达"玩法 + 地图"，房号由服务端分配。
           两张图、两种玩法各自成池，满员自动顺位到下一间房 ——
           这同时根治了两个老问题：
             a) 选广场的人被塞进码头的房间（房号固定 TDM/BOMB、地图由首连者定死）；
             b) 房间满 10 人就回一句"房间已满"把人踢回大厅。 */
      /* ---------- 掉线重连：接管房里原有的"掉线保留"实体 ----------
         刷新 / 断网后客户端带 resume:1 重新 hello：同一个账号键在某个房间里
         还挂着一个 offline 实体 → 用新连接顶替它。位置、队伍、血量、击杀、
         剩下没打完的局全部沿用，其他玩家列表里连 id 都不变。 */
      if (m.resume){
        const key = ws.accKey;
        const tab = String(m.tab || '');
        let rr = null, old = null;
        for (const r0 of rooms.values()){
          for (const q of r0.players.values()){
            if (q.accKey !== key) continue;
            /* 只接管"同一个标签页"的实体：刷新时旧 close 可能比新 hello 晚到，
               所以不要求它是 offline。同一账号开两个标签页时各自 tab 不同，
               绝不会把另一个标签页正在玩的人抢过来。
               老客户端不带 tab：只接管离线实体。 */
            if (tab ? (q.tabId === tab) : q.offline){ rr = r0; old = q; break; }
          }
          if (old) break;
        }
        if (old && rr){
          const oid = old.id;
          id = oid;
          p.id = oid;
          /* 旧实体的所有状态整体搬过来（连接、房间、offline 标记除外） */
          for (const k of Object.keys(old)){
            if (k === 'ws' || k === 'room' || k === 'id' || k === 'offline') continue;
            p[k] = old[k];
          }
          p.room = rr;
          p.ws = ws;
          p.name = sess.user.name;
          p.seat = sess.user.seat || 0;
          p.accKey = key;
          p.tabId = String(m.tab || p.tabId || '');
          p.isAdmin = accIsAdmin(sess.user);
          /* 皮肤/枪皮按账号当前设置重新播种（离线期间可能换了皮） */
          {
            const _u = ACC.users[key] || {};
            let _sk = (_u.set && typeof _u.set.skin === 'string') ? _u.set.skin : 'default';
            if (!charSkinAllowedFor(_u, _sk)) _sk = 'default';
            p.skin = _sk;
            p.gunSkins = cleanGunSkinsFor(_u, _u.set && _u.set.gskins);
          }
          /* 离线期间被打死的话：回来就地复活，按正常重生的规格给护甲和 3 秒保护 ——
             不能让他一睁眼就站在敌人枪口下，也不能白送一次无保护复活。 */
          const _wasDead = !!p.dead;
          if (_wasDead){
            p.dead = false; p.downHp = 0; p.downed = false; p.hp = 100;
            p.armor = arenaIsRoom(rr) ? Math.max(0, p.armorMax | 0) : 50;
            p.shieldUntil = Date.now() + SPAWN_SHIELD_MS;
          }
          rr.players.delete(oid);
          rr.players.set(oid, p);
          /* 旧连接如果还活着（刷新时迟到的那条），在实体已换成新连接之后再关：
             它的 close 会因"实体已被接管"直接返回，不会把刚接回来的人删掉/标离线。 */
          if (old.ws && old.ws !== ws){ try { old.ws.close(); } catch (_e) {} }
          broadcast(rr, { type: 'players', players: playerList(rr) });
          {
            /* 接管实体：把原位置/视角一并下发，客户端在进场那帧就落回原位 */
            const w = welcomeMsg(rr, p);
            w.x = p.x; w.y = p.y; w.z = p.z; w.yaw = p.yaw; w.pitch = p.pitch;
            sendTo(p, w);
          }
          /* 离线期间被打死、现在是复活回来的：给其他人补一条 alive，
             让他们把尸体/阵亡姿态解除，否则别人那边他还是一具躺着的尸体。 */
          if (_wasDead){
            broadcast(rr, { type: 'alive', id: oid, shield: SPAWN_SHIELD_MS,
              x: p.x, y: p.y, z: p.z }, p);
          }
          sendTeams(rr);
          sendRoomInfo(rr);
          sendEntrySync(p);
          console.log('[net] resume', oid, p.name, '房间', rr.code, '（接管掉线保留实体）');
          return;
        }
        /* 没有可接管的实体（对局已经结束/房间已回收）：按普通进场走 */
      }
      let room, existed = false;
      if (m.roomType === 'custom'){
        const code = normalizeCode(m.room);
        existed = rooms.has(code);     // 只有"首连者"（建房者）能定枪械/地图/人数
        room = getRoom(m.room);
        /* 自建房按房号进，没法像普通房那样"另开一间"：上一场刚结束、还停在 end
           就先把房里残留的人送回大厅，再把房间复位成大厅收人 ——
           否则拿码进来的人会卡在一个永远不会开局的房间里。 */
        if (room.bombPhase === 'end' || room.returning){
          broadcast(room, { type:'backlobby' });
          for (const pl of room.players.values()) pl.room = null;
          room.players.clear();
          room.settled.clear();    // 换了一批人：旧的"未回匹配"标记全部作废
          room.returning = false;
          resetRoomState(room);
        }
      } else if (m.roomType === 'arcade') {
        /* 官方娱乐场：全服只有一间，固定房间码，谁点都能进、不限人数、永不结束。
           没有创建/邀请码/房主那一套 —— 它现在是常开的公共广场，不是好友小局。 */
        /* 封禁兜底：整块入口就是 arcade:arcade 一个键 */
        if (MAP_BANS.has('arcade:arcade')){
          console.log('[ban] 拒绝进娱乐场', p.name);
          p.room = null;
          sendTo(p, { type:'banclose', key:'arcade:arcade' });
          try { ws.close(); } catch (e) {}
          return;
        }
        const code = ARCADE_ROOM_CODE;
        existed = rooms.has(normalizeCode(code));
        room = getRoom(code);
        if (room.rtype && room.rtype !== 'arcade'){
          /* 极端情况：这个码被别的类型占了（正常不会发生），别把人塞进陌生房 */
          p.room = null;
          sendTo(p, { type:'roomfull', max: 0 });
          try { ws.close(); } catch (e) {}
          return;
        }
        if (!existed){
          /* 官方房首次有人：直接进对局态，无计时/无排名/无自动开局，容量当"不限"处理 */
          room.rtype        = 'arcade';
          room.train        = true;
          room.open         = true;
          room.bombPhase    = 'play';
          room.matchRunning = true;
          room.matchEndsAt  = 0;
          room.maxP         = ARCADE_MAX;
          room.minP         = 1;
          room.nadeOn       = true;
          room.guns         = ALL_GUN_SLOTS.slice();
          room.map          = 'arcade';
          room.gameMode     = 'arcade';   // 不走 bomb/tdm 计分（HUD 据此不显示爆破/团竞条）
          /* 不设 hostId：官方房没有房主，也就没有"关邀请/看邀请码"的概念 */
        }
      } else if (m.roomType === 'train') {
        /* 邀请制训练房：仍是「纯数字邀请码 + 一键开放/关闭」的好友小局。 */
        const wantCode = (typeof m.room === 'string') ? m.room.trim() : '';
        const isJoin = /^\d{1,8}$/.test(wantCode);
        let code = isJoin ? wantCode : '';
        let existed = isJoin ? rooms.has(normalizeCode(code)) : false;
        if (isJoin && !existed){
          p.room = null;
          sendTo(p, { type:'roomnotfound' });
          try { ws.close(); } catch (e) {}
          return;
        }
        if (!existed) code = genTrainCode();
        room = getRoom(code);
        if (existed && room.rtype !== 'train'){   // 数字码被别的类型房占用（极罕见）：拒绝
          p.room = null;
          sendTo(p, { type:'roomnotfound' });
          try { ws.close(); } catch (e) {}
          return;
        }
        if (existed && room.open === false){       // 房主关闭了邀请：拒绝新进（已在房内的人不受影响）
          p.room = null;
          sendTo(p, { type:'roomclosed' });
          try { ws.close(); } catch (e) {}
          return;
        }
        if (!existed){
          /* 建房：没有选队/大厅阶段，直接进对局态，永不结束、不排名 */
          room.rtype      = 'train';
          room.train      = true;
          room.open       = true;
          room.bombPhase  = 'play';
          room.matchRunning = true;
          room.matchEndsAt  = 0;
          room.maxP       = TRAIN_MAX;
          room.minP       = 1;
          room.nadeOn     = true;
          room.guns       = ALL_GUN_SLOTS.slice();
          room.map        = MAP_IDS.includes(m.map) ? m.map : 'plaza';
          room.gameMode   = 'train';   // 不走 bomb/tdm 计分（HUD 据此不显示爆破/团竞条）
          room.hostId     = id;        // 首连者即房主（关房邀请、看邀请码都靠它）
        }
      } else if (m.roomType === 'arena'){
        /* 竞技模式：联机爆破玩法，但只在自己那一个池里匹配（见 allocArenaRoom）。
           没有房间码、没有邀请、没有房主，和普通爆破的规则一模一样。 */
        const mode = (m.mode === 'tdm') ? 'tdm' : 'bomb';
        const map  = MAP_IDS.includes(m.map) ? m.map : 'plaza';
        const banKey = (map === 'planks' || map === 'wpnadv') ? (map + ':' + map) : (mode + ':' + map);
        if (MAP_BANS.has(banKey)){
          console.log('[ban] 拒绝进竞技房', banKey, p.name);
          sendTo(p, { type:'banclose', key: banKey });
          try { ws.close(); } catch (e) {}
          return;
        }
        const prefer = (m.room || '').toString().trim();
        const need = (Number.isInteger(m.need) && m.need >= 2 && m.need <= 50) ? m.need : NORMAL_ROOM_CAP;
        const a = allocArenaRoom(mode, map, prefer || null, need);
        room = a.room; existed = !a.fresh;
      } else if (m.roomType === 'neighbor'){
        /* 吃鸡：独立匹配池，满 20 人由服务端开局。地图固定 neighbor，房间码请空 */
        const prefer = (m.room || '').toString().trim();
        const a = allocNeighborRoom(prefer || null);
        room = a.room; existed = !a.fresh;
      } else {
        const mode = (m.mode === 'tdm') ? 'tdm' : 'bomb';
        const map  = MAP_IDS.includes(m.map) ? m.map : 'plaza';
        /* 封禁兜底：已被禁止的玩法+地图不分配房间，直接回绝并断开。
           客户端收到 banclose 后自己断链退回主界面（不给自动重连机会）。 */
        const banKey = (map === 'planks' || map === 'wpnadv') ? (map + ':' + map) : (mode + ':' + map);
        if (MAP_BANS.has(banKey)){
          console.log('[ban] 拒绝进房', banKey, p.name);
          sendTo(p, { type:'banclose', key: banKey });
          try { ws.close(); } catch (e) {}
          return;
        }
        const prefer = (m.room || '').toString().trim();
        /* need：本池容量。普通模式默认 10；木板对掏由客户端按 1V1/2V2 传 2/4。
           同一张图不同人数档是两个独立池，互不串房。 */
        const need = (Number.isInteger(m.need) && m.need >= 2 && m.need <= 50) ? m.need : NORMAL_ROOM_CAP;
        const a = allocNormalRoom(mode, map, prefer || null, need);
        room = a.room; existed = !a.fresh;
      }
      p.room = room;
      p.joinSeq = room.seq++; p.team = null;
      p.name = sess.user.name;               // 显示名 = 账号名（服务端权威，客户端改不了）
      p.seat = sess.user.seat || 0;          // 座号：HUD 左上角显示用
      p.accKey = sess.key || accKey(sess.user.name);
      /* 标签页标识：同一个浏览器开两个标签页时，服务端据此区分"谁是谁"，
         刷新只接管自己那个实体，绝不抢另一个标签页的人。 */
      p.tabId = String(m.tab || '');
      /* 进场即把账号"当前所选皮肤"播种进连接对象：以服务端解锁列表为权威，
         任何未解锁 / 未登记的皮肤一律回退默认。这样 welcome/players 里立刻带
         正确皮肤，不用等第一包 state。 */
      {
        const _u = ACC.users[p.accKey] || {};
        let _sk = (_u.set && typeof _u.set.skin === 'string') ? _u.set.skin : 'default';
        if (!charSkinAllowedFor(_u, _sk)) _sk = 'default';
        p.skin = _sk;
        /* 枪皮同样从账号云端配置播种：中途进场的人不用等第一包 state
           就能拿到正确的枪皮（welcome/players 会带上 p.gunSkins）。 */
        p.gunSkins = cleanGunSkinsFor(_u, _u.set && _u.set.gskins);
      }
      p.hue = (typeof m.hue === 'number') ? m.hue : randHue();
      p.color = `hsl(${p.hue},70%,60%)`;
      /* 隔离：房间类型只由建房者（首连者）决定，之后进房的人一律沿用房间既有类型。
         自建房(custom)：采用建房者选定的枪械与地图；
         普通模式(normal/MAIN)：强制全枪，忽略客户端任何枪支设定——枪械自定义只在自建房。 */
      if (!existed) room.rtype = (m.roomType === 'train') ? 'train'
        : (m.roomType === 'arcade') ? 'arcade'
        : (m.roomType === 'arena')  ? 'arena'
        : (m.roomType === 'neighbor') ? 'neighbor'
        : (m.roomType === 'custom') ? 'custom' : 'normal';
      const rtype = room.rtype || 'normal';
      /* 人数上限：普通房间按房间自身容量（默认 10，木板对掏 2/4）；自建房按房主设定的 maxP。
         满员时分两种：锁定模式 → 转为观战者进房（不占队伍、不计人数）；
         其他模式 → 维持老行为，直接拒绝并断开。 */
      const cap = (rtype === 'custom') ? room.maxP : (room.maxP || NORMAL_ROOM_CAP);
      /* 名单已锁的官方对局：哪怕还有空位也不再收人（空位是本局退出者留下的，
         补人会让比赛中途多一个满血战斗力）。单房锁定模式转观战，其它模式在上面的
         匹配分配里已经跳过这间房，正常不会走到这里。 */
      if (existed && (room.players.size >= cap || room.rosterLocked)) {
        /* 只有「这一池被设成单房间锁定」才收观战者；自建房 / 训练房 / 娱乐场
           没有匹配池概念，仍然按"满员即拒"处理。 */
        const canSpec = (rtype !== 'custom' && rtype !== 'train' && rtype !== 'arcade')
                     && lockOnRoom(room);
        if (!canSpec){
          p.room = null;
          sendTo(p, { type:'roomfull', max: cap });
          try { ws.close(); } catch (e) {}
          return;
        }
        p.spec = true;
      }
      if (!room.hostId) room.hostId = id;          // 首连者 = 房主
      if (!existed){
        if (rtype === 'custom' && Array.isArray(m.guns)) {
          const g = [...new Set(m.guns.map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < GUN_COUNT))];
          /* 允许空数组：房主把枪全部移除 = 这个房间没有枪可用（只剩手雷），
             不再兜底成全枪，否则"全部移除"在服务端会被悄悄改回去。 */
          room.guns = g;
        } else {
          room.guns = ALL_GUN_SLOTS.slice();   // 普通房间强制全枪
        }
        /* 自建房人数门槛：房主在面板里选的，钳到合法区间（最低 1 人，最多 50 人）。
           minP 上限跟着 maxP 走，所以必须先算出 maxP 再钳 minP。 */
        if (rtype === 'custom'){
          const maxP = Math.max(2, Math.min(50, parseInt(m.maxPlayers, 10) || MATCH_NEED));
          const minP = Math.max(1, Math.min(maxP, parseInt(m.minPlayers, 10) || 2));
          room.minP = minP; room.maxP = maxP;
          /* 手雷开关：房主在面板里的独立勾选（默认开）。没传这个字段时保持开，
             兼容旧客户端。手雷不在 guns 里，所以必须单独存一份房间属性。 */
          room.nadeOn = (m.nade === false) ? false : true;
        } else if (rtype === 'arcade') {
          /* 官方娱乐场：不限人数（前面建房时已设 ARCADE_MAX），这里不要再压回好友小局上限 */
          room.maxP = ARCADE_MAX; room.minP = 1; room.nadeOn = true;
        } else if (rtype === 'train') {
          /* 邀请制训练房：固定上限 TRAIN_MAX，手雷默认开，不受其它分支影响 */
          room.maxP = TRAIN_MAX; room.minP = 1; room.nadeOn = true;
        } else if (rtype === 'neighbor') {
          /* 吃鸡：20 人满员开局，地图锁死 neighbor，手雷开（地上四种雷都要能捡） */
          room.maxP = room.minP = NEIGHBOR_NEED;
          room.map = 'neighbor'; room.gameMode = 'tdm'; room.nadeOn = true;
          if (!room.lootSeed) room.lootSeed = (Math.random() * 1e9) | 0;
        } else {
          /* 普通房间：容量由 allocNormalRoom 按客户端 need 定好（默认 10、木板对掏 2/4），
             这里绝不能再写死 10——否则新房间里刚设好的 2/4 会被覆盖回去。 */
          if (!room.maxP) room.minP = room.maxP = NORMAL_ROOM_CAP;
          room.nadeOn = true;      // 普通房间固定允许手雷（没有自定义入口）
        }
        /* 训练房的玩法固定是 'train'，不能被客户端 hello 里那句 mode:'bomb' 覆盖掉
           （覆盖了 welcome 就会下发 mode=bomb，客户端会误弹竞技面板）。 */
        if (rtype !== 'train' && rtype !== 'arcade' && (m.mode === 'bomb' || m.mode === 'tdm')) room.gameMode = m.mode;
      }
      /* 玩法和地图在房间创建时定死，之后进房的人一律沿用 —— 这是"同一间房里
         两种玩法互相覆盖""同一房间码分叉成两张图"的根治点。
         普通模式(fresh)的房间由 allocNormalRoom 建好后就是 (玩法, 地图) 绑定的一间，
         这里再写一遍是幂等的；自建房则由建房者（首连者）决定。 */
      if (!existed && MAP_IDS.includes(m.map)) room.map = m.map;
      if (room.map === 'planks' || room.map === 'wpnadv') room.gameMode = 'tdm';   // 木板对掏 / 武器进阶永远是团竞（客户端旧报文也兜住）
      /* 武器进阶的升级链里有「手雷」这一级：手雷被房主关掉的话那一级会永远过不去，
         所以这张图强制允许手雷刷新。同理升级链末尾的 P2000 / 格洛克18型 / AK-47
         占槽 5~7，房主勾选的枪械白名单里漏掉哪一把都会让那一级卡死，这里一并强制全枪。 */
      if (room.map === 'wpnadv'){
        room.nadeOn = true;
        room.guns = ALL_GUN_SLOTS.slice();
      }
      /* 封禁兜底（自建房）：房间地图（新建按建房者请求的那张）被封就拒绝进房。
         自建房广场/码头归 custom:* 锁管；木板对掏归 planks:planks（与普通对掏同一把锁）。 */
      if ((room.rtype || 'normal') === 'custom'){
        const ck = (room.map === 'planks') ? 'planks:planks' : ('custom:' + (room.map || 'plaza'));
        if (MAP_BANS.has(ck)){
          console.log('[ban] 拒绝进自建房', room.code, 'map=' + room.map, p.name);
          p.room = null;
          sendTo(p, { type:'banclose', key: ck });
          try { ws.close(); } catch (e) {}
          return;
        }
      }
      /* 中途进场/掉线回来的人直接补进人少的一队接着打，不弹选队：
         · 木板对掏本来就没有选队环节；
         · 爆破行动是回合制、自动编队，同样不给选队（lock/play 期间进来的都补队）。 */
      /* 训练房同样要自动编队：客户端出生点/重生点都按队伍算，没队伍就摆不了位，
         而且 bombVisible() 会把"play 但没编队"当成等待开局面板全屏挡住。 */
      const autoTeamJoin = (room.map === 'planks' || room.map === 'wpnadv')
                        || ((room.gameMode || 'bomb') === 'bomb')
                        || (room.rtype === 'train' || room.rtype === 'arcade');
      if (!p.spec && autoTeamJoin && (room.bombPhase === 'play' || room.bombPhase === 'lock') && !p.team){
        const c0 = teamCounts(room);
        p.team = c0.a <= c0.b ? 'A' : 'B';
        p.teamSeq = room.teamSeq++;
      }
      /* 竞技房：钱包与已购枪械由服务端持有。中途进场的人从初始资金 + 空枪栏开始
         （想买东西按 B，商店随时能开），重连回来的人才保留原来的钱与枪。 */
      if (!p.spec && arenaIsRoom(room)){
        if (typeof p.money !== 'number' || !Array.isArray(p.ownedGuns)) arenaResetLoadout(p);
      }
      if (p.spec){
        /* 观战者：不进 room.players —— 不占队伍、不占槽位、不计人数、
           不参与开局与任何伤害判定，只挂进 specs 收房间广播。 */
        p.team = null; p.slot = -1; p.hp = 0;
        if (!room.specs) room.specs = new Map();
        room.specs.set(id, p);
      } else {
        room.players.set(id, p);
        /* 通知房里其他人（客户端只在房主端显示"xxx 加入了房间"角标提示） */
        broadcast(room, { type: 'playerjoin', id, name: p.name }, p);
        sendTeams(room);
        p.slot = freeSlot(room);
        // 进入即开局：保证"建房/进房后大家互相可见"
        if (!room.matchRunning) startMatch(room);
      }
      sendTo(p, welcomeMsg(room, p));
      broadcast(room, { type: 'players', players: playerList(room) }, p);
      broadcastNeighborAlive(room);
      /* 人数/门槛同步全房：客户端顶部「匹配中 n/10」「等待开始 n/max」靠它刷新 */
      sendRoomInfo(room);
      /* 普通房间凑齐 MATCH_NEED 人：服务端直接开选队，不需要任何人手动开局 */
      maybeAutoStart(room);
      sendEntrySync(p);
      console.log('[net] hello', id, p.name, '房间', room.code, '在线', room.players.size);
    } else if (m.type === 'rematch') {
      /* 「再来一局」= 回到匹配，不是"原班人马立刻重开"。
         只把请求者自己从结算界面放回大厅；房里其他人仍停在结算界面，
         等他们各自点「再来一局」才算回到匹配 —— 这样一个人点不会替所有人按重开。
         房间已经在 lobby（别人先点过）也接受，纯补一次状态同步，可重复点。 */
      /* 必须取 p.room：hello 分支里的 room 是块级变量，在这个分支并不存在。
         直接写 room 会抛 ReferenceError，把整个服务端进程打挂（所有房间一起断线）。 */
      const room = p.room;
      if (!room) return;
      if (room.bombPhase === 'end'){
        resetRoomState(room);          // 阶段/比分/计时归零；settled 保留（其他人还在结算界面）
      } else if (room.bombPhase !== 'lobby'){
        return;                        // 对局进行中：不接受
      }
      if (room.settled) room.settled.delete(id);   // 我回到匹配了
      /* 只回请求者：其他人还挂在结算界面上，不能替他们收起界面 */
      sendTo(p, { type:'rematch' });
      sendRoomInfo(room);
      broadcast(room, bombPhaseMsg(room, 'lobby'));
      sendTeams(room);
      console.log('[match] 房间', room.code, '有人回到匹配', readyCount(room) + '/' + room.players.size);
      maybeAutoStart(room);            // 人满且全员已回匹配才起跑
    } else if (m.type === 'toggleroom') {
      /* 邀请制房间（训练房 / 娱乐场）：房主切换"开放邀请"。关闭后，新来的人输码进房会被服务端拒（roomclosed），
         已在房内的人不受影响。普通/自建房没有这个概念，直接忽略。 */
      if (!p.room) return;
      if (p.room.rtype !== 'train' && p.room.rtype !== 'arcade') return;
      if (p.room.hostId !== id) return;        // 只有房主能开关
      p.room.open = !!m.open;
      broadcast(p.room, { type:'roomopen', open: p.room.open });
      console.log('[train] 房间', p.room.code, '邀请', p.room.open ? '开放' : '关闭', 'by', p.name);
    } else if (m.type === 'devwin') {      /* 开发者面板「胜利」：判定报文发送者所在队伍赢下整场，房内所有人进结算。
         胜方以服务端的 p.team 为准（客户端自报的 team 只作兜底），
         所以"我方"这两个字不会因为客户端缓存过期而判错边。 */
      if (!p.room) return;
      if (p.room.bombPhase === 'lobby' || p.room.bombPhase === 'end') return;
      const team = (p.team === 'A' || p.team === 'B') ? p.team : (m.team === 'B' ? 'B' : 'A');
      devWin(p.room, team);
    } else if (m.type === 'state') {
      if (!p.room) return;
      p.x = +m.x || 0; p.y = +m.y || 0; p.z = +m.z || 0;
      p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0;
      p.weapon = m.weapon | 0; p.flags = m.flags | 0; p.bh = m.bh | 0;
      p.invincible = !!(p.flags & 8);
      /* 皮肤隔离：以服务端账号解锁列表为权威，客户端上报的 skin 若不在解锁清单里
         一律回退默认，杜绝伪造（否则任何人都能宣称自己有 newchar）。 */
      const _claim = (typeof m.skin === 'string') ? m.skin : 'default';
      let _valid = 'default';
      if (_claim !== 'default' && p.accKey){
        const _u = ACC.users[p.accKey];
        if (_u && charSkinAllowedFor(_u, _claim)) _valid = _claim;
      }
      p.skin = _valid;
      /* 枪皮：按武器 id 逐个过白名单，未登记的一律回退 default。
         以服务端为准，客户端改报文也伪造不了别人的枪皮。 */
      p.gunSkins = cleanGunSkinsFor(ACC.users[p.accKey], m.gskins);
      /* 载具占用互斥：car = 车辆编号（1 起算，0=未上车），seat = 1 驾驶 / 2 副驾。
         一辆车两个座位，每个座位只能一个人 —— 座位被占就回 carclear 强制下车；
         报 0 时释放自己的座位。这里只记账，车辆位置完全复用玩家的 x/z/yaw。 */
      const wantCar = Math.max(0, Math.min(9, m.car | 0));
      const wantSeat = wantCar ? Math.max(1, Math.min(2, (m.seat|0) || 1)) : 0;
      const carSeatKey = (car, seat) => String(car) + ':' + String(seat);
      /* 注意：车辆座位用 p.carSeat，绝不能复用 p.seat —— p.seat 是座号（账号身份），
         之前两者撞名，玩家一上车/下车座号就被写成 0/1/2，右上角名单才会出现"有人没座号"。 */
      const oldCar = p.car | 0, oldSeat = (p.carSeat | 0) || 1;
      const oldKey = oldCar ? carSeatKey(oldCar, oldSeat) : '';
      if (!p.room.carSeat) p.room.carSeat = Object.create(null);
      if (!p.room.carHp) p.room.carHp = Object.create(null);
      if (!p.room.carDead) p.room.carDead = Object.create(null);
      if (wantCar){
        const key = carSeatKey(wantCar, wantSeat);
        const same = (oldCar === wantCar && oldSeat === wantSeat);
        const holder = p.room.carSeat[key];
        const holderP = holder ? p.room.players.get(holder) : null;
        const holderLive = !!(holderP && holderP.car === wantCar && ((holderP.carSeat|0)||1) === wantSeat);
        if (p.room.carDead[wantCar]){
          /* 目标车已毁：原座位保持不变；客户端只有坐在这辆车上时才会处理这条 */
          sendTo(p, { type:'carclear', car: wantCar, dead: 1 });
        } else if (holder && holder !== id && holderLive && !same){
          sendTo(p, { type:'carclear', car: wantCar, dead: 0 });
        } else {
          /* 目标座位可用：这时才释放旧座位（换座/换车而不是先清后占） */
          if (oldCar && !same && p.room.carSeat[oldKey] === id) delete p.room.carSeat[oldKey];
          p.room.carSeat[key] = id;
          p.car = wantCar; p.carSeat = wantSeat;
          if (p.room.carHp[wantCar] == null) p.room.carHp[wantCar] = CAR_HP_MAX;
          /* 只在真正换到新座位时回一次血量，不要每帧（15Hz）重复发 */
          if (!same) sendTo(p, { type:'carhp', car: wantCar, hp: p.room.carHp[wantCar] });
        }
      } else {
        if (oldCar && p.room.carSeat[oldKey] === id) delete p.room.carSeat[oldKey];
        p.car = 0; p.carSeat = 0;
      }
      p.carSp = Math.max(0, Math.min(80, +m.csp || 0));
      p.chp = p.car ? (p.room.carHp[p.car] != null ? p.room.carHp[p.car] : CAR_HP_MAX) : 0;
      /* st = 服务端中转时间戳（毫秒）。纯诊断用：接收端算「服务端发出→本地收到」的
         额外延迟，用来区分是链路慢还是本地渲染慢。不参与任何判定。 */
      const stNow = Date.now();
      /* 紧凑 pstate：所有数值都定点化成整数塞进数组 a，去掉字段名与小数。
         坐标 cm、朝向 mrad、车速 0.1km/h、换弹/切枪 0.01s —— 精度足够，
         单包从约 300 字节降到约 100 字节，广播量直接砍掉六成以上。
         皮肤/枪皮体积最大且几乎不变，只在变化时（或每 30 包兜底）附在 a[24]/a[25]，
         新加入的人最多等 1 秒也能拿到。 */
      const _q = function(v, k){ return Math.round((+v || 0) * k); };
      const a = [
        id,
        _q(p.x, 100), _q(p.y, 100), _q(p.z, 100),
        _q(p.yaw, 1000), _q(p.pitch, 1000),
        (p.hp == null ? 100 : p.hp) | 0, p.flags | 0, p.weapon | 0,
        p.car | 0, p.carSeat | 0, Math.round(p.chp || 0),
        _q(p.carSp, 10),
        _q(m.sta, 1000), _q(m.fang, 1000), (m.fax | 0), _q(m.fair, 100),
        _q(m.rl, 100), _q(m.sw, 100), (m.sto != null ? (m.sto|0) : -1), (m.rs ? 1 : 0),
        stNow,
        _q(m.drift, 1000),        // a[22]：漂移强度 0..1（金色超跑专属，其余恒 0），旁观者据此补胎印
        _q(m.boost, 1),           // a[23]：是否 Shift 加速（尾气），旁观者据此也喷尾气
        (p.bh | 0)                // a[24]：是否手持 C4（0/1），远端据此收枪显示炸弹
      ];
      const _skinSig = JSON.stringify([p.skin, p.gunSkins]);
      p._psN = (p._psN || 0) + 1;
      if (_skinSig !== p._skinSig || p._psN >= 30){
        p._skinSig = _skinSig; p._psN = 0;
        a.push(p.skin || 'default');
        a.push(p.gunSkins || null);
      }
      broadcast(p.room, { type: 'ps', a: a }, p);
      p.room.pstateN = (p.room.pstateN || 0) + 1;   // 诊断：本房间转发出去的 pstate 计数
      SERVER_STAT.pstateN++;                       // 全服 pstate 转发计数（5 秒折算成 /秒）
    } else if (m.type === 'carhit') {
      /* 子弹打车：伤害由客户端上报（服务端不做弹道物理），这里统一记账并广播。
         车血量对全房间一致；打爆后广播 cardead，并把车上两个座位强制清空。 */
      const room = p.room;
      if (!room) return;
      const car = Math.max(1, Math.min(9, m.car | 0));
      if (!car) return;
      if (!room.carHp) room.carHp = Object.create(null);
      if (!room.carDead) room.carDead = Object.create(null);
      if (room.carDead[car]) return;
      if (room.carHp[car] == null) room.carHp[car] = CAR_HP_MAX;
      /* 单次伤害上限：子弹 200、爆炸 360（客户端武器数值本来就在这个量级）。
         车辆互撞走 ram=1：伤害完全由速度决定，不设玩法上限，只留一个
         防伪造的合理性天花板（合法极值约 1600，600km/h 正面对撞）。 */
      const cap = m.ram ? 8000 : (m.exp ? 360 : 200);
      const dmg = Math.max(0, Math.min(cap, Math.round(+m.dmg || 0)));
      if (!dmg) return;
      /* 打轮胎：只扣那条胎；车身只吃 25% 伤害。轮胎血量广播给全房间 */
      const ti = m.tire | 0;
      let tires = null;
      let bodyDmg = dmg;
      if (ti >= 1 && ti <= 4){
        if (!room.carTire) room.carTire = Object.create(null);
        if (!room.carTire[car]) room.carTire[car] = [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX];
        const t = room.carTire[car];
        t[ti-1] = Math.max(0, t[ti-1] - Math.min(200, dmg));
        tires = t.slice();
        bodyDmg = Math.round(dmg * 0.25);
      }
      const hp = Math.max(0, room.carHp[car] - bodyDmg);
      room.carHp[car] = hp;
      broadcast(room, { type:'carhp', car, hp, tires: tires || undefined });
      if (hp <= 0){
        room.carDead[car] = 1;
        /* 爆点：由上报方带上车的位置（子弹打车时客户端知道车在哪）；
           老客户端没带坐标时退回发报文者的位置，至少不会炸到空处。 */
        const bx = (m.x != null) ? (+m.x || 0) : p.x;
        const by = (m.y != null) ? (+m.y || 0) : 0.9;
        const bz = (m.z != null) ? (+m.z || 0) : p.z;
        const isDevCar = !!(room.devCars && room.devCars[car]);
        broadcast(room, { type:'cardead', car, x: bx, y: by, z: bz, dev: isDevCar ? 1 : 0 });
        /* 权威爆炸伤害：贴脸必死，范围内按距离线性衰减。
           击杀记在打爆这辆车的玩家名下。 */
        carBoom(room, bx, by, bz, id);
        for (const pl of room.players.values()){
          if (pl.car === car){
            sendTo(pl, { type:'carclear', car, dead: 1 });
            pl.car = 0; pl.carSeat = 0; pl.carSp = 0;
          }
        }
        if (room.carSeat){
          for (const k of Object.keys(room.carSeat)){
            if (k.split(':')[0] === String(car)) delete room.carSeat[k];
          }
        }
        console.log('[car] 房间', room.code, '车辆', car, '被摧毁');
        /* 开发者召唤的车销毁后直接消失；只有地图自带车才 5 秒后在出生点刷新。
           吃鸡图的遗骸必须留在原地：它是永久掩体（客户端只压暗、不隐藏，
           命中盒继续挡子弹），这一局结束前绝不刷新。 */
        if (!isDevCar && room.rtype !== 'neighbor') setTimeout(() => {
          try {
            if (!room.players || !room.players.size) return;
            if (!room.carHp) room.carHp = Object.create(null);
            if (!room.carDead) room.carDead = Object.create(null);
            room.carHp[car] = CAR_HP_MAX;
            delete room.carDead[car];
            if (!room.carTire) room.carTire = Object.create(null);
            room.carTire[car] = [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX];
            const s = CAR_SPAWNS_SRV[car-1] || CAR_SPAWNS_SRV[0];
            broadcast(room, { type:'carrevive', car, x: s.x, y: 0, z: s.z, yaw: s.yaw,
                              tires: [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX] });
            console.log('[car] 房间', room.code, '车辆', car, '已刷新');
          } catch(_e){}
        }, 5000);
      }
    } else if (m.type === 'devcar') {
      /* 开发者面板「召唤车辆」：把指定车辆刷到上报的位置，满血满胎并广播全房间。
         只做位置/状态重置，不校验权限（开发者面板本身只对管理员开放）。 */
      const room = p.room;
      if (!room) return;
      const car = m.car | 0;
      if (!(car >= 1 && car <= 9)) return;
      if (!room.carHp) room.carHp = Object.create(null);
      if (!room.carDead) room.carDead = Object.create(null);
      if (!room.carTire) room.carTire = Object.create(null);
      if (!room.devCars) room.devCars = Object.create(null);
      room.carHp[car] = CAR_HP_MAX;
      delete room.carDead[car];
      room.carTire[car] = [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX];
      /* 标记为"开发者召唤车"：广播给全房间，各端销毁后直接消失、不再等 5 秒复活。
         同时记下车型与召唤位姿，供中途进房的人补发（否则他看不到也开不了这辆车）。 */
      const carSize = Math.max(1, Math.min(10, Math.round(+m.size || 5)));
      room.devCars[car] = { type: (m.ctype != null ? m.ctype : 0), x: +m.x || 0, z: +m.z || 0, yaw: +m.yaw || 0, size: carSize };
      broadcast(room, { type:'carrevive', car, dev: 1, ctype: (m.ctype != null ? m.ctype : 0),
                        x: +m.x || 0, y: 0, z: +m.z || 0, yaw: +m.yaw || 0, size: carSize,
                        tires: [TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX,TIRE_HP_MAX] });
      console.log('[car] 房间', room.code, '车辆', car, '被开发者召唤到', (+m.x||0).toFixed(1), (+m.z||0).toFixed(1));
    } else if (m.type === 'door') {
      /* 门是房间级世界状态：谁开谁关全房间一致。
         带 i 的是吃鸡图的街区木门，每扇门单独一份权威记录；真正的开合以这里为准，
         并且**回给全房间（含发起人）** —— 客户端不自行改状态，本地永远拿服务端的值。
         不带 i 的是老主楼那扇双开门，维持原样（发的人自己不用回声）。 */
      const room = p.room;
      if (!room) return;
      if (m.i != null) {
        const i = m.i | 0;
        if (!(i >= 1 && i <= 512)) return;
        if (!room.doors) room.doors = Object.create(null);
        let s = room.doors[i];
        if (!s) { s = { o: 0, hp: DOOR_HP_MAX, b: 0 }; room.doors[i] = s; }
        if (s.b) return;                     // 已打碎的门不再响应开关
        /* 客户端历史版本用的字段是 open（布尔），新版本用 o（0/1）；
           两种都认，否则旧字段会被当成"关门"，表现为门永远开不了。 */
        s.o = (m.o != null) ? (m.o ? 1 : 0) : (m.open ? 1 : 0);
        broadcast(room, { type: 'door', i, o: s.o, hp: s.hp, broken: 0 });
        return;
      }
      room.doorOpen = !!m.open;
      broadcast(room, { type: 'door', open: room.doorOpen ? 1 : 0 }, p);
    } else if (m.type === 'doorhit') {
      /* 木门挨枪：血量只在服务端扣，扣到 0 就判碎并广播——
         任何客户端都不可能自己把门打碎，也不可能自己把血量改回来。 */
      const room = p.room;
      if (!room) return;
      const i = m.i | 0;
      if (!(i >= 1 && i <= 512)) return;
      if (!room.doors) room.doors = Object.create(null);
      let s = room.doors[i];
      if (!s) { s = { o: 0, hp: DOOR_HP_MAX, b: 0 }; room.doors[i] = s; }
      if (s.b) return;
      const dmg = Math.max(1, Math.min(DOOR_DMG_CAP, Math.round(+m.dmg || 0)));
      s.hp = Math.max(0, s.hp - dmg);
      if (s.hp <= 0) { s.hp = 0; s.b = 1; s.o = 1; }
      broadcast(room, { type: 'door', i, o: s.o, hp: s.hp, broken: s.b });
      if (s.b) console.log('[door] 房间', room.code, '木门', i, '被打碎');
    } else if (m.type === 'planeclaim') {
      /* 停机坪飞机：吃鸡房、开局前。按"上机顺序"排队：
         第一个上机的人是驾驶者，其他人是乘客；驾驶者退出（下机/掉线）时，
         队列里的下一位自动接手 —— 不需要任何提示。 */
      const room = p.room;
      if (!room || room.rtype !== 'neighbor') return;
      if (room.bombPhase === 'play') return;
      if (!Array.isArray(room.planeRiders)) room.planeRiders = [];
      if (!room.planeRiders.some(id => String(id) === String(p.id))){
        /* 重新上机的人排到队尾；第一次上机的就是第一个，自然成为驾驶者 */
        room.planeRiders.push(p.id);
      }
      const holder = room.planePilot ? room.players.get(room.planePilot) : null;
      if (!room.planePilot || !holder){
        /* 驾驶位空着/驾驶者已失效：队列最前面的人接手 */
        room.planePilot = room.planeRiders[0] || p.id;
      }
      sendPlanePilotAll(room);
      /* 上机的同时补一份权威位姿：后进房的人若先抢到了驾驶权，也不能从"停机位"起飞，
         必须直接落在飞机真正被开到的位置。 */
      sendTo(p, planeStateMsg(room));
    } else if (m.type === 'planeleave') {
      const room = p.room;
      if (!room || room.rtype !== 'neighbor') return;
      const wasPilot = String(room.planePilot) === String(p.id);
      planeRiderDrop(room, p.id);
      if (wasPilot){
        /* 驾驶者下机：由第二个上机的人接手；没人剩下就空着（各端自动滑翔落地） */
        planePromote(room);
        sendPlanePilotAll(room);
        /* 离开时把最后确定的位姿再发一遍：所有人（包括后进来的人）看到的飞机位置一致 */
        broadcast(room, planeStateMsg(room));
      }
    } else if (m.type === 'planestate_req') {
      /* 中途进房：把飞机当前"权威状态"补给他（位置/朝向/驾驶员/血量/是否已炸）。
         客户端拿到后不再用"刚建图的停机位"当真实位置。 */
      const room = p.room;
      if (!room || room.rtype !== 'neighbor') return;
      sendTo(p, planeStateMsg(room));
    } else if (m.type === 'planepos') {
      /* 只转发真正驾驶者的机体位姿，别人伪造无效 */
      const room = p.room;
      if (!room || room.rtype !== 'neighbor' || room.bombPhase === 'play') return;
      if (String(room.planePilot) !== String(p.id)) return;
      room.planeX = +m.x || 0; room.planeY = +m.y || 0; room.planeZ = +m.z || 0;
      room.planeYaw = +m.yaw || 0; room.planePitch = +m.pitch || 0; room.planeRoll = +m.roll || 0;
      broadcast(room, { type:'planepos',
        x:+m.x||0, y:+m.y||0, z:+m.z||0,
        yaw:+m.yaw||0, pitch:+m.pitch||0, roll:+m.roll||0 }, p);
    } else if (m.type === 'planehit') {
      /* 飞机中弹：服务端权威记账（车身 2000 / 四个螺旋桨各 300）。
         命中盒由客户端提供射线结果，这里只信 part 与 dmg，单发封顶 200，
         避免一条伪造报文直接把飞机秒了。爆点用射击者上报的世界坐标，
         飞机在哪里被击中就在哪里炸 —— 不做任何硬编码高度。 */
      const room = p.room;
      if (!room || room.rtype !== 'neighbor' || room.planeDead) return;
      if (room.planeHp == null) room.planeHp = 2000;
      if (!room.planeProps) room.planeProps = [300, 300, 300, 300];
      const dmg = Math.max(0, Math.min(200, Math.round(+m.dmg || 0)));
      if (!dmg) return;
      if (m.part === 'body'){
        room.planeHp = Math.max(0, room.planeHp - dmg);
      } else {
        const i = m.part | 0;
        if (!(i >= 0 && i <= 3)) return;
        room.planeProps[i] = Math.max(0, room.planeProps[i] - dmg);
      }
      broadcast(room, { type:'planehp', hp: room.planeHp, props: room.planeProps });
      if (room.planeHp <= 0){
        room.planeDead = true;
        room.planeProps = [0, 0, 0, 0];
        const bx = Math.max(-800, Math.min(800, +m.x || 0));
        const by = Math.max(0, Math.min(300, +m.y || 0));
        const bz = Math.max(-800, Math.min(800, +m.z || 0));
        broadcast(room, { type:'planeboom', x:bx, y:by, z:bz });
        broadcast(room, { type:'planehp', hp: 0, props: room.planeProps });
        /* 爆炸伤害：爆点周围 26m 内的人（含机上人员落地前被波及）由服务端结算 */
        for (const v of [...room.players.values()]){
          if (v.dead || v.invincible) continue;
          if (v.shieldUntil && Date.now() < v.shieldUntil) continue;
          const dx = (v.x || 0) - bx, dy = (v.y || 0) - by, dz = (v.z || 0) - bz;
          const d = Math.sqrt(dx*dx + dy*dy + dz*dz);
          if (d >= 26) continue;
          const dd = Math.round(160 * (1 - d/26));
          if (dd > 0) neighborDamage(room, v, dd, p.id, p.name, '飞机爆炸', false, bx, by, bz);
        }
        if (room.planePilot){
          room.planePilot = null;
          broadcast(room, { type:'planepilot', id:0, me:0 });
        }
        console.log('[plane] 房间', room.code, '飞机被', p.name || p.id, '击毁');
      }
    } else if (m.type === 'devlight') {
      /* 开发者「太阳光 / 天黑」：房间级画面设置，谁改了都立刻同步给全房间。
         只认管理员（座号 57，和后台一致），并记在 room 上供中途进房的人补发。 */
      const room = p.room;
      if (!room || !p.isAdmin) return;
      room.devLight = { sun: m.sun ? 1 : 0, night: m.night ? 1 : 0 };
      broadcast(room, { type: 'devlight', sun: room.devLight.sun, night: room.devLight.night }, p);
      console.log('[dev] 房间', room.code, '画面设置 sun=' + room.devLight.sun + ' night=' + room.devLight.night);
    } else if (m.type === 'devcarhp') {
      /* 开发者「设置车辆血量」：只认管理员（座号 57）。
         客户端只对自己正在开 / 自己召唤的车用，服务端不校验归属，但把值限在合理区间，
         改完广播给全房间；下车时客户端会再报一次满血把车还原。 */
      const room = p.room;
      if (!room || !p.isAdmin) return;
      const car = Math.max(1, Math.min(64, m.car | 0));
      if (!car) return;
      if (!room.carHp) room.carHp = Object.create(null);
      if (room.carDead && room.carDead[car]) return;      // 已报废的车不折腾
      const hpRaw = Math.round(+m.hp || 0);
      if (!(hpRaw > 0)) return;                          // 0 / 负数 / 非数字一律忽略
      const hp = Math.min(99999, hpRaw);
      room.carHp[car] = hp;
      broadcast(room, { type: 'carhp', car, hp });
      console.log('[dev] 房间', room.code, '车辆', car, '血量被开发者设为', hp);
    } else if (m.type === 'ping') {
      /* 纯诊断：原样回一个 pong，客户端用本地时间差算 RTT。
         不参与任何权威逻辑，也不广播。 */
      sendTo(p, { type: 'pong', t: (typeof m.t === 'number') ? m.t : 0 });
    } else if (m.type === 'buy') {
      /* 竞技房商店：客户端只说"我要买第几槽"，价格与余额全在服务端算。
         校验顺序：房间 → 槽位合法 → 未拥有 → 余额充足。
         成功则扣钱、记账，并把权威快照回给买家（钱/已购列表 + 本次买到的槽）。 */
      if (!arenaIsRoom(p.room)) return;
      /* 购买窗口（每回合独立）：定格 10 秒，开打即关。窗口外一分钱也花不出去。 */
      if (!arenaBuyWindowOpen(p.room)){ arenaShopSend(p, { err:'closed' }); return; }
      /* 购买区域：必须站在己方出生点附近（离开区域即使窗口没关也买不了） */
      if (!arenaInBuyZone(p.room, p)){ arenaShopSend(p, { err:'zone' }); return; }
      /* 投掷物：不走武器槽，wid 传字符串（frag / smoke / flash / molotov）。
         上限在 ARENA_*_MAX 里定死（手雷1、烟雾1、燃烧瓶1、闪光2），买超了静默拒绝。 */
      if (ARENA_NADE_KINDS.indexOf(m.wid) >= 0){
        const k = m.wid;
        const price = ARENA_PRICE[k] | 0;
        const cap = arenaNadeCapOf(k);
        const cur = arenaNadeCountOf(p, k);
        if (cur >= cap) return;                            // 已带满：静默拒绝
        if ((p.money | 0) < price){
          arenaShopSend(p, { err:'poor' });
          return;
        }
        p.money = (p.money | 0) - price;
        arenaNadeSetOf(p, k, cur + 1);
        console.log('[arena]', p.name, '购买投掷物', k, '花费', price,
                    '余额', p.money, '随身', cur + 1);
        arenaShopSend(p);
        sendTo(p, { type:'nadekindcount', knd:k, count:cur + 1 });
        return;
      }
      /* 护甲 / 头盔：同样走字符串 wid。买了就是对局内一直属于你，
         但"上一回合死了"下一回合会被清掉（见 arenaRoundStartArmor）。 */
      if (m.wid === 'helmet' || m.wid === 'armor'){
        const isHelm = (m.wid === 'helmet');
        const price = isHelm ? ARENA_PRICE.helmet : ARENA_PRICE.armor;
        if (isHelm ? p.helmet : (p.armorMax | 0) > 0) return;   // 已经买过：静默拒绝
        if ((p.money | 0) < price){
          arenaShopSend(p, { err:'poor' });
          return;
        }
        p.money = (p.money | 0) - price;
        if (isHelm) p.helmet = true;
        else { p.armorMax = ARENA_ARMOR_MAX; p.armor = ARENA_ARMOR_MAX; }
        console.log('[arena]', p.name, '购买', isHelm ? '头盔' : '护甲', '花费', price, '余额', p.money);
        arenaShopSend(p);
        sendTeams(p.room);            // 装备状态变了：全场刷新（别人算伤害要用）
        return;
      }
      const slot = m.wid | 0;
      const price = ARENA_PRICE[slot];
      if (!price) return;                                  // 手雷槽 / 刀 / 未知槽：不可购买
      if (!Array.isArray(p.ownedGuns)) p.ownedGuns = [ARENA_KNIFE_SLOT];
      if (p.ownedGuns.indexOf(slot) >= 0) return;          // 已拥有，拒绝重复扣钱
      if ((p.money | 0) < price){
        arenaShopSend(p, { err:'poor' });                  // 钱不够：回一包快照，客户端自己显示
        return;
      }
      /* 主武器 / 副武器各只能带一把：买同一类的另一把 → 旧的自动丢到地上
         （不退款，和 CS 一样；旧枪按满弹匣+整夹备弹交付，落在买家脚边）。
         刀（ARENA_KNIFE_SLOT）不在任何分类里，永远不会被顶掉。 */
      const cat = ARENA_CAT[slot];
      if (cat){
        const olds = p.ownedGuns.filter(s => ARENA_CAT[s] === cat && s !== ARENA_KNIFE_SLOT);
        for (const os of olds){
          const am = ARENA_GUN_AMMO[os] || [30, 90];
          const gskin = (p.gunSkins && p.gunSkins[os]) || 'default';
          const a = Math.random() * Math.PI * 2, rr = 0.7 + Math.random() * 0.8;
          gunGroundAt(p.room, (p.x || 0) + Math.cos(a) * rr, (p.z || 0) + Math.sin(a) * rr,
                      os, String(gskin), am[0], am[1]);
          console.log('[arena]', p.name, '的旧枪落地上：槽', os, '替换为', slot);
        }
        p.ownedGuns = p.ownedGuns.filter(s => ARENA_CAT[s] !== cat);
      }
      p.money = (p.money | 0) - price;
      p.ownedGuns.push(slot);
      p.ownedGuns.sort((a, b) => a - b);
      console.log('[arena]', p.name, '购买槽', slot, '花费', price, '余额', p.money);
      arenaShopSend(p, { bought: slot });
    } else if (m.type === 'fire') {
      if (!p.room) return;
      const fireMsg = {
        type: 'fire', id, x: +m.x || 0, y: +m.y || 0, z: +m.z || 0,
        yaw: +m.yaw || 0, pitch: +m.pitch || 0, weapon: m.weapon | 0
      };
      /* 射手上报的真实命中端点：接收端曳光画到这里为止，视觉与判定一致 */
      if (m.hx != null){ fireMsg.hx = +m.hx || 0; fireMsg.hy = +m.hy || 0; fireMsg.hz = +m.hz || 0; }
      /* 多弹丸武器（散弹）每颗弹丸的真实端点：接收端按这个数组逐颗画曳光。
         不发的话别人视角里散弹永远只有一条光柱。数组限长 12 防滥用。 */
      if (Array.isArray(m.pl)){
        const pl = [];
        for (let i=0; i<m.pl.length && i<12; i++){
          const a = m.pl[i];
          if (Array.isArray(a) && a.length >= 3)
            pl.push([+a[0] || 0, +a[1] || 0, +a[2] || 0]);
        }
        if (pl.length) fireMsg.pl = pl;
      }
      /* 射手上报的弹丸真实起点（FP=眼睛 / TP=枪口）：接收端把视觉枪口投影到
         起点→端点射线上画曳光，线段完全落在真实弹道上，擦头不会再被画成穿头 */
      if (m.ox != null){ fireMsg.ox = +m.ox || 0; fireMsg.oy = +m.oy || 0; fireMsg.oz = +m.oz || 0; }
      broadcast(p.room, fireMsg, p);
    } else if (m.type === 'punch') {
      /* 空手出拳：转发"哪只手 / 是否跳打 / 播放倍率"，判定由射手本地算完。
         纯表演消息，数据量 40 字节左右，不做限流也不会打爆带宽。
         spd 是开发者的攻速档位（1 = 正常）：钳到 1~200，防止畸形报文把
         远端的动作推进撑爆。老客户端不发这个字段，缺省按 1 倍播。 */
      if (!p.room) return;
      broadcast(p.room, { type: 'punch', id, side: m.side ? 1 : 0, air: m.air ? 1 : 0,
                          spd: Math.max(1, Math.min(200, +m.spd || 1)),
                          st: m.st ? 1 : 0 }, p);
    } else if (m.type === 'decal') {
      /* 弹孔同步：射手上报"我这一枪在哪个面留了坑"（命中点 + 表面法线），
         原样转发给同房间其它人。以前接收端是自己拿枪口→端点补射线求交点，
         一旦本地几何/射线被挡住就整枪没有弹孔，两端看到的弹孔对不上。 */
      if (!p.room) return;
      broadcast(p.room, {
        type: 'decal', id,
        x: +m.x || 0, y: +m.y || 0, z: +m.z || 0,
        nx: +m.nx || 0, ny: +m.ny || 0, nz: +m.nz || 0,
        sk: m.sk || ''
      }, p);
    } else if (m.type === 'spray') {
      /* 喷漆同步：射手上报"我喷在哪面"（命中点 + 表面法线），原样转发给同房间其它人。 */
      if (!p.room) return;
      broadcast(p.room, {
        type: 'spray', id,
        x: +m.x || 0, y: +m.y || 0, z: +m.z || 0,
        nx: +m.nx || 0, ny: +m.ny || 0, nz: +m.nz || 0,
        qx: +m.qx || 0, qy: +m.qy || 0, qz: +m.qz || 0, qw: +m.qw || 0
      }, p);
    } else if (m.type === 'gesture') {
      /* 手势同步：开始/结束各一条（不再按持续时间自动过期），
         远端用第三人称模型播放，不套第一人称。 */
      if (!p.room) return;
      broadcast(p.room, { type: 'gesture', id, on: m.on ? 1 : 0,
                          g: m.g === 'finger' ? 'finger' : 'kang' }, p);
    } else if (m.type === 'emote') {
      /* 闪身步：只转发时长（毫秒，0 = 提前结束），远端本地播同一套姿态。 */
      if (!p.room) return;
      broadcast(p.room, { type: 'emote', id,
                          d: Math.max(0, Math.min(5000, +m.d || 0)) }, p);
    } else if (m.type === 'hit') {
      /* 服务端权威血量：伤害在这里结算，客户端只是"请求造成伤害"。
         以前由被击中方本地扣血，一旦他掉线/丢包，伤害就凭空消失，
         击杀也没人记账。 */
      if (!p.room) return;
      /* 竞技房回合结果已定（等待下一回合的空白期）：所有人无敌，不接受任何命中。
         空白期仍是 play 阶段，不加这道门旧客户端能继续把对方幸存者打掉。 */
      if (arenaIsRoom(p.room) && p.room.bombWinner) return;
      if (p.room.bombPhase !== 'play') return;   // 未开局 / 选队 / 定格阶段不结算伤害
      const v = p.room.players.get(m.victim);
      /* 目标必须还在房里。掉线保留的实体（offline、没有 ws）照样可以被打 ——
         不然一掉线就无敌，打不过就退出等于白嫖，对对面完全不公平。 */
      if (!v) return;
      if (!v.offline && (!v.ws || v.ws.readyState !== 1)) return;   // 既不在线、也不是保留实体
      if (v.dead) return;                                  // 已 broadcast 过 kill，不再重复扣血
      /* 队友免伤：同队之间不结算任何伤害。客户端已经在命中分支里拦了一道，
         这里再拦一次是权威判定 —— 任何一端改了逻辑都不至于误伤队友。
         开发者面板的"全员死亡"会带 force:1，那是调试工具，准它越过这条。 */
      if (!m.force && p.team && v.team && p.team === v.team) return;
      /* 开发者「全员死亡」同样要越过"无敌"和"复活保护"这两道门。
         以前 force 只放了队友免伤，这两条照样拦 —— 刚复活（前 3 秒金光保护）
         的人按下去不死，开过无敌的人也不死，看起来像"功能坏了"。
         这两条是给正常战斗用的：调试工具要能清场，就不该被它们保护。 */
      if (!m.force && v.invincible) return;               // 开了无敌，直接跳过
      if (!m.force && v.shieldUntil && Date.now() < v.shieldUntil) return;   // 复活保护期内免伤
      const dmg = Math.max(0, +m.dmg || 0);
      if (dmg <= 0) return;
      const head = !!m.head;
      /* 开发者管理召唤的人机打真人：报文带一个 bot 名字。
         这类击杀记在机兵名下，不算到发报文那台玩家的战绩上——
         否则召一群机兵就能白刷自己的击杀数。 */
      const botName = (typeof m.bot === 'string' && m.bot) ? m.bot.slice(0, 16) : '';
      /* 武器名：击杀者客户端报上来的显示名（M416 / SPAS 散弹枪…），只透传不校验，
         仅用于全员击杀播报「某某使用XX淘汰了某某」。 */
      const wname = (typeof m.w === 'string' && m.w) ? m.w.slice(0, 12) : '';
      let d = dmg;
      /* 竞技模式：客户端发上来的 dmg 已经是按「头盔 / 护甲规格」算好的最终值
         （见前端 compBulletDmg），这里再按护甲减半就等于双重减伤 ——
         有甲 4 枪会变成 8 枪。所以竞技房跳过护甲吸收，护甲只在 HUD 上显示。
         其它房间保持原来的「护甲吸收一半」结算。 */
      const arenaRoom = (p.room.rtype === 'arena');
      if (!arenaRoom && v.armor > 0){                     // 护甲吸收一半，与客户端一致
        const absorbed = d * 0.5;
        v.armor -= absorbed; d -= absorbed;
        if (v.armor < 0){ d += -v.armor; v.armor = 0; }
      }
      /* ===== 吃鸡两阶段死亡：子弹先走统一入口，非吃鸡继续原逻辑 ===== */
      if (neighborDamage(p.room, v, d, botName ? null : id, botName || undefined,
                         wname || undefined, head,
                         botName ? (+m.x || 0) : p.x,
                         botName ? (+m.y || 0) : p.y,
                         botName ? (+m.z || 0) : p.z)) return;
      v.hp = Math.max(0, v.hp - d);
      /* 通知被击中方播放受击表现，并带上权威血量。
         机兵击杀时 from 置空、坐标用机兵自己的位置——受击方向指示才不会
         指到"发报文的那台玩家"身上（玩家可能在地图另一头）。 */
      sendTo(v, { type:'hurt', from: botName ? null : id, dmg, head, hp:v.hp, armor:v.armor,
                  fromName: botName || undefined, downed:0, downHp:v.downHp || 0,
                  x: botName ? (+m.x || 0) : p.x,
                  y: botName ? (+m.y || 0) : p.y,
                  z: botName ? (+m.z || 0) : p.z });
      /* 血量立刻广播，各端头顶血条不必等下一包 pstate */
      broadcast(p.room, { type:'hp', id:v.id, hp:v.hp });
      let _doKill = false;
      if (v.hp <= 0) _doKill = true;
      if (_doKill){
        v.dead = true;
        v.deaths = (v.deaths || 0) + 1;
        arenaMarkDeath(p.room, v);      // 本回合死了 → 下回合不带护甲/头盔
        const k = p.room.players.get(id);
        if (!botName && k){ k.kills++; if (head) k.headshots++; }
        /* 竞技房：淘汰一个真人 +300。机兵击杀不算（botName 有值就不发钱），
           避免召一群机兵白刷金币。钱包变动由服务端直接推给击杀者本人。 */
        if (!botName && k && arenaIsRoom(p.room)) arenaAddMoney(k, ARENA_MONEY.kill);
        broadcast(p.room, botName
          ? { type:'kill', killer:null, killerName:botName, victim:v.id, head, w: wname || undefined }
          : { type:'kill', killer:id, victim:v.id, head, w: wname || undefined });
        /* 团竞计分：击杀记进击杀者队伍。先到 TDM_TARGET 杀的直接终局，
           限时到期由看门狗按比分兜底。注意这里命中 return：团竞没有包，
           不需要走后面的持包掉落与团灭判定。 */
        if ((p.room.gameMode || 'bomb') === 'tdm' && p.room.tdm && k && k.team){
          /* 武器进阶：真人所为才推进等级；空手级用空手击杀直接终局（返回 true 已 end）
             机兵击杀不参与升级（不是玩家自己打出来的）。 */
          if (!botName && ggOnKill(p.room, k.team, wname)) return;
          const t = p.room.tdm;
          if (k.team === 'A') t.a++; else if (k.team === 'B') t.b++;
          broadcast(p.room, { type:'tdmscore', a:t.a, b:t.b, target:TDM_TARGET,
            left: Math.max(0, t.endsAt - Date.now()) });
          if (t.a >= TDM_TARGET){ tdmWin(p.room, 'A', 'kills'); return; }
          if (t.b >= TDM_TARGET){ tdmWin(p.room, 'B', 'kills'); return; }
        }
        /* 持包人被打死：炸弹原地落地（A/B 各自检查本国包） */
        if (p.room.bomb && ['A','B'].some(t => p.room.bomb[t] && p.room.bomb[t].holder === v.id)){
          bombDropAt(p.room, v.id, v.x, v.y, v.z);
        }
        /* 被打死的人随身手雷原地散落 */
        dropPlayerNades(p.room, v);
        /* 团灭判定：两队都有人时，一方全灭 → 另一方胜 */
        const tA = [...p.room.players.values()].filter(x => x.team === 'A');
        const tB = [...p.room.players.values()].filter(x => x.team === 'B');
        if (tA.length && tB.length){
          const aAlive = tA.some(x => !x.dead);
          const bAlive = tB.some(x => !x.dead);
          if (!aAlive && bAlive) bombEliminate(p.room, 'B');
          else if (!bAlive && aAlive) bombEliminate(p.room, 'A');
        }
      }
    } else if (m.type === 'botspawn') {
      /* 召唤者新建了一批机兵：登记影子实体并转发给房里其他人（不回给召唤者，
         他那边本来就有实体在跑）。id 由服务端拼：召唤者id + ':' + 端上的本地编号。 */
      if (!p.room) return;
      const arr = Array.isArray(m.b) ? m.b.slice(0, 60) : [];
      const out = [];
      for (const b of arr){
        if (!b || b.s == null) continue;
        const s = String(b.s).slice(0, 12);
        if (!s) continue;
        if (p.room.bots.size >= 300) break;                 // 全房上限，别被一条报文打爆
        const key = id + ':' + s;
        /* BOSS 这类大体量单位：血量上限 / 缩放 / 标记都由召唤者给，服务端只做范围校验。
           普通机兵不传这些字段，行为与原来完全一致（100 血、1 倍大小）。 */
        const hp = Math.max(1, Math.min(20000, +b.hp || 100));
        const maxHp = Math.max(hp, Math.min(20000, +b.maxHp || hp));
        const boss = b.boss ? 1 : 0;
        const scale = Math.max(1, Math.min(3, +b.scale || 1));
        /* 人物皮肤 id：由召唤者指定（终极/究极 BOSS 用 'zero' 暗甲白面罩）。
           只放行合法短 id，非法值一律置空 → 各端退回通用机兵模型。 */
        const skin = (typeof b.skin === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(b.skin)) ? b.skin : '';
        const rec = { id: key, owner: id, s,
          name: String(b.name || 'BOT').slice(0, 16),
          x: +b.x || 0, y: +b.y || 0, z: +b.z || 0, yaw: +b.yaw || 0,
          hp, maxHp, boss, scale, skin, armor: 0, dead: false };
        p.room.bots.set(key, rec);
        out.push({ s, name: rec.name, x: rec.x, y: rec.y, z: rec.z, yaw: rec.yaw,
                   hp: rec.hp, maxHp: rec.maxHp, boss, scale,
                   skin: rec.skin || undefined });
      }
      if (out.length) broadcast(p.room, { type:'botspawn', o:id, b:out }, p);
    } else if (m.type === 'botstate') {
      /* 机兵位置同步：召唤者 10Hz 上报，这里只做校验 + 转发，不模拟 */
      if (!p.room) return;
      const arr = Array.isArray(m.b) ? m.b.slice(0, 60) : [];
      const out = [];
      for (const a of arr){
        if (!Array.isArray(a) || a.length < 5) continue;
        const rec = p.room.bots.get(id + ':' + String(a[0]));
        if (!rec || rec.dead) continue;
        rec.x = +a[1] || 0; rec.y = +a[2] || 0; rec.z = +a[3] || 0; rec.yaw = +a[4] || 0;
        out.push([ rec.s, +rec.x.toFixed(2), +rec.y.toFixed(2), +rec.z.toFixed(2), +rec.yaw.toFixed(3) ]);
      }
      if (out.length) broadcast(p.room, { type:'botstate', o:id, b:out }, p);
    } else if (m.type === 'botdespawn') {
      if (!p.room) return;
      const arr = Array.isArray(m.s) ? m.s.slice(0, 60) : [];
      const gone = [];
      for (const s of arr){
        const k = id + ':' + String(s);
        if (p.room.bots.delete(k)) gone.push(String(s));
      }
      if (gone.length) broadcast(p.room, { type:'botdespawn', o:id, s:gone }, p);
    } else if (m.type === 'bothit') {
      /* 别人打机兵：血量在这里权威结算（客户端只报"我想造成多少伤害"） */
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;             // 未开局不结算，和打人一致
      const rec = p.room.bots.get(String(m.bot || ''));
      if (!rec || rec.dead) return;
      /* 伤害数值是客户端自报的（服务端没有武器弹道），只能做上限校验：
         最大单发 = 狙击 110 × 爆头 2.0 = 220，留一点余量取 250。
         没有这一句时，任何客户端发一个 dmg:99999 就能把 5000 血的 BOSS 一发带走。
         注意：这不是"服务端算伤害"，只是防异常/防作弊的钳制，命中与否仍由射手端判定。 */
      const dmg = Math.min(250, Math.max(0, +m.dmg || 0));
      if (dmg <= 0) return;
      rec.hp = Math.max(0, rec.hp - dmg);
      broadcast(p.room, { type:'bothp', bot: rec.id, hp: rec.hp });
      if (rec.hp <= 0){
        rec.dead = true;
        broadcast(p.room, { type:'botkill', bot: rec.id, killer:id, killerName:(p.name || '玩家') });
      }
    } else if (m.type === 'botfire') {
      /* 机兵开火：转发给其他人放枪口火光 + 曳光，别人视角里才看得到"它在打谁" */
      if (!p.room) return;
      broadcast(p.room, { type:'botfire', o:id, s:String(m.s || ''),
        x:+m.x || 0, y:+m.y || 0, z:+m.z || 0,
        tx:+m.tx || 0, ty:+m.ty || 0, tz:+m.tz || 0 }, p);
    } else if (m.type === 'botnade') {
      /* 召唤的 BOSS 撒的手雷（出生金圈 / 残血紫雷阵）：只做可视转发，不结算伤害 ——
         伤害由召唤者那一端本地算，这里再算一次就会双倍扣血。别人端收到后按同一套
         手雷物理做纯表现模拟，看得见飞行/弹跳/爆炸。 */
      if (!p.room || p.room.bombPhase !== 'play') return;
      const arr = Array.isArray(m.b) ? m.b.slice(0, 240) : [];
      const out = [];
      for (const a of arr){
        if (!Array.isArray(a) || a.length < 7) continue;
        const x = +a[0], y = +a[1], z = +a[2];
        if (!isFinite(x) || !isFinite(y) || !isFinite(z)) continue;
        if (Math.abs(x) > 600 || Math.abs(z) > 600 || y < -50 || y > 200) continue;
        const gs = (typeof a[7] === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(a[7])) ? a[7] : 'default';
        out.push([ Math.round(x*100)/100, Math.round(y*100)/100, Math.round(z*100)/100,
                   Math.round((+a[3]||0)*100)/100, Math.round((+a[4]||0)*100)/100, Math.round((+a[5]||0)*100)/100,
                   Math.max(0.3, Math.min(12, +a[6] || 3)), gs ]);
      }
      if (out.length) broadcast(p.room, { type:'botnade', o:id, b:out }, p);
    } else if (m.type === 'stats') {
      // 回合结束时客户端上报最终开火/命中数（命中率必须靠这个算）
      p.shots = Math.max(0, +m.shots || 0);
      p.hits = Math.min(p.shots, Math.max(0, +m.hits || 0));
    } else if (m.type === 'alive') {
      // 重生：服务端复位血量/护甲/死亡标记并广播，各端解除倒地姿态。
      // 出生点坐标随 alive 一起下发：接收端收到即可同帧把模型吸附到新点位。
      // 旧版只发 id，其它端要等下一包 state 才知道新坐标，那一帧模型会
      // 以站立姿态留在死亡地点（"死的地方闪现一下再消失"）。
      // 这里只转发渲染用坐标，不改 p.x/p.z —— 服务端权威位置仍以 state 为准。
      if (!p.room) return;
      /* 竞技房是一条命的回合制：play 阶段（含回合结束后的空白期）不接受重生。
         下一回合由 startNextBombRound 统一把 dead 复位并广播满血。 */
      if (arenaIsRoom(p.room) && p.room.bombPhase === 'play') return;
      if (!p.dead) return;   // 活着的人不许发"重生"报文给自己回满血
      p.dead = false; p.downHp = 0; p.downed = false; p.hp = 100;
      /* 竞技房：护甲是花钱买的（默认没有），复活时按"买过的原样"回满；
         其它模式仍是固定 50。 */
      p.armor = arenaIsRoom(p.room) ? Math.max(0, p.armorMax | 0) : 50;
      p.shieldUntil = Date.now() + SPAWN_SHIELD_MS;   // 复活保护：3 秒无敌
      broadcast(p.room, { type:'hp', id, hp:p.hp, armor:p.armor|0, helmet:p.helmet?1:0 });
      const _ax = +m.x, _ay = +m.y, _az = +m.z;
      const _hasSpawn = Number.isFinite(_ax) && Number.isFinite(_az)
                        && Math.abs(_ax) < 500 && Math.abs(_az) < 500;
      const _msg = { type: 'alive', id, shield: SPAWN_SHIELD_MS };
      if (_hasSpawn){
        _msg.x = Math.round(_ax*100)/100;
        _msg.y = Math.round((Number.isFinite(_ay) ? Math.max(-20, Math.min(50, _ay)) : 0)*100)/100;
        _msg.z = Math.round(_az*100)/100;
      }
      broadcast(p.room, _msg, p);
    } else if (m.type === 'refresh') {
      // 管理员强制指定玩家（同房间）重载页面。仅转发给目标，不影响其他人。
      if (!p.room) return;
      const v = p.room.players.get(m.target);
      if (v && v.id !== id) sendTo(v, { type: 'refresh', by: p.name });
    } else if (m.type === 'devban') {
      // 开发者面板封禁开关：改表 → 全网广播 bans → 正在玩的房间当场解散
      const key = String(m.key || '');
      if (!BAN_KEY_RE.test(key)) return;
      if (m.on){ MAP_BANS.add(key); } else { MAP_BANS.delete(key); }
      console.log('[ban]', m.on ? '封禁' : '解封', key, 'by', p.name);
      broadcastBans();
      if (m.on) disbandBannedRooms(key, p);
    } else if (m.type === 'modelock') {
      /* 开发者面板「单房间锁定」开关（后台模式管控也有同一个开关，共用 lock 表）。
         只认管理员账号或控制连接 —— 普通玩家改不了全服分配规则。 */
      if (!(p.isAdmin || p.ctl)) return;
      const key = String(m.key || '');
      if (!MODE_KEY_RE.test(key)) return;
      if (m.on){ MODE_LOCK[key] = true; } else { delete MODE_LOCK[key]; }
      modePolicySaveNow();
      broadcastModes();                 // 各端面板/后台同步
      console.log('[lock]', m.on ? '开启' : '关闭', '单房间锁定', key, 'by', p.name);
    } else if (m.type === 'devcoin') {
      /* 开发者面板「竞技金币」：
         · earn —— 竞技金币奖励总开关（击杀/胜负奖励停发，手动设置不受影响）；
         · set  —— 手动把钱包设成指定数量，只对发送者自己生效。
       手动设置必须在竞技房里（钱包挂在房内玩家身上）；开关全局生效。 */
      if (m.earn === true || m.earn === false){
        ARENA_EARN = m.earn;
        console.log('[dev] 竞技金币奖励', ARENA_EARN ? '开启' : '关闭', 'by', p.name);
        sendTo(p, { type:'devcoin', earn: ARENA_EARN });
        return;
      }
      if (typeof m.set === 'number'){
        if (!p.room || !arenaIsRoom(p.room)){ sendTo(p, { type:'devcoin', err:'noarena' }); return; }
        p.money = Math.max(0, Math.min(999999, m.set | 0));
        console.log('[dev]', p.name, '手动设置竞技金币 →', p.money);
        arenaShopSend(p);                     // 权威快照回包：客户端 HUD 自动跟上
      }
    } else if (m.type === 'devgive') {
      /* 开发者面板「召唤武器」：
         · item=helmet/armor   —— 直接发装备（竞技房走正式装备位，全场 refresh）；
         · item=frag/smoke/... —— 投掷物 +1（按雷种上限钳制；非竞技房只认手雷）；
         · wid + to=ground     —— 在发送者脚下生成一把满弹地上枪，全房可见；
         · wid + to=hand       —— 发到手上：竞技房补进持有名单并回权威快照，
                                  再回 devgiven 让客户端把枪装进槽位举起来。 */
      if (!p.room) return;
      const item = String(m.item || '');
      if (item === 'helmet' || item === 'armor'){
        if (item === 'helmet') p.helmet = true;
        else { p.armorMax = ARENA_ARMOR_MAX; p.armor = ARENA_ARMOR_MAX; }
        console.log('[dev]', p.name, '召唤', item === 'helmet' ? '头盔' : '护甲');
        sendTeams(p.room);                    // 装备变了全场刷新（别人算伤害要用）
        return;
      }
      if (ARENA_NADE_KINDS.indexOf(item) >= 0){
        if (!arenaIsRoom(p.room)){
          if (item !== 'frag'){ sendTo(p, { type:'devcoin', err:'noarena' }); return; }
          p.nades = Math.min(9, (p.nades | 0) + 1);
          sendTo(p, { type:'grenadecount', count: p.nades | 0 });
          console.log('[dev]', p.name, '召唤手雷 →', p.nades);
          return;
        }
        const k = item;
        const cap = arenaNadeCapOf(k);
        const cur = arenaNadeCountOf(p, k);
        if (cur >= cap){ sendTo(p, { type:'nadekindcount', knd:k, count:cur }); return; }
        arenaNadeSetOf(p, k, cur + 1);
        sendTo(p, { type:'nadekindcount', knd:k, count:cur + 1 });
        arenaShopSend(p);
        console.log('[dev]', p.name, '召唤投掷物', k, '→', cur + 1);
        return;
      }
      const wid = m.wid | 0;
      if (!(wid >= 0 && wid < GUN_COUNT) || wid === NADE_SLOT_SRV || wid === ARENA_KNIFE_SLOT) return;
      /* 图鉴枪（槽 5~7 = P2000 / 格洛克 / AK-47）在非竞技房默认不在客户端的 WEAPONS 里。
         召唤它之前先让全房把同一套图鉴枪补进槽位表，否则 gunspawn / devgiven 发下去的
         wid 在别人机器上是个空槽，枪型、枪模和伤害口径都会错位。竞技房本来就注入了，不发。 */
      if (wid >= 5 && !arenaIsRoom(p.room)){
        p.room.catalogOn = true;
        broadcast(p.room, { type:'devcatalog' });
      }
      let mag = m.mag | 0, res = m.res | 0;
      if (mag < 0 || mag > 250) mag = 30;
      if (res < 0 || res > 500) res = 90;
      if (m.to === 'ground'){
        /* 脚下直接生成：与 guntake 的 swap 落地同一套调用（胸口高度起、贴地停），
           gunGroundAt 内部广播 gunspawn，丢枪者自己也能收到并建实体。 */
        const py = +p.y || 0;
        gunGroundAt(p.room, p.x, p.z, wid, 'default', mag, res, p.x, py + 1.2, p.z, py + 0.30, 0, 0, 0);
        console.log('[dev]', p.name, '召唤枪械落地 slot', wid);
        return;
      }
      if (arenaIsRoom(p.room)){
        if (!Array.isArray(p.ownedGuns)) p.ownedGuns = [ARENA_KNIFE_SLOT];
        if (p.ownedGuns.indexOf(wid) < 0) p.ownedGuns.push(wid);
        arenaShopSend(p);                     // 名单变了：权威快照先对齐，防止下包 shop 清掉
      }
      sendTo(p, { type:'devgiven', wid, mag, res });
      console.log('[dev]', p.name, '召唤枪械上手 slot', wid);
    } else if (m.type === 'bansget') {
      // 大厅入口校验：点模式按钮时客户端来要一份最新封禁表（只回请求者）
      sendTo(p, { type:'bans', list: bansList() });
      sendTo(p, { type:'modes', policy: modePolicyPublic(), lock: modeLockPublic() });
    } else if (m.type === 'team') {
      // 玩家选择 / 取消队伍（仅选队阶段生效，服务端强制 5 人上限）
      if (!p.room) return;
      setTeam(p.room, p, m.team);
    } else if (m.type === 'bombstart') {
      // 开发者/房主按下 0：开始本局选队流程。mode 指定本局玩法（bomb/tdm）
      if (!p.room){ console.log('[net] bombstart 无房间，忽略'); return; }
      console.log('[net] bombstart', p.name, '房间', p.room.code, 'mode=' + (m.mode || 'bomb'));
      startBomb(p.room, m.mode);
    } else if (m.type === 'hoststart') {
      /* 自建房房主手动开局：不要求满人，只要求达到房主设定的最低人数。
         普通房间不接受这条报文——那边由服务端在凑齐 10 人时自动开局。 */
      if (!p.room) return;
      const room = p.room;
      if ((room.rtype || 'normal') !== 'custom') return;
      if (room.hostId !== id){ sendTo(p, { type:'hosterr', why:'只有房主可以开始' }); return; }
      if (room.bombPhase !== 'lobby') return;                 // 已经在选队/对局中
      /* 只统计"已经回到匹配"的人：还挂在结算界面上的不算数，
         否则房主一按开始就把还在看战绩的人拖进新一局。 */
      const ready = readyCount(room);
      if (ready < room.minP){
        sendTo(p, { type:'hosterr', why:'人数不足' });
        return;
      }
      if (ready < room.players.size){
        sendTo(p, { type:'hosterr', why:'还有 ' + (room.players.size - ready) + ' 人在结算界面' });
        return;
      }
      console.log('[net] hoststart', p.name, '房间', room.code, '人数', ready + '/' + room.minP);
      startBomb(room, room.gameMode || 'bomb');
    } else if (m.type === 'bombstop') {
      // 重置回大厅（未开局）
      if (!p.room) return;
      stopBomb(p.room);
    } else if (m.type === 'bombdrop') {
      // 主动丢包：落点由客户端算（身前 0.9m），但不能离他本人太远
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;
      let dx = +m.x || 0, dy = +m.y || 0, dz = +m.z || 0;
      if (Math.hypot(dx - p.x, dz - p.z) > 6){ dx = p.x; dy = p.y; dz = p.z; }  // 离谱就直接丢在脚下
      bombDropAt(p.room, id, dx, dy, dz);
    } else if (m.type === 'bombtake') {
      // 捡包：能不能捡以服务端状态为准，距离由客户端判（防作弊后续再加）
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;
      bombTake(p.room, p);
    } else if (m.type === 'bombplant') {
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;
      bombPlant(p.room, p, m.site, m.x, m.y, m.z);
    } else if (m.type === 'bombdefuse') {
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;
      bombDefuse(p.room, p);
    } else if (m.type === 'bombact') {
      /* 下包/拆包动作开始/结束：纯表演同步，让同房间其他人看到"他蹲下在装东西"。
         真正的下包/拆包判定仍由 bombplant / bombdefuse 权威处理，这里绝不碰任何状态。 */
      if (!p.room) return;
      if (p.room.bombPhase !== 'play') return;
      broadcast(p.room, { type:'bombact', id,
        act:(m.act === 'stop' ? 'stop' : 'start'),
        kind:(m.kind === 'defuse' ? 'defuse' : 'plant') }, p);
    } else if (m.type === 'grenadetake') {
      // 捡手雷：地上才有、距离 3m 内、随身没满 2 颗 —— 服务端权威判定。
      // 拒绝时必须回包重同步（随身数量/雷状态），不能静默 return：
      // 否则客户端端着旧状态，地上的雷显示"能捡"却怎么按 F 都没反应。
      if (!p.room || p.room.bombPhase !== 'play' || p.dead) return;
      if (arenaIsRoom(p.room) && p.room.bombWinner) return;   // 回合空白期冻结物品
      const n = p.room.nades.find(o => o.id === (m.id | 0));
      if (!n) return;
      if (n.state !== 'ground'){ sendTo(p, { type: 'grenadestate', id: n.id, state: n.state, holder: n.holder }); return; }
      /* 3m 内可捡；刚抛出去还在飞的 1.5s 内，站在「起点→落点」这条线上 3m 内也算，
         这样空中接雷不会被落点距离判死（与丢枪同款判定） */
      let canTake = Math.hypot(n.x - p.x, n.z - p.z) <= 3;
      if (!canTake && n.sx != null && (Date.now() - (n.t || 0)) < 1500){
        canTake = segDistXZ(p.x, p.z, n.sx, n.sz, n.x, n.z) <= 3;
      }
      if (!canTake){ sendTo(p, { type: 'grenadecount', count: p.nades | 0 }); return; }
      /* 捡起来给哪一种：地上实体自己记了雷种（死亡掉落 / 传递都会带） */
      const knd = (n.knd === 'smoke' || n.knd === 'flash' || n.knd === 'molotov') ? n.knd : 'frag';
      if (arenaIsRoom(p.room)){
        /* 竞技：上限按雷种判（手雷1 / 烟雾1 / 闪光2 / 燃烧瓶1） */
        const cap = arenaNadeCapOf(knd);
        const cur = arenaNadeCountOf(p, knd);
        if (cur >= cap){
          sendTo(p, { type:'nadekindcount', knd, count: cur });
          return;
        }
        n.state = 'held'; n.holder = id;
        arenaNadeSetOf(p, knd, cur + 1);
        broadcast(p.room, { type: 'grenadestate', id: n.id, state: 'held', holder: id });
        sendTo(p, { type:'nadekindcount', knd, count: cur + 1 });
        arenaShopSend(p);
        return;
      }
      if ((p.nades | 0) >= 2){
        sendTo(p, { type: 'grenadecount', count: p.nades | 0 });
        return;
      }
      n.state = 'held'; n.holder = id;
      p.nades = (p.nades | 0) + 1;
      broadcast(p.room, { type: 'grenadestate', id: n.id, state: 'held', holder: id });
      sendTo(p, { type: 'grenadecount', count: p.nades });
    } else if (m.type === 'grenadepass') {
      // G 键传递：把随身手雷轻抛给队友捡（不引爆）。
      // 落点照实采用客户端按真实物理预演上报的结果，正常跳跑/隔墙丢远（≤20m）不再吸回脚下；
      // 反作弊改由下方初速上限（16m/s）兜底，旧版「>8m 吸回脚下」会把远投错误地拉回投掷者。
      if (!p.room || p.room.bombPhase !== 'play') return;
      /* 传递的雷种跟客户端一致：烟雾/闪光/燃烧瓶不能被当成破片手雷扣数、落地变错模型 */
      const knd0 = (m.knd === 'smoke' || m.knd === 'flash' || m.knd === 'molotov') ? m.knd : 'frag';
      if (arenaIsRoom(p.room)){
        if (arenaNadeCountOf(p, knd0) <= 0) return;
      } else if (p.room.rtype === 'neighbor'){
        /* 吃鸡投掷物是客户端拾取制，服务端不拿旧的手雷数拦；地面实体照样全房广播 */
      } else if ((p.nades | 0) <= 0) return;
      let dx = +m.x || 0, dz = +m.z || 0;
      /* 只兜底"非有限或离场中心 >200m"的明显异常值（防伪造远处雷）；200m 远超任何地图 */
      if (!isFinite(dx) || !isFinite(dz) || Math.hypot(dx, dz) > 200){ dx = p.x; dz = p.z; }
      /* 抛出起点/初速：与丢枪同款钳制，各端据此复现同一条抛物线 */
      let sx = +m.sx || 0, sy = +m.sy || 0, sz = +m.sz || 0;
      let fl = null;
      if (Math.abs(sx) > 0.01 || Math.abs(sz) > 0.01){
        /* 出手点照实采用客户端上报（即出手那一刻的位置），不再钳回脚下；只兜底非有限/离场中心 >200m */
        if (!isFinite(sx) || !isFinite(sz) || Math.hypot(sx, sz) > 200){ sx = p.x; sy = 1.2; sz = p.z; }
        let vx = +m.vx || 0, vy = +m.vy || 0, vz = +m.vz || 0;
        if (Math.hypot(vx, vy, vz) > 16){ vx = 0; vy = 0; vz = 0; }
        fl = { sx, sy: (sy > 0 && sy < 80) ? sy : 1.2, sz, vx, vy, vz };
      }
      if (arenaIsRoom(p.room)) spendThrowable(p, knd0);
      else if (p.room.rtype === 'neighbor'){
        const cur = arenaNadeCountOf(p, knd0);
        if (cur > 0) arenaNadeSetOf(p, knd0, cur - 1);
      } else {
        p.nades--;
        sendTo(p, { type: 'grenadecount', count: p.nades });
      }
      nadeGroundAt(p.room, dx, dz, m.gskin, fl, knd0);
    } else if (m.type === 'deathdrop') {
      /* 竞技房 / 吃鸡房死亡掉枪（刀不掉，其它枪都掉）。
         服务端没有每把枪的弹匣/备弹，弹药由客户端在自己阵亡那一刻如实上报；
         服务端校验数量与范围后按枪生成地面实体（gunspawn 全房广播，同步由这条链路保证），
         再把掉掉的枪从 ownedGuns 移除 —— 下回合 arenaIssuePistols 才会补发手枪。 */
      if ((!arenaIsRoom(p.room) && p.room.rtype !== 'neighbor') || !p.dead) return;
      const arr = Array.isArray(m.guns) ? m.guns.slice(0, 8) : null;
      if (!arr || !arr.length) return;
      const dropped = [];
      for (const g of arr){
        if (!g || typeof g !== 'object') continue;
        const wid = g.wid | 0;
        if (wid < 0 || wid >= GUN_COUNT || wid === NADE_SLOT_SRV || wid === ARENA_KNIFE_SLOT) continue;
        /* 服务端权威第二道闸：上报的枪必须真的在这名玩家的 ownedGuns 里。
           客户端状态再怎么被别的模式污染，也变不出地上凭空多出来的枪。 */
        if (arenaIsRoom(p.room) && (!Array.isArray(p.ownedGuns) || p.ownedGuns.indexOf(wid) < 0)) continue;
        let dx = +g.x, dz = +g.z;
        if (!isFinite(dx) || !isFinite(dz) || Math.hypot(dx, dz) > 200){ dx = p.x; dz = p.z; }
        const mag = Math.max(0, Math.min(200, g.mag | 0));
        const res = Math.max(0, Math.min(400, g.res | 0));
        const a = Math.random() * Math.PI * 2, rr = 0.6 + Math.random() * 0.9;
        gunGroundAt(p.room, dx + Math.cos(a) * rr, dz + Math.sin(a) * rr, wid,
                    String(g.skin || 'default'), mag, res);
        dropped.push(wid);
      }
      if (dropped.length){
        if (Array.isArray(p.ownedGuns)){
          p.ownedGuns = p.ownedGuns.filter(s => dropped.indexOf(s) < 0);
        }
        console.log('[arena]', p.name, '阵亡掉枪：槽', dropped.join(','));
      }
    } else if (m.type === 'gundrop') {
      // 丢枪：槽位 0-3 合法、皮肤过白名单、落点钳制 → 全房广播新地面实体
      // （丢枪者自己也会收到 gunspawn，端上据它把实体建出来）
      /* 丢枪：槽位 0-3 合法、皮肤过白名单、落点钳制 → 全房广播新地面实体
         （丢枪者自己也会收到 gunspawn，端上据它把实体建出来）
         竞技房买枪定格期也允许丢枪（用户要求：定身 10 秒可以丢枪、捡枪） */
      if (!p.room) return;
      if (arenaIsRoom(p.room) && p.room.bombWinner) return;   // 回合空白期冻结物品
      if (p.room.bombPhase !== 'play' &&
          !(arenaIsRoom(p.room) && p.room.bombPhase === 'lock')) return;
      if (roomIsGunDropBlocked(p.room)) return;   // 木板对掏/武器进阶：丢枪破坏模式逻辑
      const wid = m.wid | 0;
      if (wid < 0 || wid >= GUN_COUNT || wid === NADE_SLOT_SRV || wid === ARENA_KNIFE_SLOT) return;
      /* 竞技房第三道闸：丢的枪必须真的在 ownedGuns 里；丢出去 = 不再持有。
         没有的枪丢不出实体，持有名单也绝不会被客户端状态污染。 */
      if (arenaIsRoom(p.room)){
        if (!Array.isArray(p.ownedGuns) || p.ownedGuns.indexOf(wid) < 0) return;
        p.ownedGuns = p.ownedGuns.filter(s => s !== wid);
      }
      /* 落点照实采用客户端上报——正常跳跑/隔墙丢远（≤20m）不再吸回脚下；
         只兜底"非有限或离场中心 >200m"的明显异常值（防伪造远处飞枪）。 */
      let dx = +m.x || 0, dz = +m.z || 0;
      if (!isFinite(dx) || !isFinite(dz) || Math.hypot(dx, dz) > 200){ dx = p.x; dz = p.z; }
      let sx = +m.sx || 0, sy = +m.sy || 0, sz = +m.sz || 0;
      if (!isFinite(sx) || !isFinite(sz) || Math.hypot(sx, sz) > 200){ sx = p.x; sy = 1.2; sz = p.z; }
      /* 落点高度与初速同样过一遍：高度必须在地图合理范围，速度上限 16m/s
         （仰头高抛 + 跑跳惯性叠满约 15m/s，别再压掉飞行动画） */
      let dy = +m.y;
      if (!isFinite(dy) || dy < -5 || dy > 80) dy = undefined;
      let vx = +m.vx || 0, vy = +m.vy || 0, vz = +m.vz || 0;
      if (Math.hypot(vx, vy, vz) > 16){ vx = 0; vy = 0; vz = 0; }
      gunGroundAt(p.room, dx, dz, wid, String(m.skin || 'default'), m.mag|0, m.res|0,
        sx, sy, sz, dy, vx, vy, vz);
    } else if (m.type === 'guntake') {
      // 捡枪：地上才有、3m 内 —— 权威判定；swap = 槽里已有枪，换下来丢在原地（PUBG 式）
      // 竞技房买枪定格期也允许捡枪
      if (!p.room || (p.room.bombPhase !== 'play' &&
          !(arenaIsRoom(p.room) && p.room.bombPhase === 'lock')) || p.dead) return;
      if (arenaIsRoom(p.room) && p.room.bombWinner) return;   // 回合空白期冻结物品
      if (roomIsGunDropBlocked(p.room)) return;
      const gi = p.room.groundGuns.findIndex(o => o.id === (m.id | 0));
      if (gi < 0) return;
      const g = p.room.groundGuns[gi];
      /* 3m 内可捡；枪还在飞（出手后 1.5s 内）时，站在"出手点→落点"这条线上
         3m 内也算 —— 不然空中接枪永远被落点距离判死。 */
      let canTake = Math.hypot(g.x - p.x, g.z - p.z) <= 3;
      if (!canTake && g.sx != null && (Date.now() - (g.t || 0)) < 1500){
        canTake = segDistXZ(p.x, p.z, g.sx, g.sz, g.x, g.z) <= 3;
      }
      if (!canTake) return;
      p.room.groundGuns.splice(gi, 1);
      broadcast(p.room, { type: 'gungone', id: g.id });
      const sw = m.swap;
      if (arenaIsRoom(p.room)){
        /* 竞技房：持有名单跟着真实状态走 —— 捡到手的进名单，换下地的出名单。
           名单歪了会连锁污染：手枪补发漏发、买枪判定"已拥有"、死亡掉枪凭空。 */
        if (!Array.isArray(p.ownedGuns)) p.ownedGuns = [];
        if (sw && typeof sw === 'object'){
          const swid0 = sw.wid | 0;
          if (swid0 >= 0 && swid0 < GUN_COUNT && swid0 !== NADE_SLOT_SRV && swid0 !== ARENA_KNIFE_SLOT)
            p.ownedGuns = p.ownedGuns.filter(s => s !== swid0);
        }
        if (g.wid !== ARENA_KNIFE_SLOT && p.ownedGuns.indexOf(g.wid) < 0) p.ownedGuns.push(g.wid);
        arenaShopSend(p);                     // 名单变了：回一份权威快照对齐
      }
      if (sw && typeof sw === 'object'){
        const swid = sw.wid | 0;
        if (swid >= 0 && swid < GUN_COUNT && swid !== NADE_SLOT_SRV){
          /* 换下来的枪从胸口高度落到脚边：sy 用本人真实高度（旧代码写死 1.2，
             在二楼换枪会把枪丢到一楼地面），y 直接给脚下高度 */
          const py = +p.y || 0;
          gunGroundAt(p.room, p.x, p.z, swid, String(sw.skin || 'default'), sw.mag|0, sw.res|0,
            p.x, py + 1.2, p.z, py + 0.30, 0, 0, 0);
        }
      }
      sendTo(p, { type: 'guntaken', wid: g.wid, skin: g.skin, mag: g.mag, res: g.res });
    } else if (m.type === 'grenadethrow') {
      // 飞行轨迹转发给同房间其他人：客户端用同一套物理做纯表现模拟（能看见雷飞/弹跳/落地）。
      // used=1 同时扣投掷者随身数量——旧版从不扣，服务端一直以为投掷者满载 2 颗：
      // 按 F 捡雷被 >=2 静默拒绝（"有雷却捡不起来"），掉线时 dropPlayerNades
      // 又把这两颗幽灵雷散落在投掷位置（不是雷的落点）。
      if (!p.room || p.room.bombPhase !== 'play') return;
      if (m.used) spendThrowable(p, m.knd);
      broadcast(p.room, m, p);
    } else if (m.type === 'grenadeuse') {
      // 手里捂炸：雷没出手但同样消耗一颗，同步扣数（无轨迹，不转发）
      if (!p.room || p.room.bombPhase !== 'play') return;
      spendThrowable(p, m.knd);
    } else if (m.type === 'grenadeflash') {
      /* 闪光弹起爆：不结算伤害，只把爆点广播给全场（各端自己算致盲）。
         投掷者本地已经闪过了，所以不回给他。 */
      if (!p.room || p.room.bombPhase !== 'play') return;
      broadcast(p.room, { type:'grenadeblast', kind:'flash',
                          x:+m.x||0, y:+m.y||0, z:+m.z||0 }, p);
    } else if (m.type === 'grenadesmoke') {
      /* 烟雾弹拉罐：不结算任何伤害，只把喷烟点广播给全场（各端自己生成烟云）。
         投掷者自己不收这包 —— 他本地已经喷过了。 */
      if (!p.room || p.room.bombPhase !== 'play') return;
      broadcast(p.room, { type:'grenadeblast', kind:'smoke',
                          x:+m.x||0, y:+m.y||0, z:+m.z||0 }, p);
    } else if (m.type === 'revivestart') {
      /* 吃鸡救援：队友贴身按住 F → 服务端起一条 10 秒读条（进度由 250ms tick 推进）。
         这里只负责校验与建立状态；目标死亡/距离拉远/不同队都会在 tick 里自动取消。 */
      const room = p.room;
      if (!room || room.rtype !== 'neighbor' || room.bombPhase !== 'play' || room.nbEnded) return;
      if (p.dead || p.downed) return;
      const t = room.players.get(m.target);
      if (!t || t.dead || !t.downed) return;
      if (p.team && t.team && p.team !== t.team) return;
      if (Math.hypot((p.x || 0) - (t.x || 0), (p.z || 0) - (t.z || 0)) > NB_REVIVE_DIST) return;
      if (t.rv && t.rv.by !== p.id) return;          // 别人正在救同一个目标：不抢
      for (const o of room.players.values()) if (o.rv && o.rv.by === p.id && o !== t) o.rv = null;
      t.rv = { by: p.id, ms: 0 };
      broadcast(room, { type:'reviveprog', id: t.id, by: p.id, prog: 0 });
    } else if (m.type === 'revivestop') {
      const room = p.room;
      if (!room || room.rtype !== 'neighbor') return;
      for (const t of room.players.values()) if (t.rv && t.rv.by === p.id) neighborReviveCancel(room, t);
    } else if (m.type === 'grenadefire') {
      /* 燃烧瓶摔碎：铺一片火。火区是服务端唯一的灼烧伤害来源；
         投掷者本地已经铺过画面，这里只广播给其他人。吃鸡同样要生效。 */
      if (!p.room || p.room.bombPhase !== 'play') return;
      if (!arenaIsRoom(p.room) && p.room.rtype !== 'neighbor') return;
      const x = +m.x || 0, y = +m.y || 0, z = +m.z || 0;
      const r = Math.max(1, Math.min(6, +m.r || ARENA_FIRE_R));
      const dur = Math.max(2, Math.min(15, +m.dur || ARENA_FIRE_DUR));
      arenaFireAdd(p.room, x, y, z, r, dur, p);
      broadcast(p.room, { type:'grenadeblast', kind:'firezone',
                          x, y, z, r, dur }, p);
      console.log('[arena]', p.name, '燃烧瓶铺火', r + 'm', dur + 's');
    } else if (m.type === 'grenadeboom') {
      // 爆炸结算请求：服务端按爆炸点对全场玩家结算（含投掷者自己的自伤），并向其他人广播爆炸特效
      if (!p.room || p.room.bombPhase !== 'play') return;
      grenadeBoom(p.room, p, +m.x || 0, +m.y || 1, +m.z || 0, m.boom, m.knd);
    } else if (m.type === 'maplos') {
      /* 客户端上交本图碰撞盒（手雷隔墙免伤要用，服务端自己生成不出地图几何）。
         只收形状合法、数值在合理范围内的表；服务端永远自己算距离和遮挡，
         客户端无法通过这条报文直接改伤害结果（顶多能自报一份残缺的表，
         那也只是退回"不遮挡"的老行为，不会造成额外伤害）。 */
      const room = p.room;
      if (!room) return;
      if (Date.now() - (p.losAt || 0) < 1000) return;             // 防刷
      if (typeof m.map === 'string' && m.map !== room.map) return; // 报的不是本房间的图
      const b = Array.isArray(m.boxes) ? m.boxes : null;
      if (!b || b.length < 6 || (b.length % 6) !== 0 || b.length > 90000) return;
      const arr = new Array(b.length);
      for (let i = 0; i < b.length; i++){
        const v = +b[i];
        if (!isFinite(v) || v < -600 || v > 600) return;
        arr[i] = Math.round(v * 100) / 100;
      }
      p.losAt = Date.now();
      room.los = arr;
      room.losMap = room.map;
      /* 回执：客户端收到它就知道"这台服务端认识遮挡表"。
         没有这条回执 = 服务端还是旧版本，隔墙免伤不会生效（排查用）。 */
      sendTo(p, { type: 'losready', n: arr.length / 6 });
      console.log('[nade] 房间', room.code, '遮挡表已接收', arr.length / 6, '盒 · map=' + room.map);
    } else if (m.type === 'bombsync') {
      /* 客户端面板打开/阶段异常时主动查询权威状态，避免因为漏包/旧状态
         一直停在"定格"画面上。只回给请求者，不打扰其他人。 */
      const room = p.room;
      if (!room) return;
      sendTo(p, Object.assign(
        { type:'bombphase', phase: room.bombPhase, mode: room.gameMode || 'bomb',
          tdmA: room.tdm ? room.tdm.a : 0, tdmB: room.tdm ? room.tdm.b : 0,
          tdmTarget: TDM_TARGET,
          tdmLeft: room.tdm ? Math.max(0, room.tdm.endsAt - Date.now()) : 0 },
        { selEnd: room.teamSelEnd, lockEnd: room.teamLockEnd,
          selLeft:  room.teamSelEnd  ? Math.max(0, room.teamSelEnd  - Date.now()) : 0,
          lockLeft: room.teamLockEnd ? Math.max(0, room.teamLockEnd - Date.now()) : 0 }));
      sendTo(p, teamsPayload(room));   // 只回给请求者，不打扰同房间其他人
      sendTo(p, bombPayload(room, 'sync'));
    } else if (m.type === 'quit') {
      /* 玩家主动离开房间（返回大厅 / 退出对局）：不是掉线，关连接时不做原地保留 */
      p.leaveIntent = true;
      try { ws.close(); } catch (_e) {}
    } else if (m.type === 'chat') {
      /* 聊天发言：转发给同房间所有玩家（含发送者自己），各端统一在屏幕左侧渲染。
         文本截断到 140 字并去掉首尾空白，空消息不转发。 */
      if (!p.room) return;
      const text = String(m.text || '').slice(0, 140).trim();
      if (!text) return;
      broadcast(p.room, { type: 'chat', id, name: p.name, text });
    }
  });
  ws.on('close', () => {
    if (p.social && p.seat){
      const set = SOCIAL_SOCKETS.get(p.seat);
      if (set){ set.delete(ws); if (!set.size) SOCIAL_SOCKETS.delete(p.seat); }
    }
    if (!p.room) return;
    const room = p.room;
    /* 迟到的旧连接 close：这个实体已经被新连接接管（重连/刷新竞态），
       绝不能按"离开"处理，否则会把刚接回来的人从房里删掉。 */
    {
      const cur = room.players.get(id);
      if (cur && cur !== p) return;
    }
    /* ---------- 对局中掉线：原地保留，直到本局结束 ----------
       人不再"一断线就从场上消失"：位置/血量/队伍/击杀全部冻结在原地，
       其他人可以正常打他、伤害照常结算；他自己刷新回来会直接接管这个实体
       （见 hello 的 resume 分支），不用重新点开始游戏。
       训练房/娱乐场没有"一局"的概念（matchRunning 永远为 true），
       不能跟着保留，否则人会永远挂在房里占位。 */
    if (isRetainableMatch(room) && !p.leaveIntent && room.players.get(id) === p) {
      p.offline = true;
      p.offlineAt = Date.now();
      p.ws = null;
      broadcast(room, { type: 'players', players: playerList(room) });
    broadcastNeighborAlive(room);
      sendRoomInfo(room);
      console.log('[net] 掉线保留', id, p.name, '房间', room.code, '（本局结束前不消失）');
      /* 最后一个活人也走了 = 整间房已经没人了（全都刷新/退出）：
         直接销毁，别让先回来的那个人把这间"空房"又救活。 */
      if (!hasLivePlayer(room) && (!room.specs || !room.specs.size)) {
        purgeOffline(room);
        destroyRoom(room);
      }
      return;
    }
    if (room.players.delete(id)) {
      releaseCar(room, id);
      /* 开飞机的人掉线：从乘员队列移除；若他是驾驶者，下一位自动接手 */
      const wasPlanePilot = String(room.planePilot) === String(id);
      planeRiderDrop(room, id);
      if (wasPlanePilot){
        planePromote(room);
        sendPlanePilotAll(room);
        broadcast(room, planeStateMsg(room));
      }
      if (room.settled) room.settled.delete(id);   // 走了的人不再占"未回匹配"的位置
      broadcast(room, { type: 'leave', id });
      broadcast(room, { type: 'players', players: playerList(room) });
    broadcastNeighborAlive(room);
      sendTeams(room);   // 有人离开，立即同步两队人数，避免面板显示幽灵成员
      /* 房主掉线：顺延给房里下一个人，否则自建房再没人能开局 */
      if (room.hostId === id) {
        const nx = room.players.values().next().value;
        room.hostId = nx ? nx.id : null;
      }
      sendRoomInfo(room);
      /* 持包人掉线：包掉在他最后的位置，别让炸弹跟着人一起消失 */
      if (room.bomb && ['A','B'].some(t => room.bomb[t] && room.bomb[t].holder === id)) bombDropAt(room, id, p.x, p.y, p.z);
      /* 掉线的人随身手雷也原地散落 */
      if (room.bombPhase === 'play') dropPlayerNades(room, p);
      /* 召唤者走了：他名下那批机兵没人模拟，全部撤掉并通知其他人 */
      {
        const gone = [];
        for (const rec of room.bots.values()) if (rec.owner === id) gone.push(rec.s);
        if (gone.length){
          for (const s of gone) room.bots.delete(id + ':' + s);
          broadcast(room, { type:'botdespawn', o:id, s:gone });
        }
      }
      console.log('[net] leave', id, '房间', room.code, '在线', room.players.size);
      /* 有人离开可能刚好让房间"人数够且全员已回匹配"（例如那个一直挂在结算界面的人退了）：
         补一次自动开局判定，别让剩下的人等到下一个 2 秒值班才开。 */
      maybeAutoStart(room);
      /* 单房间锁定：空出来的位置立刻随机让一名观战者转正 */
      promoteSpec(room);
    } else if (room.specs && room.specs.delete(id)) {
      /* 观战者自己走了：只记日志，不广播（他本来就不在场上） */
      if (room.specsCount !== undefined) room.specsCount = room.specs.size;
      console.log('[net] 观战者离开', id, '房间', room.code, '剩余观战', room.specs.size);
    }
    // 房间空了就回收，避免空房间永远占着计时器
    if (room.players.size === 0) destroyRoom(room);
  });
});

// 每秒推送一次倒计时（按房间）。回合进行中推 timeLeft；结算间歇期推 interLeft，
// 保证"多少秒后开局"也由服务端说了算，客户端只负责显示。
setInterval(() => {
  for (const room of rooms.values()) {
    /* 全员掉线：场上已经没有任何活人，这局名存实亡 —— 回收房间，
       别让离线实体和计时器永远挂着。只要还有一个人在线，其他人就一直保留。 */
    if (!room.train && room.players.size) {
      let allOff = true;
      for (const p of room.players.values()) { if (!p.offline) { allOff = false; break; } }
      if (allOff) {
        purgeOffline(room);
        destroyRoom(room);
        console.log('[net] 房间', room.code, '全员掉线，已回收');
        continue;
      }
    }
    /* 掉线保留的人死了也要按正常节奏复活，否则"退出去"等于多一条命。
       竞技房是一回合一条命，不在这里复活（等下一回合统一复位）；
       吃鸡是一条命淘汰制，更不能让掉线玩家定时复活。 */
    if (room.matchRunning && room.bombPhase === 'play' && !arenaIsRoom(room) && room.rtype !== 'neighbor'){
      const now = Date.now();
      const waitMs = ((room.gameMode || 'bomb') === 'tdm') ? OFFLINE_RESPAWN_TDM_MS : OFFLINE_RESPAWN_MS;
      for (const p of room.players.values()){
        if (!p.offline || !p.dead){ p._offlineDeadAt = 0; continue; }
        if (!p._offlineDeadAt){ p._offlineDeadAt = now; continue; }
        if (now - p._offlineDeadAt < waitMs) continue;
        p._offlineDeadAt = 0;
        p.dead = false; p.downHp = 0; p.downed = false; p.hp = 100;
        p.armor = 50;
        p.shieldUntil = now + SPAWN_SHIELD_MS;
        broadcast(room, { type:'hp', id:p.id, hp:p.hp, armor:p.armor | 0 });
        /* 原地复活：位置保持掉线前的点，其他人那边解除尸体姿态 */
        broadcast(room, { type:'alive', id:p.id, shield:SPAWN_SHIELD_MS,
          x:p.x, y:p.y, z:p.z }, p);
      }
    }
    if (room.matchRunning) {
      /* 联机训练房没有计时/胜负：matchEndsAt=0 会让 leftSec 变负数，
         不做这层排除的话每秒都会命中 endMatch，训练房进去就结算。 */
      const left = (MATCH_TIME > 0 && !room.train) ? leftSec(room) : 0;
      broadcast(room, { type: 'tick', timeLeft: left, running: true, build: BUILD, matchTime: room.train ? 0 : MATCH_TIME });
      if (MATCH_TIME > 0 && !room.train && left <= 0) endMatch(room);
      /* 竞技回合 2 分钟倒计时：没下包就超时 → 防守方（无弹方）胜。
         下包后 roundEndsAt 已被清零，顶部倒计时改由 40 秒引信接管。 */
      if (room.rtype === 'arena' && room.bombPhase === 'play' && !room.bombWinner && room.roundEndsAt){
        const rl = room.roundEndsAt - Date.now();
        broadcast(room, { type:'tick', timeLeft: 0, running:true, build: BUILD,
                          matchTime: MATCH_TIME, roundLeft: Math.max(0, Math.ceil(rl / 1000)) });
        if (rl <= 0){
          const atk = arenaAttackTeam(room);
          const def = atk === 'A' ? 'B' : 'A';
          room.bombWinner = def; room.bombReason = 'timeout';
          bombScoreRound(room, def);
          bombBroadcast(room, 'roundend', { winner: def, reason: 'timeout' });
          bombScheduleNext(room);
          console.log('[bomb] 竞技回合超时，防守方', def, '胜，房间', room.code);
        }
      }
      /* 手雷定时刷新：开局（play 阶段）后每 30 秒一颗，服务端权威位置 */
      if (room.bombPhase === 'play'){
        /* 吃鸡倒地流血：每秒 +1，100 秒流干淘汰（倒地还能爬、能被救，但会一直掉） */
        if (room.rtype === 'neighbor' && !room.nbEnded){
          for (const p of room.players.values()){
            if (!p.downed || p.dead) continue;
            p.downHp = (p.downHp || 0) + NB_BLEED_PER_SEC;
            if (p.downHp >= 100) neighborEliminate(room, p, null, '倒地流血', null, false);
            else sendTo(p, { type:'downhp', victim:p.id, downHp:p.downHp });
          }
        }
        /* 竞技：燃烧瓶火区每秒结算一次灼烧（站着 15/s，离开后 5/s 持续 5 秒）。
           吃鸡用同一套火区结算，燃烧瓶才能真的造成伤害。 */
        if (arenaIsRoom(room) || room.rtype === 'neighbor') arenaFireTick(room);
        room.nadeT = (room.nadeT == null) ? 30 : room.nadeT - 1;
        if (room.nadeT <= 0){ room.nadeT = 30; spawnNadeServer(room); }
      }
    } else if (room.interEndsAt) {
      broadcast(room, { type: 'tick', running: false, interLeft: Math.max(0, Math.ceil((room.interEndsAt - Date.now()) / 1000)) });
    }
  }
}, 1000);

/* 端口被占用时给出可执行的排查提示，而不是抛一堆栈让 pm2 无限重启刷屏。
   多人游戏最常见的情况就是"已经有一个实例在跑了，又启动了第二个"。 */
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[net] 端口 ${PORT} 已被占用，本进程没有启动。`);
    console.error('[net] 最可能的原因：本游戏已经有一个实例在运行。');
    console.error('[net] 排查：  pm2 list                # 看有没有重复的 game 进程');
    console.error('[net] 处理：  pm2 delete <重复的进程名>   # 只删重复的那个，别用 pm2 delete all');
    console.error('[net] 换端口：PORT=1009 pm2 start server.js --name game1009');
  } else {
    console.error('[net] 服务启动失败：', e.message);
  }
  process.exit(1);
});
server.listen(PORT, () => console.log(
  `[net] 启动版本=${BUILD}（房间版） 回合时长=${MATCH_TIME > 0 ? MATCH_TIME + 's' : '不限时'}  ws=/ws  http://localhost:${PORT}`));

/* 诊断：每 5 秒打印各房间真正转发出去的 pstate 数量。
   配合客户端的 [net-diag] 日志可以立刻分清：
   服务端没在发 / 发了但客户端没收到 / 收到了但频率不对。 */
setInterval(() => {
  for (const [code, room] of rooms){
    const n = room.pstateN || 0;
    if (n > 0){
      room.pstateN = 0;
      console.log('[net-diag] 房间', code, '转发 pstate', n, '个/5s（≈' + (n/5).toFixed(1) + '/s）  在线', room.players.size);
    }
  }
  SERVER_STAT.pstateRate = Math.round((SERVER_STAT.pstateN || 0) / 5);
  SERVER_STAT.pstateN = 0;
  /* 优先用整机网卡出口增量（含 TCP 重传、HTTP、反向代理、SSH 等全部流量），
     读不到再回退到本进程发送字节。 */
  const _nic = readNicTx();
  let _bytes5 = SERVER_STAT.bwBytes || 0;
  if (_nic != null && SERVER_STAT.nicTx != null && _nic >= SERVER_STAT.nicTx) _bytes5 = _nic - SERVER_STAT.nicTx;
  if (_nic != null) SERVER_STAT.nicTx = _nic;
  /* 60 秒滑动平均（12 个 5 秒桶）：5 秒瞬时值回到大厅时早就归零了，根本看不到。
     保留 3 位：单人 30Hz 只有约 0.03 Mbps，用 2 位会被抹成 0.00。 */
  SERVER_STAT.bwBuckets.push(_bytes5);
  if (SERVER_STAT.bwBuckets.length > 12) SERVER_STAT.bwBuckets.shift();
  const _bwN = SERVER_STAT.bwBuckets.length;
  const _bwSum = SERVER_STAT.bwBuckets.reduce(function(a, x){ return a + x; }, 0);
  SERVER_STAT.bw = +(_bwSum * 8 / (Math.max(1, _bwN) * 5) / 1e6).toFixed(3);
  SERVER_STAT.bwBytes = 0;
}, 5000);

/* ===== 连接健康检查（每 5 秒）=====
   TCP 半开时，服务端照样能 send、浏览器照样能发，但两边都收不到，
   往往要十几分钟才报 close。期间这条连接会一直占着房间名额（1V1/2V2 只有 2 个位），
   重连的玩家被判定"房间已满"而进不来 —— 表现就是"对面定住不动、我打他不掉血"。
   这里用 WebSocket 协议层 ping：连续两个周期（≈10 秒）没回 pong 就强制断开，
   close 事件会走已有的清理逻辑（广播 leave、释放房间名额）。 */
setInterval(() => {
  for (const client of wss.clients){
    if (client.isAlive === false){
      console.log('[net] 连接无响应，强制断开（半开连接清理）');
      try { client.terminate(); } catch(_e){}
      continue;
    }
    client.isAlive = false;
    try { client.ping(); } catch(_e){}
  }
}, 5000);
