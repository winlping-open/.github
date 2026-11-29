#!/usr/bin/env node
/**
 * GitHub Profile README generator — zero dependencies (Node >= 18).
 *
 *   node build.mjs              生成 README.md / assets/hero.svg / preview.html
 *   node build.mjs --check      仅校验 projects.json，不写文件
 *   node build.mjs --sync       先从 GitHub 拉取公开仓库并补齐新作品，再生成
 *   node build.mjs --no-preview 不生成 preview.html
 *
 * 环境变量（可选）: GITHUB_TOKEN / GH_TOKEN —— 提高 --sync 的 API 限额。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, 'projects.json');
const OUT = join(HERE, 'README.md');
const PREVIEW = join(HERE, 'preview.html');
const HERO_TPL = join(HERE, 'assets', 'hero.template.svg');
const HERO_OUT = join(HERE, 'assets', 'hero.svg');

const argv = new Set(process.argv.slice(2));
const WANT_SYNC = argv.has('--sync');
const WANT_CHECK = argv.has('--check');
const WANT_PREVIEW = !argv.has('--no-preview');

const STATUS = {
  active:   { label: 'ACTIVE',   badge: '● ACTIVE',   color: '00ff41' },
  wip:      { label: 'WIP',      badge: '● WIP',      color: 'eab308' },
  planning: { label: 'PLANNING', badge: '● PLANNING', color: '38bdf8' },
  archived: { label: 'ARCHIVED', badge: '● INACTIVE', color: '94a3b8' },
};

const LANG_COLOR = {
  Go: '00ADD8', Java: 'b07219', Python: '3572A5', JavaScript: 'f1e05a',
  TypeScript: '3178c6', Rust: 'dea584', 'C++': 'f34b7d', C: '555555',
  Shell: '89e051', Vue: '41b883', Kotlin: 'A97BFF', PHP: '4F5D95',
  Ruby: '701516', Swift: 'F05138', Dart: '00B4AB', Lua: '000080',
  HTML: 'e34c26', CSS: '563d7c', Scala: 'c22d40', 'Jupyter Notebook': 'DA5B0B',
};

const LANG_LOGO = {
  Go: 'go', Java: 'java', Python: 'python', JavaScript: 'javascript',
  TypeScript: 'typescript', Rust: 'rust', Shell: 'gnubash', Vue: 'vuedotjs',
  Kotlin: 'kotlin', PHP: 'php', Ruby: 'ruby', Swift: 'swift', Dart: 'dart',
  HTML: 'html5', CSS: 'css3', Scala: 'scala',
};

const CUSTOM_BEGIN = '<!-- CUSTOM:BEGIN -->';
const CUSTOM_END = '<!-- CUSTOM:END -->';

const pad2 = (n) => String(n).padStart(2, '0');
const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
})();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** 只接受 http(s)，防止 javascript: 等协议注入到 README 链接中 */
function safeUrl(value, field) {
  if (value === undefined || value === null || value === '') return '';
  assert(typeof value === 'string', `${field} 必须是字符串`);
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error(`${field} 不是合法 URL: ${value}`); }
  assert(['http:', 'https:'].includes(parsed.protocol), `${field} 只允许 http/https: ${value}`);
  return value;
}

