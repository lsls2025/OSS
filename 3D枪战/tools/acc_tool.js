#!/usr/bin/env node
'use strict';
/* ============================================================================
   账号 / 数据维护工具（跨平台，服务器上直接 node 跑）
   ----------------------------------------------------------------------------
   目录约定（和服务端完全一致，不用另配）：
     · 数据目录 data/            = server.js 同级
     · 备份目录 battle_backup/   = server.js 上一级（可用 BATTLE_BACKUP_DIR 覆盖）
     · 服务端自动写的三槽快照    = battle_backup/accounts.backup.{1,2,3}.json
     · 本工具的手动快照          = battle_backup/manual/<时间戳>/

   命令：
     node tools/acc_tool.js list                  列出所有备份槽 + 当前 data 状态
     node tools/acc_tool.js check <文件>          校验单个文件（JSON、账号数、重复 ID、孤立 token）
     node tools/acc_tool.js backup [备注]          把整个 data/ 手动快照一份（不占用三槽）
     node tools/acc_tool.js restore-acc <文件>     恢复账号库（会先把当前库另存）
     node tools/acc_tool.js restore-all <目录>     恢复整个 data 目录
     node tools/acc_tool.js use-latest             自动挑"最全最新"的槽位恢复账号库
     node tools/acc_tool.js prune [份数]           清理手动快照，只留最近 N 份（默认 14）

   所有写操作之前都会先把现有文件另存成 pre-restore-*，不会在恢复过程中把
   唯一的一份数据搞没。恢复后必须重启 server.js，它才重新读盘。
   ============================================================================ */

const fs = require('fs');
const path = require('path');

const PROJECT = path.join(__dirname, '..');
/* 和服务端同一套规则：默认项目上一层 data/，BATTLE_DATA_DIR 可覆盖 */
const DATA_DIR = process.env.BATTLE_DATA_DIR
  ? path.resolve(process.env.BATTLE_DATA_DIR)
  : path.join(PROJECT, '..', 'data');
const ACCOUNTS = path.join(DATA_DIR, 'accounts.json');
const BACKUP_DIR = process.env.BATTLE_BACKUP_DIR
  ? path.resolve(process.env.BATTLE_BACKUP_DIR)
  : path.join(PROJECT, '..', 'battle_backup');
const MANUAL_DIR = path.join(BACKUP_DIR, 'manual');

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()){
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-'
    + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}
