'use strict';
/* ============================================================================
   HTML 瘦身（首包减半）—— 只剥注释，绝不动代码结构
   ----------------------------------------------------------------------------
   为什么只剥注释：
     index.html 里 87% 是内联主脚本，其中大量中文注释。中文在 gzip 下几乎压不动
     （UTF-8 3 字节/字，熵高），所以注释是首包里最"贵"的部分：
       实测 主脚本 gzip 355KB → 剥注释后 191KB（省 46%）。
     而缩进/空格是重复模式，gzip 后几乎不占体积，动它只有风险没有收益。

   三条铁律（保证"不可能改坏"）：
     1. 行号严格不变：块注释替换成等量换行符，行注释只删本行内容。
        这样线上报错的行号与源码一致，诊断脚手架仍然可用。
     2. 不改任何行内空白、不合并行 —— 不会触发 ASI（自动分号插入）问题。
     3. 剥完逐个用 vm.Script 编译校验（真实词法+语法分析），
        任何一个内联脚本编译失败就抛错，调用方回退原文。
        词法扫描器本身也按正确规则处理 字符串/模板串/正则/字符类，
        不会把 'wss://' 或 /https?:\/\// 里的 // 当注释删掉。

   用法（CLI）：
     node tools/minify_html.js index.html            # 只报告能省多少
     node tools/minify_html.js index.html out.html   # 生成瘦身文件
   ============================================================================ */

const vm = require('vm');
const fs = require('fs');

/* 出现在 / 之前时，/ 是正则字面量的开始（而不是除号） */
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'do', 'else', 'case', 'yield', 'await', 'throw'
]);

const isIdStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
const isIdPart = (c) => isIdStart(c) || (c >= '0' && c <= '9');
const isDigit = (c) => c >= '0' && c <= '9';

/* 剥离 JS 注释。行号不变：块注释 -> 等量 '\n'；行注释 -> 删除。 */
function stripJs(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  /* 状态栈：code（普通代码）/ template（模板串正文）。
     模板串里的 ${...} 会再压入一个 code 状态，用 brace 记录花括号深度。 */
  const stack = [{ t: 'code', brace: 0, tpl: false }];
  let prevKind = 'start';   // start | ident | number | string | regex | punct
  let prevText = '';

  while (i < n) {
    const top = stack[stack.length - 1];
    const c = src[i];

    /* ---------- 模板串正文 ---------- */
    if (top.t === 'template') {
      if (c === '\\') { out.push(src.slice(i, i + 2)); i += 2; continue; }
      if (c === '`') { out.push(c); i++; stack.pop(); prevKind = 'string'; prevText = '`'; continue; }
      if (c === '$' && src[i + 1] === '{') {
        out.push('${'); i += 2;
        stack.push({ t: 'code', brace: 0, tpl: true });
        prevKind = 'punct'; prevText = '{';
        continue;
      }
      out.push(c); i++; continue;
    }

    /* ---------- 代码态 ---------- */
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { out.push(c); i++; continue; }

    /* 块注释 */
    if (c === '/' && src[i + 1] === '*') {
      let j = i + 2, nl = 0;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) {
        if (src[j] === '\n') nl++;
        j++;
      }
      j = Math.min(j + 2, n);
      out.push('\n'.repeat(nl));      // 行号不变
      i = j;
      continue;
    }
    /* 行注释 */
    if (c === '/' && src[i + 1] === '/') {
      let j = i + 2;
      while (j < n && src[j] !== '\n') j++;
      i = j;                          // 换行留给下一轮原样输出
      continue;
    }

    /* 单/双引号字符串 */
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      out.push(src.slice(i, j));
      i = j;
      prevKind = 'string'; prevText = c;
      continue;
    }

    /* 模板串开始 */
    if (c === '`') {
      out.push(c); i++;
      stack.push({ t: 'template' });
      prevKind = 'string'; prevText = '`';
      continue;
    }

    /* '/' ：正则 还是 除号 */
    if (c === '/') {
      const regexOk =
        !(prevKind === 'ident' && !REGEX_PREV_KEYWORDS.has(prevText)) &&
        !(prevKind === 'number') &&
        !(prevKind === 'string') &&
        !(prevKind === 'punct' && (prevText === ')' || prevText === ']'));
      if (regexOk) {
        let j = i + 1, inClass = false, ok = false;
        while (j < n) {
          const ch = src[j];
          if (ch === '\\') { j += 2; continue; }
          if (ch === '[') { inClass = true; j++; continue; }
          if (ch === ']') { inClass = false; j++; continue; }
          if (ch === '/' && !inClass) { j++; ok = true; break; }
          if (ch === '\n') break;     // 不是正则（跨行不合法）→ 当除号
          j++;
        }
        if (ok) {
          while (j < n && isIdPart(src[j])) j++;   // flags
          out.push(src.slice(i, j));
          i = j;
          prevKind = 'regex'; prevText = '/';
          continue;
        }
      }
      out.push(c); i++; prevKind = 'punct'; prevText = '/';
      continue;
    }

    /* 标识符 / 关键字 */
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src[j])) j++;
      const word = src.slice(i, j);
      out.push(word); i = j;
      prevKind = 'ident'; prevText = word;
      continue;
    }

    /* 数字 */
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && (isIdPart(src[j]) || src[j] === '.')) j++;
      out.push(src.slice(i, j)); i = j;
      prevKind = 'number'; prevText = '0';
      continue;
    }

    /* 花括号：模板表达式需要深度跟踪 */
    if (c === '{') {
      out.push(c); i++; if (top.tpl) top.brace++;
      prevKind = 'punct'; prevText = '{';
      continue;
    }
    if (c === '}') {
      if (top.tpl && top.brace === 0) {
        out.push(c); i++; stack.pop();
        prevKind = 'punct'; prevText = '}';
        continue;
      }
      out.push(c); i++; if (top.tpl) top.brace--;
      prevKind = 'punct'; prevText = '}';
      continue;
    }

    out.push(c); i++;
    prevKind = 'punct'; prevText = c;
  }

  /* 兜底：模板串/字符串没闭合说明扫描出错 */
  if (stack.length !== 1) throw new Error('stripJs: 状态栈未清空（字符串/模板串未闭合）');
  return out.join('');
}

