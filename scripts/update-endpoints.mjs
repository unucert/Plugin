#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_FILE = path.join(ROOT, 'plugins', 'baoliao.source.js');
const DOMAINS_FILE = path.join(ROOT, 'domains.json');
const PLUGIN_ID = 'baoliao.source';

// 永久域名地址发布页。这里只认这一个来源，不再用镜像兜底；取不到就让任务显式失败，
// 避免把过期镜像的内容写进配置。
const SOURCES = ['https://www.51baoliao01.com/hjdl.html'];
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// 页面里的线路一/二/三 = words.random() + '.dmewywfwr.cc'，words 是页面自带的英文词表，
// random() 用的是 Math.random()，所以每次刷新页面显示的词都不一样（实测连续三次：
// adviser/angle/cash → billion/all/asset → african/carry/barely），HTML 里没有固定值可抓。
// 该基域名又是泛解析（任意子域返回完全相同的页面），所以只要「词来自页面词表」即等价于页面显示值。
// 这里从页面词表取 3 个词、用基域名做种子，保证同一基域名下每次结果稳定（避免每 6 小时空提交）。
function pickLineWords(html, base, count = 3) {
  const list = html.match(/words\s*=\s*'([^']+)'\s*\.split\(','\)/);
  if (!list) return [];
  const words = list[1].split(',').map(w => w.trim()).filter(w => /^[a-z]{4,12}$/.test(w));
  if (words.length < count) return [];
  let seed = 0;
  for (const ch of base) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const picked = [];
  let idx = seed % words.length;
  while (picked.length < count) {
    const word = words[idx % words.length];
    if (!picked.includes(word)) picked.push(word);
    idx += 977;
  }
  return picked;
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return await res.text();
}

function parsePublishers(html) {
  const at = html.indexOf('当前最新主地址');
  let scope = at >= 0 ? html.slice(at, at + 1200) : html;
  const end = scope.indexOf('</p>');
  if (end >= 0) scope = scope.slice(0, end);
  let found = [...scope.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)]
    .map(m => m[1].replace(/\/$/, ''));
  if (!found.length) {
    found = [...html.matchAll(/https?:\/\/51blk[0-9a-z.-]+/gi)].map(m => m[0].replace(/\/$/, ''));
  }
  const unique = [...new Set(found)].slice(0, 3);
  if (!unique.length) throw new Error('hjdl.html 未解析到任何地址');
  return unique;
}