function ksize(n){
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}
function readJson(p){
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
/* 读一个账号库文件并做结构检查；坏文件返回 { error } 而不是抛异常，
   这样 list 遇到损坏的槽位也能继续把其它槽位列出来。 */
function inspect(p){
  let st;
  try { st = fs.statSync(p); } catch (_e) { return null; }
  const r = { path:p, size:st.size, mtime:st.mtime, users:0, tokens:0, nextId:null, maxId:0, ids:new Set(), names:[], error:null };
  try {
    const j = readJson(p);
    if (!j || typeof j !== 'object') throw new Error('不是 JSON 对象');
    if (j.users && typeof j.users === 'object'){
      r.users = Object.keys(j.users).length;
      for (const k of Object.keys(j.users)){
        const u = j.users[k] || {};
        r.names.push(u.name || k);
        if (Number.isInteger(u.id)) r.ids.add(u.id);
        if (Number.isInteger(u.id) && u.id > r.maxId) r.maxId = u.id;
      }
    } else r.error = '缺少 users 字段';
    if (j.tokens && typeof j.tokens === 'object') r.tokens = Object.keys(j.tokens).length;
    r.nextId = Number.isInteger(j.nextId) ? j.nextId : null;
  } catch (e) { r.error = e.message; }
  return r;
}
function fmtRow(r, tag){
  const when = r.mtime ? new Date(r.mtime).toLocaleString('zh-CN', { hour12:false }) : '-';
  const bad = r.error ? '  ✗ ' + r.error : '';
  return (tag || '') + r.path + '\n'
    + '    ' + when + '　' + ksize(r.size)
    + '　账号 ' + r.users + '（' + (r.names.join('/') || '无') + '）'
    + '　会话 ' + r.tokens + '　nextId ' + r.nextId + bad;
}

/* ---------- list ---------- */
function cmdList(){
  console.log('项目目录：' + PROJECT);
  console.log('数据目录：' + DATA_DIR + (fs.existsSync(DATA_DIR) ? '' : '　（不存在）'));
  console.log('备份目录：' + BACKUP_DIR + (fs.existsSync(BACKUP_DIR) ? '' : '　（不存在）'));
  console.log('\n【当前账号库】');
  const cur = fs.existsSync(ACCOUNTS) ? inspect(ACCOUNTS) : null;
  console.log(cur ? fmtRow(cur) : '    data/accounts.json 不存在');

  console.log('\n【三槽自动快照】');
  const slots = [];
  for (let i = 1; i <= 3; i++){
    const p = path.join(BACKUP_DIR, 'accounts.backup.' + i + '.json');
    const r = inspect(p);
    if (r){ slots.push(r); console.log(fmtRow(r, '  #' + i + ' ')); }
  }
  if (!slots.length) console.log('    一个都没有');

  const ok = slots.filter(s => !s.error && s.users > 0);
  const cur2 = cur && !cur.error && cur.users > 0 ? cur : null;
  const best = (cur2 ? [cur2].concat(ok) : ok).sort((a, b) => (b.users - a.users) || (b.mtime - a.mtime))[0];
  if (best){
    console.log('\n最完整的一份：' + best.path
      + (cur2 && best.path === ACCOUNTS ? '　（就是当前账号库，无需恢复）' : '　（要恢复就 `restore-acc` 它）'));
  }
  const orphan = fs.readdirSync(fs.existsSync(BACKUP_DIR) ? BACKUP_DIR : PROJECT)
    .filter(f => /^accounts\.backup\.\d+\.json\.(corrupt|tmp)$/.test(f));
  if (orphan.length){ console.log('\n【异常遗留文件】\n    ' + orphan.join('\n    ')); }
  const m = fs.existsSync(MANUAL_DIR) ? fs.readdirSync(MANUAL_DIR).sort() : [];
  console.log('\n【手动快照】共 ' + m.length + ' 份' + (m.length ? '，最近：' + m.slice(-3).join('、') : ''));
}

/* ---------- check ---------- */
function cmdCheck(file){
  if (!file){ console.error('用法：acc_tool.js check <文件>'); process.exit(2); }
  const abs = path.resolve(file);
  const r = inspect(abs);
  if (!r){ console.error('文件不存在：' + abs); process.exit(1); }
  console.log(fmtRow(r));
  if (r.error){ console.error('✗ 这个文件不能用来恢复：' + r.error); process.exit(1); }
  let problems = 0;
  const dup = r.users - r.ids.size;
  if (dup > 0){ console.log('✗ 有 ' + dup + ' 个账号没有唯一 id（服务端启动会自动补号）'); problems++; }
  if (r.nextId !== null && r.nextId <= r.maxId){ console.log('⚠ nextId(' + r.nextId + ') 不大于最大 id(' + r.maxId + ')，启动时会自动修正'); }
  try {
    const j = readJson(abs);
    const users = j.users || {};
    const bad = Object.keys(j.tokens || {}).filter(t => !users[j.tokens[t] && j.tokens[t].u]);
    if (bad.length){ console.log('⚠ 有 ' + bad.length + ' 个 token 指向不存在的账号（会被自动清理）'); }
  } catch (_e) {}
  console.log(problems ? '\n✗ 不建议直接恢复，先处理上面的问题' : '\n✓ 结构正常，可以直接作为 data/accounts.json 使用');
  if (problems) process.exit(1);
}

/* ---------- backup ---------- */
function copyIfExists(src, dst){
  if (!fs.existsSync(src)) return false;
  fs.copyFileSync(src, dst);
  return true;
}
function cmdBackup(note){
  if (!fs.existsSync(DATA_DIR)){ console.error('数据目录不存在，没东西可备份：' + DATA_DIR); process.exit(1); }
  if (!fs.existsSync(ACCOUNTS)){ console.error('警告：data/accounts.json 不存在，只备份其它文件'); }
  const safe = String(note || '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 24);
  const dir = path.join(MANUAL_DIR, stamp() + (safe ? '_' + safe : ''));
  fs.mkdirSync(dir, { recursive:true });
  const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
  for (const f of files) fs.copyFileSync(path.join(DATA_DIR, f), path.join(dir, f));
  /* 账号库单独校验一遍，避免"备份了但备份本身是坏的" */
  if (fs.existsSync(path.join(dir, 'accounts.json'))) cmdCheck(path.join(dir, 'accounts.json'));
  console.log('✓ 已备份 ' + files.length + ' 个文件 → ' + dir);
}

/* ---------- restore ---------- */
function preSaveCurrent(tag){
  if (!fs.existsSync(ACCOUNTS)) return null;
  fs.mkdirSync(MANUAL_DIR, { recursive:true });
  const dst = path.join(MANUAL_DIR, 'pre-restore-' + stamp() + '-' + tag + '.json');
  fs.copyFileSync(ACCOUNTS, dst);
  console.log('· 当前账号库已另存：' + dst);
  return dst;
}
function cmdRestoreAcc(file){
  if (!file){ console.error('用法：acc_tool.js restore-acc <文件>'); process.exit(2); }
  const abs = path.resolve(file);
  const r = inspect(abs);
  if (!r || r.error){ console.error('✗ 目标文件不可用：' + (r ? r.error : '不存在')); process.exit(1); }
  if (r.users <= 0){ console.error('✗ 目标文件里没有任何账号，拒绝恢复（会清空账号库）'); process.exit(1); }
  preSaveCurrent('before-auto');
  fs.mkdirSync(DATA_DIR, { recursive:true });
  fs.copyFileSync(abs, ACCOUNTS);
  const after = inspect(ACCOUNTS);
  console.log('✓ 已恢复 data/accounts.json ← ' + abs);
  console.log('    账号 ' + after.users + '、会话 ' + after.tokens + '、nextId ' + after.nextId);
  console.log('\n下一步：重启 server.js，日志应出现「[auth] 载入账号 ' + after.users + ' 个」');
}
function cmdRestoreAll(dir){
  if (!dir){ console.error('用法：acc_tool.js restore-all <目录>'); process.exit(2); }
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs)){ console.error('✗ 目录不存在：' + abs); process.exit(1); }
  const files = fs.readdirSync(abs).filter(f => f.endsWith('.json'));
  if (!files.length){ console.error('✗ 目录里没有 json 文件'); process.exit(1); }
  for (const f of files){
    if (f === 'accounts.json'){
      const r = inspect(path.join(abs, f));
      if (!r || r.error || r.users <= 0){ console.error('✗ 快照里的 accounts.json 不可用，整包恢复中止'); process.exit(1); }
    }
  }
  preSaveCurrent('before-all');
  fs.mkdirSync(DATA_DIR, { recursive:true });
  for (const f of files) fs.copyFileSync(path.join(abs, f), path.join(DATA_DIR, f));
  console.log('✓ 已恢复 ' + files.length + ' 个文件到 ' + DATA_DIR + '：' + files.join('、'));
  console.log('\n下一步：重启 server.js');
}
function cmdUseLatest(){
  const cand = [];
  const cur = fs.existsSync(ACCOUNTS) ? inspect(ACCOUNTS) : null;
  if (cur && !cur.error && cur.users > 0) cand.push(cur);
  for (let i = 1; i <= 3; i++){
    const r = inspect(path.join(BACKUP_DIR, 'accounts.backup.' + i + '.json'));
    if (r && !r.error && r.users > 0) cand.push(r);
  }
  if (!cand.length){ console.error('✗ 当前库和三个槽位里都没有可用的账号库'); process.exit(1); }
  cand.sort((a, b) => (b.users - a.users) || (b.mtime - a.mtime));
  const best = cand[0];
  if (best.path === ACCOUNTS){
    console.log('当前 data/accounts.json 已经是账号最多、最新的那份（账号 ' + best.users + '），不用恢复。');
    return;
  }
  console.log('选中：' + best.path + '（账号 ' + best.users + '、会话 ' + best.tokens + '）');
  cmdRestoreAcc(best.path);
}

