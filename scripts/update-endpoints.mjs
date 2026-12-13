#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_FILE = path.join(ROOT, 'plugins', 'baoliao.source.js');
const DOMAINS_FILE = path.join(ROOT, 'domains.json');
const PLUGIN_ID = 'baoliao.source';

// 官网优先；当前网络下官网可能 TLS 握手失败，用同路径的 cloudfront 镜像兜底。
const SOURCES = [
  'https://www.51baoliao01.com/hjdl.html',
  'https://d36tmvlqa1tkhg.cloudfront.net/hjdl.html',
];
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// 页面里的线路一/二/三名是前端现场抽的：words.random() + '.dmewywfwr.cc'，
// words 是页面自带的英文词表，random() 用 Math.random()，所以每次刷新都会换成别的词。
// 该基域名是泛解析（adviser/angle/cash 与任意子域返回完全相同的页面），
// 因此这里固定用实测到的三个词，只让基域名跟随发布页动态变化。
const LINE_WORDS = ['adviser', 'angle', 'cash'];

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

async function resolvePublisher(publisher) {
  const landing = await fetchText(publisher);
  const jump = (landing.match(/href=["'](https?:\/\/[^"']+)["']/i) || [])[1];
  if (!jump) return { lines: [], bases: [] };
  let html = await fetchText(jump);
  const b64 = html.match(/Base64\.decode\(['"]([^'"]+)['"]\)/);
  if (b64) html = Buffer.from(b64[1], 'base64').toString('utf8');

  const lines = [];
  const bases = [];
  const primary = (html.match(/lineAry\s*=\s*[\s\S]{0,300}?['"]\.([a-z0-9.-]+)['"]/i) || [])[1];
  if (primary && /^[a-z0-9.-]+$/i.test(primary)) {
    bases.push(primary);
    for (const word of LINE_WORDS) lines.push(`https://${word}.${primary}`);
  }
  const backup = (html.match(/backupLine\s*=\s*[\s\S]{0,300}?['"]\.([a-z0-9.-]+)['"]/i) || [])[1];
  if (backup && /^[a-z0-9.-]+$/i.test(backup)) bases.push(backup);
  const target = (html.match(/line4Target\s*=\s*["']([^"']+)["']/i) || [])[1];
  if (target && /^[a-z0-9.-]+$/i.test(target)) {
    bases.push(target);
    lines.push(`https://${target}`);
  }
  if (lines.length) return { lines, bases };

  const canonical = (html.match(/rel=["']canonical["']\s+href=["'](https?:\/\/[^"']+)["']/i) || [])[1];
  return canonical
    ? { lines: [canonical.replace(/\/$/, '')], bases: [hostOf(canonical)] }
    : { lines: [], bases: [] };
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

function domainsBlock(endpoints) {
  return `  "${PLUGIN_ID}": {\n    "endpoints": [\n${endpoints
    .map(e => `      { "id": "${e.id}", "label": "${e.label}", "url": "${e.url}" }`)
    .join(',\n')}\n    ]\n  }`;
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
  const domainEol = domainTextRaw.includes('\r\n') ? '\r\n' : '\n';
  const domains = JSON.parse(domainTextRaw);

  const existingPublishers = strings(plugin, /const PUBLISHERS = \[([\s\S]*?)\];/);
  const publishers = [...new Set([...parsePublishers(html), ...existingPublishers])].slice(0, 3);

  const resolvedLines = [];
  const resolvedBases = [];
  for (const publisher of publishers) {
    try {
      const { lines, bases } = await resolvePublisher(publisher);
      resolvedLines.push(...lines);
      resolvedBases.push(...bases);
      if (!lines.length) console.warn(`[warn] 未能解析 ${publisher}`);
    } catch (error) {
      console.warn(`[warn] 解析 ${publisher} 失败: ${error.message}`);
    }
  }
  const uniqueLines = [...new Set(resolvedLines)];
  const labels = ['线路一', '线路二', '线路三', '线路四', '线路五', '线路六'];

  const existingFallback = domains[PLUGIN_ID]?.endpoints || [];
  const endpoints = [];
  const add = (id, label, url) => {
    if (!url || endpoints.some(e => e.url === url)) return;
    const old = existingFallback.find(e => e.url === url);
    let nextId = id || old?.id || (endpoints.length ? `bak${endpoints.length}` : 'main');
    let suffix = 1;
    while (endpoints.some(e => e.id === nextId)) nextId = `bak${endpoints.length + suffix++}`;
    endpoints.push({ id: nextId, label: label || old?.label || old?.id, url });
  };
  add('main', labels[0], uniqueLines[0] || existingFallback[0]?.url || 'https://d36tmvlqa1tkhg.cloudfront.net');
  for (let i = 1; i < uniqueLines.length; i += 1) {
    add(`bak${i}`, labels[i] || `备用${i}`, uniqueLines[i]);
  }
  add(`bak${endpoints.length}`, '官网', 'https://www.51baoliao01.com');
  for (const endpoint of existingFallback) add(endpoint.id, endpoint.label || endpoint.id, endpoint.url);

  const allHosts = [...publishers, ...endpoints.map(e => e.url), ...resolvedBases].map(hostOf).filter(Boolean);
  const currentKnownHosts = strings(plugin, /const KNOWN_HOSTS = \[([\s\S]*?)\];/);
  const knownHosts = [...new Set([...currentKnownHosts, ...allHosts])];
  const currentLinkDomains = strings(plugin, /linkDomains: \[([\s\S]*?)\],/);
  const linkDomains = [...new Set([...currentLinkDomains, ...allHosts])];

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
  if (knownHosts.length !== currentKnownHosts.length) {
    plugin = replaceBlock(
      plugin,
      /const KNOWN_HOSTS = \[[\s\S]*?\];/,
      `const KNOWN_HOSTS = [\n${hostLines(knownHosts, '  ')}\n];`,
    );
  }
  if (linkDomains.length !== currentLinkDomains.length) {
    plugin = replaceBlock(
      plugin,
      /linkDomains: \[[\s\S]*?\],/,
      `linkDomains: [\n${hostLines(linkDomains, '    ')}\n  ],`,
    );
  }

  let domainText = domainTextRaw.replace(/\r\n/g, '\n');
  const domainTrailingNewline = domainText.endsWith('\n');
  const start = domainText.indexOf(`  "${PLUGIN_ID}": {`);
  if (start >= 0) {
    const end = domainText.indexOf('\n  }', start);
    if (end < 0) throw new Error(`domains.json 中 ${PLUGIN_ID} 代码块不完整`);
    domainText = domainText.slice(0, start) + domainsBlock(endpoints) + domainText.slice(end + 4);
  } else {
    const close = domainText.lastIndexOf('}');
    domainText = domainText.slice(0, close).replace(/\s*$/, '') + ',\n' + domainsBlock(endpoints) + '\n}\n';
  }
  if (domainEol === '\r\n') domainText = domainText.replace(/\n/g, '\r\n');
  if (!domainTrailingNewline) domainText = domainText.replace(/\r\n$/, '').replace(/\n$/, '');
  if (pluginEol === '\r\n') plugin = plugin.replace(/\n/g, '\r\n');

  await fs.writeFile(PLUGIN_FILE, plugin);
  await fs.writeFile(DOMAINS_FILE, domainText);

  console.log(`source: ${sourceUrl}`);
  console.log(`publishers: ${publishers.join(', ')}`);
  console.log(`endpoints: ${endpoints.map(e => e.url).join(', ')}`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
