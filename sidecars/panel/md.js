/**
 * 极简、安全的 Markdown 渲染（cc-for-agy 面板用）。
 *
 * 原则：所有文本先转义再加标签；链接只允许 https，渲染成 data-href，由 app.js 统一用 window.open 打开。
 * 支持：标题、无序/有序/任务列表（可嵌套）、代码块（``` / ~~~）、行内代码、粗体、斜体、删除线、
 * 引用、表格、分割线、链接与裸 https 链接。
 * opts.decorate(html)：对「已转义、不在代码里」的文本片段做额外装饰（如 @提及、#seq）。
 * 导出：window.CCMarkdown = { render(text, opts), escape(text), inline(text, opts) }
 */
(function () {
  'use strict';

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

  // ───────────── 行内 ─────────────
  // 用占位符暂存已生成的 HTML（代码、链接标签），避免后续正则误伤其中内容。
  function inline(raw, opts) {
    const stash = [];
    const put = (html) => `\u0000${stash.push(html) - 1}\u0000`;
    let s = String(raw ?? '').replace(/\u0000/g, '');

    // 行内代码（`x` 或 ``x``）
    s = s.replace(/(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g, (_, _t, code) => put(`<code>${esc(code)}</code>`));
    // [文字](https://...)
    s = s.replace(/\[([^\]\n]{1,300})\]\(([^)\s]{1,2000})\)/g, (m, label, url) => {
      if (!/^https:\/\//i.test(url) || url.includes('\u0000')) return m; // URL 里含反引号片段时不当作链接
      return put(`<a class="md-link" href="#" data-href="${esc(url)}" title="${esc(url)}">`) + label + put('</a>');
    });
    // 裸 https 链接
    s = s.replace(/(^|[\s(（:：])(https:\/\/[^\s<>()（）\u0000"'`，。、；]*[^\s<>()（）\u0000"'`，。、；.,;:!?])/g,
      (_, pre, url) => pre + put(`<a class="md-link" href="#" data-href="${esc(url)}" title="${esc(url)}">${esc(url)}</a>`));

    s = esc(s);
    // 粗体 / 斜体 / 删除线（在已转义文本上处理，标签都是我们自己的）。
    // 超长单行跳过：这几条正则在极端输入下是二次方复杂度，几十万字的一行会卡住页面。
    if (s.length <= 20000) {
      s = s.replace(/\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^\w])__([^_\n](?:[^\n]*?[^_\n])?)__(?!\w)/g, '$1<strong>$2</strong>');
      s = s.replace(/(^|[^*\w])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?!\*)/g, '$1<em>$2</em>');
      s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    }
    if (opts && typeof opts.decorate === 'function') s = opts.decorate(s);
    // 还原占位符（最多两层：链接文字里的代码）
    for (let i = 0; i < 3 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)] ?? '');
    return s;
  }

  // ───────────── 块级 ─────────────
  const RE_FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
  const RE_HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RE_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const RE_QUOTE = /^\s{0,3}>\s?/;
  const RE_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const RE_TSEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  const indentOf = (s) => {
    let n = 0;
    for (const ch of s) { if (ch === ' ') n += 1; else if (ch === '\t') n += 4; else break; }
    return n;
  };
  const splitRow = (line) => {
    let t = line.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '`') inCode = !inCode;
      if (ch === '\\' && t[i + 1] === '|') { cur += '|'; i++; continue; }
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  };
  const isTableStart = (line, next) => line.includes('|') && next !== undefined && RE_TSEP.test(next);
  const startsBlock = (line, next) =>
    RE_FENCE.test(line) || RE_HEAD.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) || RE_LIST.test(line) || isTableStart(line, next);

  function listItemHtml(it, opts) {
    const rest = it.text.slice(1).map((t) => inline(t, opts));
    const task = /^\[([ xX])\]\s+/.exec(it.text[0]);
    if (task) {
      const done = task[1] !== ' ';
      const body = [inline(it.text[0].slice(task[0].length), opts), ...rest].join('<br>');
      return `<li class="md-task${done ? ' done' : ''}"><span class="md-check" aria-hidden="true">${done ? '☑' : '☐'}</span>${body}${it.children}</li>`;
    }
    return `<li>${[inline(it.text[0], opts), ...rest].join('<br>')}${it.children}</li>`;
  }

  function parseList(lines, i, opts, depth) {
    const first = RE_LIST.exec(lines[i]);
    const base = indentOf(first[1]);
    const ordered = /\d/.test(first[2]);
    const startNum = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    while (i < lines.length) {
      const line = lines[i];
      const m = RE_LIST.exec(line);
      if (m && indentOf(m[1]) === base) {
        if (/\d/.test(m[2]) !== ordered) break; // 换了列表类型
        items.push({ text: [m[3]], children: '' });
        i++;
        continue;
      }
      if (m && indentOf(m[1]) > base && items.length && depth < 8) {
        const sub = parseList(lines, i, opts, depth + 1);
        items[items.length - 1].children += sub.html;
        i = sub.i;
        continue;
      }
      if (!m && line.trim() && indentOf(line) > base && items.length && !RE_FENCE.test(line)) {
        items[items.length - 1].text.push(line.trim()); // 续行
        i++;
        continue;
      }
      break;
    }
    const lis = items.map((it) => listItemHtml(it, opts)).join('');
    const tag = ordered ? 'ol' : 'ul';
    const start = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
    return { html: `<${tag}${start}>${lis}</${tag}>`, i };
  }

  function blocks(lines, opts, depth) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      const fence = RE_FENCE.exec(line);
      if (fence) {
        const mark = fence[1];
        const lang = fence[2] || '';
        const end = new RegExp(`^\\s{0,3}\\${mark[0]}{${mark.length},}\\s*$`);
        const code = [];
        i++;
        while (i < lines.length && !end.test(lines[i])) code.push(lines[i++]);
        i++; // 跳过结束标记（文件结束也没关系）
        out.push(`<pre class="md-pre"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(code.join('\n'))}</code></pre>`);
        continue;
      }
      const head = RE_HEAD.exec(line);
      if (head) {
        const lvl = Math.min(head[1].length + 2, 6); // # → h3，面板里不需要超大标题
        out.push(`<h${lvl} class="md-h md-h${head[1].length}">${inline(head[2], opts)}</h${lvl}>`);
        i++;
        continue;
      }
      if (RE_HR.test(line)) { out.push('<hr>'); i++; continue; }
      if (RE_QUOTE.test(line)) {
        const q = [];
        while (i < lines.length && lines[i].trim() && RE_QUOTE.test(lines[i])) q.push(lines[i++].replace(RE_QUOTE, ''));
        out.push(`<blockquote>${depth < 4 ? blocks(q, opts, depth + 1) : esc(q.join('\n'))}</blockquote>`);
        continue;
      }
      if (isTableStart(line, lines[i + 1])) {
        const header = splitRow(line);
        const aligns = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : ''));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
        const al = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
        const th = header.map((c, k) => `<th${al(k)}>${inline(c, opts)}</th>`).join('');
        const tb = rows.map((r) => `<tr>${header.map((_, k) => `<td${al(k)}>${inline(r[k] ?? '', opts)}</td>`).join('')}</tr>`).join('');
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
        continue;
      }
      if (RE_LIST.test(line)) {
        const r = parseList(lines, i, opts, 0);
        out.push(r.html);
        i = r.i;
        continue;
      }
      // 段落：单个换行保留为 <br>（中文文本常用单换行分句）
      const para = [];
      while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) para.push(lines[i++]);
      out.push(`<p>${para.map((p) => inline(p.trim(), opts)).join('<br>')}</p>`);
    }
    return out.join('');
  }

  function render(text, opts) {
    const src = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!src.trim()) return '';
    return `<div class="md">${blocks(src.split('\n'), opts || {}, 0)}</div>`;
  }

  window.CCMarkdown = { render, escape: esc, inline: (t, o) => inline(t, o || {}) };
})();
