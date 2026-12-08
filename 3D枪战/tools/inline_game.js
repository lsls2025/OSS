'use strict';
/* ============================================================================
   单文件打包：把客户端源码 game.js 和枪皮目录 gun-skins.js 内联进 index.html
   ----------------------------------------------------------------------------
   背景：客户端拆成多个文件时，服务器上少传一个就会出"按钮不显示 / 点了没反应"。
   打包后只有 index.html 一个文件需要放到静态机（香港），后端只跑 server.js（上海）。

   用法：node tools/inline_game.js
   · game.js / gun-skins.js 仍是源码，改完必须跑一次本脚本重新生成 index.html
   · 两个块都用固定哨兵注释做锚点，重复运行是原地替换，不会越插越多
   ============================================================================ */
const fs = require('fs');
const path = require('path');

const proj = path.join(__dirname, '..');
const htmlPath = path.join(proj, 'index.html');

function readSrc(name){
  const p = path.join(proj, name);
  const s = fs.readFileSync(p, 'utf8');
  if (s.indexOf('</script') >= 0){
    console.error('✗ ' + name + ' 里出现了 </script，内联会截断页面；先处理它再打包');
    process.exit(1);
  }
  return s;
}

/* 用哨兵注释做锚点替换；第一次打包时改用原来的引用标签作为落点 */
function upsert(html, sentinel, block, fallbackRe){
  const esc = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(esc + '[\\s\\S]*?<\\/script>');
  if (re.test(html)) return html.replace(re, () => block);
  if (fallbackRe && fallbackRe.test(html)){
    return html.replace(fallbackRe, () => block);
  }
  throw new Error('找不到内联落点：' + sentinel);
}

let html = fs.readFileSync(htmlPath, 'utf8');

const gameSrc = readSrc('game.js');
html = upsert(
  html,
  '<!-- INLINE-GAME-SRC -->',
  '<!-- INLINE-GAME-SRC -->\n<script type="text/plain" id="gameSrc">\n' + gameSrc + '\n</script>',
  null
);

const skinsSrc = readSrc('gun-skins.js');
html = upsert(
  html,
  '<!-- INLINE-GUN-SKINS -->',
  '<!-- INLINE-GUN-SKINS -->\n<script>\n' + skinsSrc + '\n</script>',
  /<script src="gun-skins\.js"><\/script>/
);

/* three.js 也内联：静态机只放 index.html 时，不必再依赖后端或 CDN 去取它，
   少一次跨域请求、也不会出现"两份 three 同时加载"。data-nominify 让瘦身工具
   跳过这段（它已经是压缩过的库，按 JS 剥注释容易切坏）。 */
const threeSrc = readSrc('three.min.js');
html = upsert(
  html,
  '<!-- INLINE-THREE -->',
  '<!-- INLINE-THREE -->\n<script data-nominify>\n' + threeSrc + '\n</script>',
  /<script src="three\.min\.js"><\/script>/
);

fs.writeFileSync(htmlPath, html);
const mb = (n) => (n / 1024 / 1024).toFixed(2) + ' MB';
console.log('✓ 已打包：game.js ' + mb(gameSrc.length) + ' + gun-skins.js ' + mb(skinsSrc.length)
  + ' → index.html ' + mb(html.length));
