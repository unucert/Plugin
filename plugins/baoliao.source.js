export const meta = {
  id: 'baoliao.source',
  name: '51爆料',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description: '51爆料单文件数据源：首页分区、分类分页、搜索、详情与 HLS 直连；线路从地址发布页自动解析。',
  mature: true,
  linkDomains: [
    '51blk17.com', '51blk16.com', '51blk15.com',
    '51baoliao01.com', 'www.51baoliao01.com', '51hlws.com',
    'www.51hlws.com', 'ymfnrqflg.cc', 'www.ymfnrqflg.cc',
    'wyblw.com', 'd36tmvlqa1tkhg.cloudfront.net', 'bottle.dmewywfwr.cc',
    'assert.dmewywfwr.cc', 'abroad.dmewywfwr.cc',
  ],
  timeouts: { read: 25, playback: 30 },
};

// 发布页只负责跳到中转页，中转页里的 Base64 解码后才给出当前线路。
const PUBLISHERS = ['https://51blk17.com', 'https://51blk16.com', 'https://51blk15.com'];

// 可选：填你自己的 raw domains.json 地址；留空则走发布页解析 + 内置兜底。
const DOMAIN_SEED = '';

const FALLBACK_ENDPOINTS = [
  { id: 'main', label: '线路一', url: 'https://bottle.dmewywfwr.cc' },
  { id: 'bak1', label: '线路二', url: 'https://assert.dmewywfwr.cc' },
  { id: 'bak2', label: '线路三', url: 'https://abroad.dmewywfwr.cc' },
  { id: 'bak3', label: '线路四', url: 'https://d36tmvlqa1tkhg.cloudfront.net' },
  { id: 'bak4', label: '官网', url: 'https://www.51baoliao01.com' },
];

const KNOWN_HOSTS = [
  '51blk17.com', '51blk16.com', '51blk15.com',
  '51baoliao01.com', 'www.51baoliao01.com', '51hlws.com',
  'www.51hlws.com', 'ymfnrqflg.cc', 'www.ymfnrqflg.cc',
  'wyblw.com', 'd36tmvlqa1tkhg.cloudfront.net', 'bottle.dmewywfwr.cc',
  'assert.dmewywfwr.cc', 'abroad.dmewywfwr.cc',
];

const norm = s => (typeof s === 'string' ? s : '');
const trim = s => norm(s).replace(/\s+/g, ' ').trim();
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};
const hostOf = url => (norm(url).match(/^https?:\/\/([^/]+)/i) || [])[1] || '';