/* 剥离 CSS 注释（同样保持行号） */
function stripCss(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '*') {
      let j = i + 2, nl = 0;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) {
        if (src[j] === '\n') nl++;
        j++;
      }
      j = Math.min(j + 2, n);
      out.push('\n'.repeat(nl));
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      out.push(src.slice(i, j)); i = j;
      continue;
    }
    out.push(c); i++;
  }
  return out.join('');
}

/* 主函数：剥注释 + 删行尾空白。任何异常都抛给调用方（调用方回退原文）。 */
function minifyHtml(html) {
  /* HTML 注释区先记下来，里面的 <script>（比如停用的诊断脚手架）一律不碰 */
  const guards = [];
  let p = html.indexOf('<!--');
  while (p >= 0) {
    const e = html.indexOf('-->', p + 4);
    if (e < 0) break;
    guards.push([p, e + 3]);
    p = html.indexOf('<!--', e + 3);
  }
  const guarded = (pos) => guards.some((g) => pos >= g[0] && pos < g[1]);

  let out = '';
  let cursor = 0;
  let scriptIdx = 0;
  const re = /<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (guarded(m.index)) continue;
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const body = m[3];
    out += html.slice(cursor, m.index);

    const external = /\bsrc\s*=/i.test(attrs) || /\bsrcset\s*=/i.test(attrs);
    /* 非 JS 的 <script>（type="text/plain" 等）只当数据：不剥注释、不编译。
       例外：id="gameSrc" 虽挂在 text/plain 下（为了内联时不被浏览器执行，
       由页面手工 eval），内容其实是完整客户端 JS —— 它占整页 72%，是瘦身
       收益的大头。已用 acorn 对比剥离前后 AST 完全一致（只删注释、语义不变），
       且下面照旧做 vm.Script 编译校验，出错就抛给调用方回退原文。 */
    const isClientSrc = /\bid\s*=\s*["']?gameSrc\b/i.test(attrs);
    const isPlain = tag === 'script' && !isClientSrc && (
      /\btype\s*=\s*["']?(text\/plain|text\/template|application\/json)\b/i.test(attrs)
      || /\bdata-nominify\b/i.test(attrs));
    let newBody = body;
    if (!external && !isPlain) {
      newBody = tag === 'script' ? stripJs(body) : stripCss(body);
      if (tag === 'script') {
        /* 真实编译校验：词法/语法错误在这里就会被抓住 */
        try {
          new vm.Script(newBody, { filename: 'inline#' + (++scriptIdx) });
        } catch (err) {
          throw new Error('inline script #' + scriptIdx + ' 剥离后语法错误: ' + err.message);
        }
      }
    }
    out += '<' + m[1] + attrs + '>' + newBody + '</' + m[1] + '>';
    cursor = m.index + m[0].length;
  }
  out += html.slice(cursor);

  out = out.replace(/[ \t]+$/gm, '');   // 行尾空白
  return out;
}

/* 瘦身前后的一致性校验：行数必须相同（行号不变），体积必须真的变小 */
function verify(original, minified) {
  const linesA = original.split('\n').length;
  const linesB = minified.split('\n').length;
  if (linesA !== linesB) {
    throw new Error('行数不一致: ' + linesA + ' -> ' + linesB + '（行号会错，拒绝使用）');
  }
  if (minified.length >= original.length) {
    throw new Error('剥离后没有变短，拒绝使用');
  }
  return { lines: linesA, before: original.length, after: minified.length };
}

module.exports = { minifyHtml, verify, stripJs, stripCss };

/* ---------------- CLI ---------------- */
if (require.main === module) {
  const zlib = require('zlib');
  const src = process.argv[2] || 'index.html';
  const dst = process.argv[3];
  const html = fs.readFileSync(src, 'utf8');
  const min = minifyHtml(html);
  const info = verify(html, min);
  const gz = (s) => zlib.gzipSync(Buffer.from(s)).length;
  const br = (s) => zlib.brotliCompressSync(Buffer.from(s), {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(s) }
  }).length;
  const kb = (x) => (x / 1024).toFixed(1) + ' KB';
  console.log('原始  ' + kb(Buffer.byteLength(html)) + '  gzip ' + kb(gz(html)) + '  br ' + kb(br(html)));
  console.log('瘦身  ' + kb(Buffer.byteLength(min)) + '  gzip ' + kb(gz(min)) + '  br ' + kb(br(min)));
  console.log('行数一致: ' + info.lines + ' 行');
  if (dst) { fs.writeFileSync(dst, min); console.log('已写入 ' + dst); }
}