/** 表格/正文中的用户文本：转义 HTML 与管道符，避免 XSS 与表格结构被破坏 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function xml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const shieldPart = (s) => encodeURIComponent(String(s).replace(/-/g, '--').replace(/ /g, '_'));

function badgeUrl({ label, message, color = '22d3ee', labelColor = '03130b', logo = '', logoColor = 'dcffe4', style = 'flat-square' }) {
  let path;
  if (!label) path = `${shieldPart(message ?? label)}-${color}`;
  else if (message === undefined || message === '') path = `${shieldPart(label)}-${color}`;
  else path = `${shieldPart(label)}-${shieldPart(message)}-${color}`;
  const q = new URLSearchParams({ style, labelColor });
  if (logo) { q.set('logo', logo); q.set('logoColor', logoColor); }
  return `https://img.shields.io/badge/${path}?${q}`;
}

const badgeMd = (opts, href = '', srcOverride = '') => {
  const src = srcOverride || badgeUrl(opts);
  const img = `![${esc(opts.alt ?? opts.label ?? '')}](${src})`;
  return href ? `[${img}](${safeUrl(href, 'badge href')})` : img;
};

const badgeHtml = (opts, href = '') => {
  const img = `<img src="${badgeUrl(opts)}" alt="${xml(opts.alt ?? opts.label)}" height="22">`;
  return href ? `<a href="${xml(safeUrl(href, 'badge href'))}">${img}</a>` : img;
};

/* ------------------------------------------------------------------ 校验 */
function validate(d) {
  assert(d && typeof d === 'object' && !Array.isArray(d), 'projects.json 顶层必须是对象');
  const c = d.config || {};
  assert(typeof c.owner === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(c.owner), 'config.owner 必须是合法 GitHub 用户名/组织名');
  assert(typeof c.displayName === 'string' && c.displayName.trim(), 'config.displayName 不能为空');
  assert(Array.isArray(d.groups) && d.groups.length > 0, 'groups 必须是非空数组');
  const groupIds = new Set();
  for (const g of d.groups) {
    assert(g && typeof g.id === 'string' && g.id.trim(), '每个 group 需要 id');
    assert(!groupIds.has(g.id), `group id 重复: ${g.id}`);
    groupIds.add(g.id);
    assert(typeof g.label === 'string' && g.label.trim(), `group ${g.id} 需要 label`);
  }
  assert(Array.isArray(d.projects), 'projects 必须是数组');
  assert(Array.isArray(d.techStack || []), 'techStack 必须是数组');
  assert(Array.isArray(c.links || []), 'config.links 必须是数组');

  const seen = new Set();
  d.projects.forEach((p, i) => {
    const at = `projects[${i}]`;
    assert(p && typeof p === 'object' && !Array.isArray(p), `${at} 必须是对象`);
    assert(typeof p.name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(p.name), `${at}.name 非法: ${p.name}`);
    assert(!seen.has(p.name.toLowerCase()), `${at}.name 重复: ${p.name}`);
    seen.add(p.name.toLowerCase());
    assert(typeof p.desc === 'string' && p.desc.trim(), `${at}.desc 不能为空`);
    safeUrl(p.url, `${at}.url`);
    for (const k of ['docs', 'demo']) safeUrl(p[k], `${at}.${k}`);
    assert(p.status === undefined || STATUS[p.status], `${at}.status 只能是 ${Object.keys(STATUS).join(' / ')}`);
    assert(p.group === undefined || groupIds.has(p.group), `${at}.group "${p.group}" 不在 groups 中`);
    assert(p.order === undefined || Number.isFinite(p.order), `${at}.order 必须是数字`);
    assert(p.tags === undefined || Array.isArray(p.tags), `${at}.tags 必须是数组`);
  });
  for (const l of c.links || []) {
    assert(typeof l.label === 'string' && l.label.trim(), 'config.links[].label 不能为空');
    safeUrl(l.url, 'config.links[].url');
  }
  assert(c.assetBase === undefined || typeof c.assetBase === 'string', 'config.assetBase 必须是字符串');
  return { groupIds };
}