// 跟随主地址跳到中转页（页面里的 <a> 会自动 click），解出 Base64 后取页面内的域名。
async function resolvePublisher(publisher) {
  const landing = await fetchText(publisher);
  const jump = (landing.match(/href=["'](https?:\/\/[^"']+)["']/i) || [])[1];
  if (!jump) return { lines: [], bases: [], domains: [] };
  let html = await fetchText(jump);
  const b64 = html.match(/Base64\.decode\(['"]([^'"]+)['"]\)/);
  if (b64) html = Buffer.from(b64[1], 'base64').toString('utf8');

  const lines = [];
  const bases = [];
  const domains = [];
  const keep = host => {
    const h = hostOf(host.startsWith('http') ? host : `https://${host}`);
    if (h && /\./.test(h) && !domains.includes(h)) domains.push(h);
  };
  keep(jump);

  const primary = (html.match(/lineAry\s*=\s*[\s\S]{0,300}?['"]\.([a-z0-9.-]+)['"]/i) || [])[1];
  if (primary && /^[a-z0-9.-]+$/i.test(primary)) {
    bases.push(primary);
    keep(primary);
    const words = pickLineWords(html, primary);
    if (words.length) for (const word of words) lines.push(`https://${word}.${primary}`);
    else lines.push(`https://line1.${primary}`, `https://line2.${primary}`, `https://line3.${primary}`);
  }
  const backup = (html.match(/backupLine\s*=\s*[\s\S]{0,300}?['"]\.([a-z0-9.-]+)['"]/i) || [])[1];
  if (backup && /^[a-z0-9.-]+$/i.test(backup)) {
    bases.push(backup);
    keep(backup);
  }
  const target = (html.match(/line4Target\s*=\s*["']([^"']+)["']/i) || [])[1];
  if (target && /^[a-z0-9.-]+$/i.test(target)) {
    bases.push(target);
    keep(target);
    lines.push(`https://${target}`);
  }
  const canonical = (html.match(/rel=["']canonical["']\s+href=["'](https?:\/\/[^"']+)["']/i) || [])[1];
  if (canonical) keep(canonical);

  if (lines.length) return { lines, bases, domains };
  return canonical
    ? { lines: [canonical.replace(/\/$/, '')], bases: [hostOf(canonical)], domains }
    : { lines: [], bases: [], domains };
}

function strings(source, re) {
  const m = source.match(re);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]) : [];
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function hostLines(hosts, indent) {
  const lines = [];
  for (let i = 0; i < hosts.length; i += 3) {
    lines.push(indent + hosts.slice(i, i + 3).map(h => `'${h}'`).join(', ') + ',');
  }
  return lines.join('\n');
}

function fallbackBlock(endpoints) {
  return '[\n' + endpoints
    .map(e => `  { id: '${e.id}', label: '${e.label}', url: '${e.url}' },`)
    .join('\n') + '\n]';
}

// 这个文件保持「一条线路一行」的紧凑写法，方便直接看和手改。
function formatDomains(domains) {
  const one = e => `{ "id": "${e.id}", "label": "${e.label}", "url": "${e.url}" }`;
  const entries = Object.entries(domains).map(([key, value]) => {
    if (Array.isArray(value)) {
      return `  "${key}": [\n${value.map(e => `    ${one(e)}`).join(',\n')}\n  ]`;
    }
    const list = (value && value.endpoints) || [];
    return `  "${key}": {\n    "endpoints": [\n${list.map(e => `      ${one(e)}`).join(',\n')}\n    ]\n  }`;
  });
  return `{\n${entries.join(',\n')}\n}\n`;
}

function replaceBlock(source, re, replacement) {
  if (!re.test(source)) throw new Error(`未找到待更新代码块: ${re}`);
  return source.replace(re, replacement);
}

async function main() {
  let html = '';
  let sourceUrl = '';
  for (const url of SOURCES) {
    try {
      html = await fetchText(url);
      sourceUrl = url;
      break;
    } catch (error) {
      console.warn(`[warn] ${url}: ${error.message}`);
    }
  }
  if (!html) throw new Error('所有地址页来源均不可用');

  let plugin = await fs.readFile(PLUGIN_FILE, 'utf8');
  const pluginEol = plugin.includes('\r\n') ? '\r\n' : '\n';
  const domainTextRaw = await fs.readFile(DOMAINS_FILE, 'utf8');
  // 容错：手改后可能带尾逗号。
  const domains = JSON.parse(domainTextRaw.replace(/,(\s*[}\]])/g, '$1'));

  const existingPublishers = strings(plugin, /const PUBLISHERS = \[([\s\S]*?)\];/);
  const publishers = [...new Set([...parsePublishers(html), ...existingPublishers])].slice(0, 3);

  const resolvedLines = [];
  const resolvedBases = [];
  const pageDomains = [];
  let resolvedBy = '';
  // 只跟随「当前最新主地址」跳转一次；主地址不可用时才依次试备用地址。
  for (const publisher of publishers) {
    try {
      const { lines, bases, domains: found } = await resolvePublisher(publisher);
      if (!lines.length) {
        console.warn(`[warn] 未能解析 ${publisher}`);
        continue;
      }
      resolvedLines.push(...lines);
      resolvedBases.push(...bases);
      for (const d of found) if (!pageDomains.includes(d)) pageDomains.push(d);
      resolvedBy = publisher;
      break;
    } catch (error) {
      console.warn(`[warn] 解析 ${publisher} 失败: ${error.message}`);
    }
  }
  if (!resolvedLines.length) throw new Error('未能从跳转后的页面解析出线路域名');
  if (!pageDomains.length) pageDomains.push(...resolvedBases);

  const existingFallback = Array.isArray(domains[PLUGIN_ID])
    ? domains[PLUGIN_ID]
    : domains[PLUGIN_ID]?.endpoints || [];

  // 页面线路名是每次刷新随机抽的词，但同一基域任意子域等价：配置里已有该基域下的词就原样沿用，
  // 只有基域变了或配置里还没有时才从页面词表现抽，避免每轮都换名。
  const primaryBase = resolvedBases[0] || '';
  const wordHostUnderBase = host => {
    if (!primaryBase || !host.endsWith(`.${primaryBase}`)) return false;
    const label = host.slice(0, -(primaryBase.length + 1));
    return Boolean(label) && !label.includes('.');
  };
  const existingWords = [...new Set(existingFallback.map(e => hostOf(e.url)).filter(wordHostUnderBase))];

  let uniqueLines = [...new Set(resolvedLines)];
  if (existingWords.length) {
    const rest = uniqueLines.filter(url => !wordHostUnderBase(hostOf(url)));
    uniqueLines = [...existingWords.slice(0, 3).map(host => `https://${host}`), ...rest];
  }

  const labels = ['线路一', '线路二', '线路三', '线路四', '线路五', '线路六'];
  const endpoints = uniqueLines.slice(0, 6).map((url, index) => ({
    id: index === 0 ? 'main' : `bak${index}`,
    label: labels[index] || `线路${index + 1}`,
    url,
  }));

  const allHosts = [...publishers, ...endpoints.map(e => e.url), ...resolvedBases].map(hostOf).filter(Boolean);
  // 旧线路词（如 adviser.dmewywfwr.cc）随基域名一起过期，清掉；www.* 等固定入口保留。
  const retiredWordHost = h =>
    !allHosts.includes(h) && resolvedBases.some(base => {
      if (!h.endsWith(`.${base}`)) return false;
      const label = h.slice(0, -(base.length + 1));
      return !label.includes('.') && label !== 'www';
    });
  const currentKnownHosts = strings(plugin, /const KNOWN_HOSTS = \[([\s\S]*?)\];/);
  const knownHosts = [...new Set([...currentKnownHosts, ...allHosts])].filter(h => !retiredWordHost(h));
  const currentLinkDomains = strings(plugin, /linkDomains: \[([\s\S]*?)\],/);
  const linkDomains = [...new Set([...currentLinkDomains, ...allHosts])].filter(h => !retiredWordHost(h));

  plugin = replaceBlock(
    plugin,
    /const PUBLISHERS = \[[\s\S]*?\];/,
    `const PUBLISHERS = [${publishers.map(p => `'${p}'`).join(', ')}];`,
  );
  plugin = replaceBlock(
    plugin,
    /const FALLBACK_ENDPOINTS = \[[\s\S]*?\];/,
    `const FALLBACK_ENDPOINTS = ${fallbackBlock(endpoints)};`,
  );
  if (knownHosts.join(',') !== currentKnownHosts.join(',')) {
    plugin = replaceBlock(
      plugin,
      /const KNOWN_HOSTS = \[[\s\S]*?\];/,
      `const KNOWN_HOSTS = [\n${hostLines(knownHosts, '  ')}\n];`,
    );
  }
  if (linkDomains.join(',') !== currentLinkDomains.join(',')) {
    plugin = replaceBlock(
      plugin,
      /linkDomains: \[[\s\S]*?\],/,
      `linkDomains: [\n${hostLines(linkDomains, '    ')}\n  ],`,
    );
  }

  domains[PLUGIN_ID] = endpoints;
  const domainText = formatDomains(domains);
  if (pluginEol === '\r\n') plugin = plugin.replace(/\n/g, '\r\n');

  await fs.writeFile(PLUGIN_FILE, plugin);
  await fs.writeFile(DOMAINS_FILE, domainText);

  console.log(`source: ${sourceUrl}`);
  console.log(`publishers: ${publishers.join(', ')}`);
  console.log(`resolved via: ${resolvedBy}`);
  console.log(`page domains: ${pageDomains.join(', ')}`);
  console.log(`endpoints: ${endpoints.map(e => e.url).join(', ')}`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