function normalizeCover(url) {
  const raw = norm(url);
  if (/^\/\//.test(raw)) return `https:${raw}`;
  return /^https?:\/\//i.test(raw) ? raw : '';
}

// 站点封面返回的是 AES-128-CBC 密文（见 /usr/plugins/tbxw/js/zzz.js 的 decryptImage）。
// HGhub 原生支持 aes-cbc 资源变换，这里直接把密钥交给宿主解密成真正的图片。
const IMAGE_AES_KEY = 'ZjVkOTY1ZGY3NTMzNjI3MA==';
const IMAGE_AES_IV = 'OTdiNjAzOTRhYmMyZmJlMQ==';
function coverRef(url) {
  const raw = normalizeCover(url);
  if (!raw || /\/usr\//.test(raw)) return '';
  if (!/^https:\/\/pic\.tukqxb\.cn\//i.test(raw)) return raw;
  return { url: raw, transform: { type: 'aes-cbc', key: IMAGE_AES_KEY, iv: IMAGE_AES_IV, padding: 'pkcs7' } };
}

function coverFromHtml(html) {
  const m = norm(html).match(/loadBannerDirect\(\s*['"](https?:\/\/[^'"]+)['"]/i);
  return m ? normalizeCover(m[1]) : '';
}

// 详情页正文第一张图片用 data-xkrkllgl 指向加密原图。
function firstContentImage(html) {
  const m = norm(html).match(/data-xkrkllgl=["'](https?:\/\/[^"']+)["']/i);
  return m ? normalizeCover(m[1]) : '';
}

// 列表页用 loadBannerDirect 把封面塞进卡片脚本，直接从原始 HTML 按卡片 ID 取，
// 不依赖宿主对 script 节点的 innerHTML 序列化。
function coversOf(html) {
  const out = new Map();
  const re = /loadBannerDirect\(\s*['"](https?:\/\/[^'"]+)['"][\s\S]{0,300}?post-card-(\d+)/gi;
  let m;
  while ((m = re.exec(norm(html))) !== null) {
    const url = normalizeCover(m[1]);
    if (url && !out.has(m[2])) out.set(m[2], url);
  }
  return out;
}

function categoriesOf(doc) {
  const out = [];
  const seen = new Set();
  for (const a of doc.select('a[href*="/category/"]')) {
    const m = norm(a.attr('href')).match(/\/category\/([a-z0-9]+)\//i);
    const label = trim(a.text());
    if (!m || !label || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ id: m[1], label });
  }
  return out;
}

async function discoverOrigin(hg, ctx) {
  for (const publisher of PUBLISHERS) {
    try {
      const first = await hg.http.fetch({
        url: publisher,
        responseType: 'text',
        timeoutMs: 8000,
        credentials: 'omit',
        signal: ctx.signal,
      });
      if (!first.ok) continue;
      const jump = norm(first.data).match(/href=["'](https?:\/\/[^"']+)["']/i);
      if (!jump) continue;
      const second = await hg.http.fetch({
        url: jump[1],
        responseType: 'text',
        timeoutMs: 10000,
        credentials: 'omit',
        signal: ctx.signal,
      });
      if (!second.ok) continue;
      let html = norm(second.data);
      const b64 = html.match(/Base64\.decode\(['"]([^'"]+)['"]\)/);
      if (b64) html = hg.codec.utf8Decode(hg.codec.base64Decode(b64[1]));
      // 线路名是页面现场随机抽的词（泛解析，任意子域等价），基域名变化时沿用内置端点的词即可。
      const primary = html.match(/lineAry\s*=\s*[\s\S]{0,300}?['"]\.([a-z0-9.-]+)['"]/i);
      if (primary && /^[a-z0-9.-]+$/i.test(primary[1])) {
        const word = (hostOf(FALLBACK_ENDPOINTS[0].url).split('.')[0]) || 'www';
        return `https://${word}.${primary[1]}`;
      }
      const target = html.match(/line4Target\s*=\s*["']([^"']+)["']/i);
      if (target && /^[a-z0-9.-]+$/i.test(target[1])) return `https://${target[1]}`;
      const canon = html.match(/rel=["']canonical["']\s+href=["'](https?:\/\/[^"']+)["']/i);
      if (canon) return canon[1].replace(/\/$/, '');
    } catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
    }
  }
  return '';
}

export default hg => {
  function baseOf() {
    const current = hg.endpoint && hg.endpoint.current;
    return (current && current.url) || FALLBACK_ENDPOINTS[0].url;
  }

  async function fetchText(path, ctx, ttl) {
    const url = path.startsWith('http') ? path : `${baseOf()}${path}`;
    const res = await hg.http.fetch({
      url,
      headers: { Accept: 'text/html,application/xhtml+xml' },
      signal: ctx.signal,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 3600 } } : {}),
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `站点返回 ${res.status}`);
    return res.data;
  }

  async function fetchDoc(path, ctx, ttl) {
    return hg.html.parse(await fetchText(path, ctx, ttl));
  }

  function cardsOf(root, covers) {
    const out = [];
    const seen = new Set();
    for (const card of root.select('div.post-card')) {
      const m = norm(card.attr('id')).match(/post-card-(\d+)/);
      if (!m || seen.has(m[1])) continue;
      const head = card.first('h2.post-card-title');
      const img = card.first('img');
      const title = trim(head && head.text()) || trim(img && img.attr('alt'));
      if (!title) continue;
      seen.add(m[1]);
      const item = { id: m[1], title, type: 'movie' };
      const cover = (covers && covers.get(m[1]))
        || coverFromHtml(card.html())
        || normalizeCover(norm(img && img.attr('z-image-loader-url')) || norm(img && img.attr('src')));
      if (cover) {
        const ref = coverRef(cover);
        if (ref) item.cover = ref;
      }
      const badge = card.first('span.wraps');
      const badgeText = trim(badge && badge.text());
      if (badgeText && badgeText.length <= 8) item.badge = badgeText;
      out.push(item);
    }
    return out;
  }

  function hasNext(root, nextHref) {
    if (root.select(`a[href="${nextHref}"]`).length) return true;
    const info = root.first('span.page-info');
    const text = trim(info && info.text());
    const m = text.match(/^(\d+)\s*\/\s*(\d+)$/);
    return !!(m && Number(m[1]) < Number(m[2]));
  }

  function playerNodes(doc) {
    return doc.select('div.dplayer');
  }

  function configOf(node) {
    const raw = norm(node.attr('data-config'));
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function probeMedia(url, ctx) {
    try {
      let res = await hg.http.fetch({ url, method: 'HEAD', signal: ctx.signal });
      if (!res.ok) {
        res = await hg.http.fetch({ url, headers: { Range: 'bytes=0-1' }, signal: ctx.signal });
      }
      return { res };
    } catch (error) {
      return { res: null, error };
    }
  }

  return {
    endpoints: {
      async list({ refresh }, ctx) {
        const key = 'endpoints';
        if (!refresh) {
          const cached = await hg.storage.get(key);
          if (Array.isArray(cached) && cached.length) return cached;
        }
        let list = FALLBACK_ENDPOINTS.map(e => ({ ...e }));
        if (DOMAIN_SEED) {
          try {
            const res = await hg.http.fetch({
              url: DOMAIN_SEED,
              responseType: 'text',
              timeoutMs: 8000,
              credentials: 'omit',
              signal: ctx.signal,
            });
            if (res.ok) {
              const all = JSON.parse(res.data);
              const got = (all[meta.id] || {}).endpoints;
              if (Array.isArray(got) && got.length) {
                const clean = got
                  .filter(e => e && /^https:\/\/[^/]+$/i.test(e.url))
                  .map(e => ({ id: String(e.id), label: e.label || e.id, url: e.url.replace(/\/$/, '') }));
                if (clean.length) list = clean;
              }
            }
          } catch (error) {
            if (error && error.code === 'CANCELLED') throw error;
          }
        } else {
          const found = await discoverOrigin(hg, ctx);
          if (found && found !== list[0].url) {
            list = [{ id: 'main', label: '主站', url: found }]
              .concat(list.filter(e => e.url !== found));
          }
        }
        await hg.storage.set(key, list, { ttlSec: 21600 });
        return list;
      },
    },

    home: {
      async getSections(params, ctx) {
        const raw = await fetchText('/', ctx, 900);
        const doc = hg.html.parse(raw);
        const cats = categoriesOf(doc).slice(0, 5);
        const titles = ['最新更新', '热门推荐', '每日更新', '精选内容', '榜单'];
        const sections = [];
        for (let i = 0; i < cats.length; i += 1) {
          const path = `/category/${cats[i].id}/`;
          const sectionRaw = await fetchText(path, ctx, 900);
          const items = cardsOf(hg.html.parse(sectionRaw), coversOf(sectionRaw));
          if (!items.length) continue;
          sections.push({ id: `s${sections.length}`, title: titles[i] || cats[i].label, layout: 'grid', items });
        }
        if (!sections.length) {
          const items = cardsOf(doc, coversOf(raw));
          if (items.length) sections.push({ id: 's0', title: '最新更新', layout: 'grid', items });
        }
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页结构已变化');
        return { items: sections, next: null };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        let cached = await hg.storage.get('cats');
        if (Array.isArray(cached) && cached.length) return cached;
        const doc = await fetchDoc('/', ctx, 900);
        const cats = categoriesOf(doc);
        if (!cats.length) throw new hg.PluginError('UPSTREAM_CHANGED', '分类结构已变化');
        await hg.storage.set('cats', cats, { ttlSec: 21600 });
        return cats;
      },

      async list(params, ctx) {
        const slug = norm(params.categoryId).toLowerCase();
        if (!/^[a-z0-9]+$/.test(slug)) {
          throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        }
        const want = pageNo(params.cursor);
        const base = `/category/${slug}/`;
        const path = want === 1 ? base : `${base}${want}/`;
        const raw = await fetchText(path, ctx, 300);
        const doc = hg.html.parse(raw);
        const items = cardsOf(doc, coversOf(raw));
        const out = { items };
        if (items.length && hasNext(doc, `${base}${want + 1}/`)) out.next = String(want + 1);
        return out;
      },
    },

    search: {
      async search(params, ctx) {
        const query = trim(params.query);
        if (!query) return { items: [], next: null };
        const want = pageNo(params.cursor);
        const base = `/search/${encodeURIComponent(query)}/`;
        const path = want === 1 ? base : `${base}${want}/`;
        const raw = await fetchText(path, ctx, 120);
        const doc = hg.html.parse(raw);
        const items = cardsOf(doc, coversOf(raw));
        const out = { items };
        if (items.length && hasNext(doc, `${base}${want + 1}/`)) out.next = String(want + 1);
        return out;
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = norm(params.id);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const raw = await fetchText(`/archives/${id}/`, ctx, 120);
        const doc = hg.html.parse(raw);

        const h1 = doc.first('h1');
        let title = trim(h1 && h1.text());
        if (!title) {
          const tag = doc.first('title');
          title = trim(tag && tag.text()).split(/\s+-\s+/)[0];
        }
        if (!title) throw new hg.PluginError('UPSTREAM_CHANGED', '详情结构已变化');

        const detail = { id, title, type: 'movie', playlists: [] };
        const cover = coverRef(coverFromHtml(raw) || firstContentImage(raw));
        if (cover) detail.cover = cover;

        const desc = doc.first('meta[name="description"]');
        const description = trim(desc && desc.attr('content'));
        if (description) detail.description = description.slice(0, 5000);

        const players = playerNodes(doc);
        const tagSet = [];
        for (const node of players) {
          for (const one of norm(node.attr('data-video_tag_name')).split(',')) {
            const text = trim(one);
            if (text && text.length <= 30 && tagSet.indexOf(text) < 0) tagSet.push(text);
          }
        }
        const category = trim(players.length ? players[0].attr('data-video_type_name') : '');
        if (category && tagSet.indexOf(category) < 0) tagSet.unshift(category);
        if (tagSet.length) detail.tags = tagSet.slice(0, 20);

        const episodes = [];
        for (const node of players) {
          const videoId = trim(node.attr('data-video_id'));
          if (!videoId) continue;
          const fullTitle = trim(node.attr('data-video_title'));
          const index = episodes.length + 1;
          const ep = { id: videoId, index, label: players.length > 1 ? String(index) : '正片' };
          if (fullTitle && players.length > 1) ep.title = fullTitle.slice(-60);
          episodes.push(ep);
        }
        if (!episodes.length) {
          throw new hg.PluginError('CONTENT_LOCKED', '这篇只有图集，没有可播放的视频');
        }
        detail.playlists.push({ id: 'main', label: '正片', kind: 'main', episodes });
        if (episodes.length === 1) detail.type = 'movie';
        else detail.type = 'series';
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = norm(params.mediaId);
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const want = trim(params.episodeId);

        // 播放地址里的 auth_key 由页面渲染时签出，不缓存，每次现取
        const raw = await fetchText(`/archives/${id}/`, ctx, 0);
        const doc = hg.html.parse(raw);
        const players = playerNodes(doc);
        if (!players.length) throw new hg.PluginError('CONTENT_LOCKED', '这篇没有可播放的视频');

        let node = players.find(n => trim(n.attr('data-video_id')) === want);
        if (!node && players.length === 1) node = players[0];
        if (!node) throw new hg.PluginError('CONTENT_LOCKED', '这个分集已不存在，回到详情刷新一下');

        const config = configOf(node);
        const video = config && config.video;
        const url = norm(video && video.url);
        if (!url) throw new hg.PluginError('CONTENT_LOCKED', '这条视频没有播放地址');

        const probe = await probeMedia(url, ctx);
        if (probe.res && !probe.res.ok) {
          hg.log.warn(`取流地址探测返回 ${probe.res.status}，仍按上游地址返回`);
        }
        if (!probe.res) hg.log.warn('取流地址探测失败，直接返回上游地址');

        const headers = (probe.res && probe.res.headers) || {};
        const finalUrl = (probe.res && probe.res.url) || url;
        const contentType = norm(headers['content-type']).toLowerCase();
        const isHls = norm(video && video.type) === 'hls'
          || /\.m3u8(\?|$)/i.test(finalUrl)
          || /mpegurl/.test(contentType);

        const stream = { url: finalUrl, kind: 'media', format: isHls ? 'hls' : 'progressive' };
        return { streams: [stream] };
      },

      async matchUrl(params) {
        const raw = norm(params.url);
        const host = hostOf(raw).toLowerCase().split(':')[0];
        const current = hg.endpoint && hg.endpoint.current;
        const currentHost = current ? hostOf(current.url).toLowerCase().split(':')[0] : '';
        const known = KNOWN_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
        if (!known && host !== currentHost) return null;
        const m = raw.match(/\/(?:archives|index\.php\/archives)\/(\d+)(?:\.html|\/)?/i);
        if (!m) return null;
        return { mediaId: m[1] };
      },
    },
  };
};