/* ------------------------------------------------- GitHub API 自动补齐作品 */
async function syncFromGitHub(d) {
  const owner = d.config.owner;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'profile-readme-builder',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const get = async (url) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      const hint = res.status === 403 ? '（API 限流，可设置 GITHUB_TOKEN 后重试）' : '';
      throw new Error(`GitHub API ${res.status} ${res.statusText} ${hint}`);
    }
    return res.json();
  };

  let endpoint = 'users';
  try {
    const info = await get(`https://api.github.com/users/${encodeURIComponent(owner)}`);
    if (info.type === 'Organization') endpoint = 'orgs';
  } catch { /* 探测失败则回退 users */ }

  const repos = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await get(`https://api.github.com/${endpoint}/${encodeURIComponent(owner)}/repos?type=public&sort=updated&per_page=100&page=${page}`);
    assert(Array.isArray(batch), 'GitHub API 返回格式异常');
    repos.push(...batch);
    if (batch.length < 100) break;
  }

  const known = new Set(d.projects.map((p) => p.name.toLowerCase()));
  const excluded = new Set((d.config.excludeFromSync || []).map((s) => String(s).toLowerCase()));
  const defaultGroup = d.groups[0].id;
  let maxOrder = d.projects.reduce((m, p) => Math.max(m, Number(p.order) || 0), 0);
  const added = [];

  for (const r of repos) {
    if (known.has(r.name.toLowerCase()) || excluded.has(r.name.toLowerCase()) || r.fork) continue;
    const item = {
      name: r.name,
      title: r.name,
      desc: r.description || '（待补充描述）',
      url: r.html_url,
      docs: '',
      demo: '',
      lang: r.language || '—',
      license: r.license && r.license.spdx_id && r.license.spdx_id !== 'NOASSERTION' ? r.license.spdx_id : '',
      status: r.archived ? 'archived' : 'wip',
      group: defaultGroup,
      tags: Array.isArray(r.topics) ? r.topics.slice(0, 4) : [],
      featured: false,
      order: ++maxOrder,
    };
    d.projects.push(item);
    known.add(r.name.toLowerCase());
    added.push(r.name);
  }
  return { total: repos.length, added };
}

/* ------------------------------------------------------------- Hero SVG */
function renderHero(d, tpl) {
  const c = d.config;
  const handle = String(c.handle || c.owner);
  const cut = handle.lastIndexOf('_');
  const introShort = 'OPEN / REUSABLE / PRODUCTION-READY';
  const map = {
    DISPLAY_NAME: xml(c.displayName),
    DISPLAY_NAME_UPPER: xml(String(c.displayName).toUpperCase()),
    HANDLE_MAIN: xml(cut > 0 ? handle.slice(0, cut) : handle),
    HANDLE_ACCENT: xml(cut > 0 ? handle.slice(cut) : ''),
    TAGLINE: xml(c.tagline || ''),
    TAGLINE_ZH: xml(c.taglineZh || ''),
    INTRO_SHORT: xml(introShort),
    REPO_COUNT: xml(pad2(d.projects.length)),
    SYNC_DATE: xml(today),
    OWNER: xml(c.owner),
    YEAR: String(new Date().getFullYear()),
  };
  return tpl.replace(/\{\{([A-Z_]+)\}\}/g, (m, key) => (key in map ? map[key] : m));
}