/* ---------- prune ---------- */
function cmdPrune(keep){
  const n = Math.max(1, parseInt(keep || '14', 10) || 14);
  if (!fs.existsSync(MANUAL_DIR)){ console.log('没有手动快照目录，无需清理'); return; }
  const all = fs.readdirSync(MANUAL_DIR).sort();
  const remove = all.slice(0, Math.max(0, all.length - n));
  for (const f of remove){
    const p = path.join(MANUAL_DIR, f);
    fs.rmSync(p, { recursive:true, force:true });
  }
  console.log('✓ 手动快照 ' + all.length + ' 份 → 保留最近 ' + n + ' 份，删除 ' + remove.length + ' 份');
}

/* ---------- main ---------- */
const cmd = process.argv[2] || 'list';
const arg1 = process.argv[3], arg2 = process.argv[4];
switch (cmd){
  case 'list': cmdList(); break;
  case 'check': cmdCheck(arg1); break;
  case 'backup': cmdBackup(arg1); break;
  case 'restore-acc': cmdRestoreAcc(arg1); break;
  case 'restore-all': cmdRestoreAll(arg1); break;
  case 'use-latest': cmdUseLatest(); break;
  case 'prune': cmdPrune(arg1); break;
  default:
    console.log('命令：list | check <文件> | backup [备注] | restore-acc <文件> | restore-all <目录> | use-latest | prune [份数]');
    process.exit(2);
}