/* ------------------------------------------------------------- README */
function renderReadme(d, customBlock) {
  const c = d.config;
  const base = (c.assetBase || './assets').replace(/\/$/, '');
  const hero = `${base}/hero.svg`;
  const L = [];
  const p = (...rows) => L.push(...rows);

  const groups = d.groups.map((g) => ({
    ...g,
    items: d.projects
      .filter((x) => (x.group || d.groups[0].id) === g.id)
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || a.name.localeCompare(b.name)),
  })).filter((g) => g.items.length);

  const total = d.projects.length;
  const activeCount = d.projects.filter((x) => (x.status || 'active') === 'active').length;

  /* --- header --- */
  p(
    '<!-- ================================================================== -->',
    '<!-- AUTO-GENERATED by build.mjs — 请勿直接编辑本文件                    -->',
    '<!-- 数据源: projects.json ｜ 手写内容放在 CUSTOM:BEGIN / CUSTOM:END 之间 -->',
    '<!-- ================================================================== -->',
    '',
    '<div align="center">',
    `  <img src="${xml(hero)}" alt="${xml(c.displayName)}" width="100%">`,
    '</div>',
    '',
    '<div align="center">',
    '  <p>',
    `    ${badgeHtml({ label: 'REPOS', message: pad2(total), color: '00ff41', logo: 'github', style: 'for-the-badge' }, `https://github.com/${c.owner}?tab=repositories`)}`,
    `    ${badgeHtml({ label: 'ACTIVE', message: pad2(activeCount), color: '4ade80', logo: 'git', style: 'for-the-badge' })}`,
    `    ${badgeHtml({ label: 'OPEN SOURCE', color: '22c55e', style: 'for-the-badge' })}`,
    `    ${badgeHtml({ label: 'BUILD', message: 'PASSING', color: '0d8f3a', logo: 'githubactions', style: 'for-the-badge' })}`,
    `    ${badgeHtml({ label: 'LAST SYNC', message: today, color: '94a3b8', style: 'for-the-badge' })}`,
    '  </p>',
    '</div>',
    '',
    '```text',
    '$ whoami',
    `  ${c.owner}  /  ${c.taglineZh || 'open source workspace'}`,
    '',
    '$ cat ./manifest',
    `  ${esc(c.intro || '')}`,
    '',
    '$ ls -1 ./open-projects',
  );
  const listed = d.projects.slice().sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)).slice(0, 8);
  for (const x of listed) {
    const st = STATUS[x.status || 'active'];
    p(`  ${pad2(Number(x.order) || 0)}  ${x.name.padEnd(26).slice(0, 26)} ${String(x.lang || '—').padEnd(12).slice(0, 12)} ${st.label.padEnd(9)} ${x.license || '—'}`);
  }
  if (d.projects.length > 8) p(`  ...  ${d.projects.length - 8} more (see PROJECT MATRIX)`);
  if (!d.projects.length) p('  (empty)  —  在 projects.json 中添加第一个作品');
  p(
    '',
    '$ status',
    `  online  ·  ${total} project(s)  ·  ${groups.length} group(s)  ·  synced ${today}`,
    '```',
    '',
    '<br>',
    '',
    '## `$ ls /srv/open-projects` <sub>开放作品索引 · PROJECT MATRIX</sub>',
    '',
    `> 所有开放作品地址集中于此 · 数据源 \`projects.json\` · 增删改后执行 \`node build.mjs\` 即可刷新`,
    '',
  );

  if (total > 0) {
    p(
      '`QUICK JUMP` &nbsp; ' + d.projects.map((x) => `[${esc(x.name)}](${safeUrl(x.url, 'url')})`).join(' &nbsp;·&nbsp; '),
      '',
      `<sub>可用分组：${d.groups.map((g) => `\`${esc(g.id)}\``).join(' / ')} &nbsp;·&nbsp; 在 <code>projects.json</code> 新增一条对象并指定 <code>group</code> 即自动归类，删除对象即下架。</sub>`,
      '',
    );
  }

  /* --- project groups --- */
  groups.forEach((g, gi) => {
    p(
      `### ◈ ${esc(g.label)}.target <sub>${esc(g.subtitle || '')}</sub>`,
      '',
      '| IDX | PROJECT | STATUS / ACCESS |',
      '|:---:|:---|:---|',
    );
    for (const x of g.items) {
      const st = STATUS[x.status || 'active'];
      const url = safeUrl(x.url, 'url');
      const docs = x.docs ? safeUrl(x.docs, 'docs') : '';
      const demo = x.demo ? safeUrl(x.demo, 'demo') : '';
      const repoPath = new URL(url).pathname.replace(/\/$/, '');
      const tags = (x.tags || []).map((t) => ` \`${esc(t)}\``).join(' ·');
      const langBadge = x.lang && x.lang !== '—'
        ? badgeMd({ label: '', message: x.lang, alt: x.lang, color: LANG_COLOR[x.lang] || '22d3ee', logo: LANG_LOGO[x.lang] || '', style: 'flat-square' })
        : '';

      const main = [
        `**⬡ [${esc(x.name)}.service](${url})** &nbsp; <sub>${esc(x.title || '')}</sub>${x.featured ? ' &nbsp; ★ `FEATURED`' : ''}`,
        '',
        esc(x.desc),
        '',
        [langBadge, tags.trim() ? `&nbsp;${tags.trim()}` : ''].filter(Boolean).join(''),
      ].join('<br>');

      const access = [
        badgeMd({ label: st.badge, color: st.color, style: 'for-the-badge' }) + (x.license ? ` &nbsp; <sub>${esc(x.license)}</sub>` : ''),
        '',
        badgeMd({ label: 'REPOSITORY', message: 'OPEN', color: '00ff41', logo: 'github', style: 'flat-square' }, url),
        docs ? badgeMd({ label: 'DOCS', message: 'README', color: '0d8f3a', logo: 'gitbook', style: 'flat-square' }, docs) : '',
        demo ? badgeMd({ label: 'DEMO', message: 'LIVE', color: '4ade80', logo: 'vercel', style: 'flat-square' }, demo) : '',
        c.showStats !== false
          ? badgeMd({ label: 'STARS' }, `${url}/stargazers`, `https://img.shields.io/github/stars${repoPath}?style=flat-square&color=4ade80&label=STARS&labelColor=03130b`)
          : '',
        badgeMd({ label: 'ISSUES', message: 'OPEN', color: 'eab308', logo: 'github', style: 'flat-square' }, `${url}/issues`),
      ].filter(Boolean).join('<br>');

      p(`| \`${pad2(Number(x.order) || gi + 1)}\` | ${main} | ${access} |`);
    }
    p('', '<br>', '');
  });

  if (!total) {
    p('|  |  |', '|:---:|:---|', '| `00` | _暂无作品 — 在 `projects.json` 的 `projects` 数组里新增一条，重跑 `node build.mjs` 即可。_ |', '', '<br>', '');
  }

  /* --- tech stack --- */
  if (c.showTechStack !== false && (d.techStack || []).length) {
    const chunks = [];
    for (let i = 0; i < d.techStack.length; i += 7) chunks.push(d.techStack.slice(i, i + 7));
    p(
      '## `$ cat /etc/stack.list` <sub>技术栈矩阵</sub>',
      '',
      '<details>',
      `<summary>▸ ${d.techStack.length} modules loaded — 展开查看技术标签</summary>`,
      '',
      '<br>',
      '',
      chunks.map((row) => row.map((t) => `\`${esc(t)}\``).join(' &nbsp; ')).join('<br><br>'),
      '',
      '</details>',
      '',
      '<br>',
      '',
    );
  }

  /* --- connect --- */
  if ((c.links || []).length) {
    p(`## \`$ whois ${esc(c.owner)}\` <sub>联络与入口</sub>`, '', '<div align="center">', '  <p>');
    for (const l of c.links) {
      p(`    ${badgeHtml({ label: l.label, color: '00ff41', style: 'for-the-badge' }, l.url)}`);
    }
    p('  </p>', '</div>', '', '<br>', '');
  }

  /* --- custom block (preserved across rebuilds) --- */
  p(CUSTOM_BEGIN, customBlock, CUSTOM_END, '');

  /* --- footer --- */
  p(
    '---',
    '',
    '<div align="center">',
    `  <sub>// AUTO BUILD &nbsp;·&nbsp; <code>projects.json</code> → <code>build.mjs</code> → <code>README.md</code> &nbsp;·&nbsp; synced ${today} &nbsp;·&nbsp; ${esc(c.displayName)}</sub>`,
    '</div>',
    '',
  );
  return L.join('\n');
}

/* --------------------------------------------------- 本地可视化预览页面 */
function renderPreview(md, d) {
  const source = md.replace(/<\/script/gi, '<\\/script');
  const css = `
    :root{--bg:#ffffff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--soft:#f6f8fa;--link:#0969da;--code:#0d1117}
    @media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#3d444d;--soft:#151b23;--link:#58a6ff}}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
    main{max-width:1012px;margin:0 auto;padding:32px 24px 80px;border:1px solid var(--line);border-top:0;min-height:100vh}
    .hint{font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--muted);background:var(--soft);border:1px dashed var(--line);border-radius:8px;padding:10px 14px;margin-bottom:24px}
    h1,h2,h3{border-bottom:1px solid var(--line);padding-bottom:.3em;line-height:1.3}
    h2{font-size:1.55em;margin-top:2em}h3{font-size:1.2em;border-bottom:0;margin-top:1.8em}
    code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace}
    :not(pre)>code{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:.15em .4em;font-size:.86em}
    pre{background:var(--code);color:#7ee787;padding:16px 18px;border-radius:8px;overflow:auto;font-size:12.5px;line-height:1.55;border:1px solid #30363d}
    blockquote{margin:1em 0;padding:.2em 1em;color:var(--muted);border-left:4px solid var(--line)}
    table{border-collapse:collapse;width:100%;display:block;overflow:auto;margin:1em 0}
    th,td{border:1px solid var(--line);padding:10px 14px;vertical-align:top}
    th{background:var(--soft);font-size:12px;letter-spacing:.12em;color:var(--muted)}
    tbody tr:nth-child(2n){background:color-mix(in srgb,var(--soft) 55%,transparent)}
    td img{vertical-align:middle;margin:2px 0}
    a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
    img{max-width:100%}
    details{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:1em 0}
    summary{cursor:pointer;font-weight:600}
    hr{border:0;border-top:1px solid var(--line);margin:2em 0}
    sub{font-size:.78em;color:var(--muted);font-weight:400}
    p{margin:.7em 0}
  `;
  const js = `
    const src = document.getElementById('source').textContent;
    const tick = String.fromCharCode(96);
    const fence = String.fromCharCode(96,96,96);
    function inline(s){
      s = s.replace(/<!--[\\s\\S]*?-->/g,'');
      s = s.replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g, (m,a,u) => '<img alt="'+a+'" src="'+u+'">');
      s = s.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (m,t,u) => '<a href="'+u+'">'+t+'</a>');
      s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
      s = s.replace(new RegExp(tick+'([^'+tick+']+)'+tick,'g'), '<code>$1</code>');
      return s;
    }
    const isFence = l => l.indexOf(fence) === 0;
    function isSpecial(l){
      return /^(#{1,6}\\s|>|<br|<img|<div|<details|<picture|<!--|---|\\|)/.test(l) || isFence(l);
    }
    function render(md){
      const lines = md.split('\\n');
      const out = [];
      let i = 0;
      while(i < lines.length){
        const line = lines[i];
        if(line.trim() === '' || /^<!--/.test(line)){ i++; continue; }
        if(isFence(line)){
          const buf = []; i++;
          while(i < lines.length && !isFence(lines[i])) buf.push(lines[i++]);
          i++;
          out.push('<pre>' + buf.join('\\n').replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</pre>');
          continue;
        }
        const blockTag = line.match(/^<(div|details|picture)\\b/i);
        if(blockTag){
          const tag = blockTag[1].toLowerCase(); const buf = [];
          const close = '</' + tag + '>';
          while(i < lines.length){
            buf.push(lines[i]);
            if(lines[i].toLowerCase().indexOf(close) !== -1){ i++; break; }
            i++;
          }
          out.push(buf.map(inline).join('\\n'));
          continue;
        }
        if(/^(<br|<img)/i.test(line)){ out.push(inline(line)); i++; continue; }
        if(/^\\|/.test(line)){
          const rows = [];
          while(i < lines.length && /^\\|/.test(lines[i])) rows.push(lines[i++]);
          const cells = r => r.replace(/^\\||\\|$/g,'').split(/(?<!\\\\)\\|/).map(c => inline(c.trim()));
          let html = '<table><thead><tr>' + cells(rows[0]).map(c => '<th>'+c+'</th>').join('') + '</tr></thead><tbody>';
          for(const r of rows.slice(2)) html += '<tr>' + cells(r).map(c => '<td>'+c+'</td>').join('') + '</tr>';
          out.push(html + '</tbody></table>');
          continue;
        }
        const h = line.match(/^(#{1,6})\\s+(.*)$/);
        if(h){ out.push('<h'+h[1].length+'>'+inline(h[2])+'</h'+h[1].length+'>'); i++; continue; }
        if(/^>/.test(line)){ out.push('<blockquote>'+inline(line.replace(/^>\\s?/,''))+'</blockquote>'); i++; continue; }
        if(/^---+$/.test(line)){ out.push('<hr>'); i++; continue; }
        const para = [];
        while(i < lines.length && lines[i].trim() !== '' && !isSpecial(lines[i])) para.push(lines[i++]);
        if(para.length) out.push('<p>' + para.map(inline).join('<br>') + '</p>');
        else { out.push('<p>' + inline(line) + '</p>'); i++; }
      }
      return out.join('\\n');
    }
    document.getElementById('app').innerHTML = render(src);
  `;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${xml(d.config.displayName)} · README 预览</title>
<style>${css}</style></head>
<body><main>
<div class="hint">LOCAL PREVIEW · 本页由 build.mjs 生成，模拟 GitHub 渲染效果；推送后以 GitHub 实际显示为准。亮/暗主题跟随系统设置。</div>
<div id="app"></div>
</main>
<script type="text/plain" id="source">${source}</script>
<script>${js}</script>
</body></html>`;
}

/* ------------------------------------------------------------------ 主流程 */
async function main() {
  if (argv.has('--help') || argv.has('-h')) {
    console.log(`用法: node build.mjs [--check] [--sync] [--no-preview]\n  (无参数)   生成 README.md / assets/hero.svg / preview.html\n  --check     只校验 projects.json\n  --sync      从 GitHub 拉取公开仓库并自动补齐新作品（不修改已有条目）\n  --no-preview 跳过 preview.html\n可选环境变量 GITHUB_TOKEN 提高 --sync 的 API 限额。`);
    return;
  }

  const raw = await readFile(DATA, 'utf8');
  let d;
  try { d = JSON.parse(raw); } catch (e) { throw new Error(`projects.json 解析失败: ${e.message}`); }
  validate(d);

  if (WANT_CHECK) {
    console.log(`✅ 校验通过 — ${d.projects.length} 个作品 / ${d.groups.length} 个分组 / ${(d.techStack || []).length} 项技术栈`);
    return;
  }

  if (WANT_SYNC) {
    try {
      const r = await syncFromGitHub(d);
      if (r.added.length) {
        validate(d);
        await writeFile(DATA, JSON.stringify(d, null, 2) + '\n', 'utf8');
        console.log(`🔄 GitHub 同步: 发现 ${r.total} 个公开仓库，新增 ${r.added.length} 个 → ${r.added.join(', ')}`);
      } else {
        console.log(`🔄 GitHub 同步: 发现 ${r.total} 个公开仓库，无新增作品`);
      }
    } catch (e) {
      console.warn(`⚠️  GitHub 同步跳过（${e.message}），使用本地数据继续生成`);
    }
  }

  /* 保留 README 中用户手写区块 */
  let customBlock = '<sub>// 本区块在重新生成时原样保留，可自由填写公告、致谢、赞助信息；不需要就删掉这一行。</sub>';
  try {
    const old = await readFile(OUT, 'utf8');
    const m = old.match(new RegExp(`${CUSTOM_BEGIN}([\\s\\S]*?)${CUSTOM_END}`));
    if (m) customBlock = m[1].replace(/^\n|\n$/g, '');
  } catch { /* 首次生成 */ }

  await mkdir(dirname(HERO_OUT), { recursive: true });
  const tpl = await readFile(HERO_TPL, 'utf8');
  await writeFile(HERO_OUT, renderHero(d, tpl) + '\n', 'utf8');

  const md = renderReadme(d, customBlock);
  await writeFile(OUT, md, 'utf8');
  if (WANT_PREVIEW) await writeFile(PREVIEW, renderPreview(md, d), 'utf8');

  console.log(`✅ 生成完成 — README.md (${md.split('\n').length} 行) / assets/hero.svg${WANT_PREVIEW ? ' / preview.html' : ''}`);
  console.log(`   ${d.projects.length} 个作品 · ${d.projects.filter((x) => x.featured).length} 个置顶 · 分组 ${d.groups.map((g) => g.id).join('/')}`);
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  process.exitCode = 1;
});
