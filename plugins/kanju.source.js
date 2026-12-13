/**
 * 看剧AI（kanju.ai / kanju58.com）数据源插件
 *
 * 域名：kanju.ai 是长期主域名，kanju58.com 是并行镜像，站点偶尔把旧域名跳到新域名。
 * 所有请求都走 request()：连不上或 5xx 就换下一个已知域名重试，被 302 时按响应的最终
 * 地址更新当前源；同时注册 endpoints，宿主可以列出/切换线路。
 *
 * 上游是 React SPA + JSON API，所有 /v1/ 内容接口都要求签名：
 *   signature = HMAC-SHA256(key, `${METHOD}\n${path}${search}\n${timestampMs}\n${nonce}`)
 * key 与客户端头取自站点前端 assets/movie-card-runtime-*.js，属公开常量。
 * 这里用宿主的 hg.crypto.hmac 现算，nonce 用 hg.crypto.randomBytes(16)。
 *
 * 播放是两段式：GET /v1/playback/resolve/{episodeToken} 只给出线路清单，每条线路的
 * url 是 `resolve://<ticket>`（url_kind: resolve_ticket, resolve_required: true）；
 * 再把 ticket POST 到 /v1/playback/resolve-line?view=compact，才拿到带签名的真实地址
 * （目前见到 mp4 直链，形如 lf6-csp-sign.bytetos.com/...?x-expires=&x-signature=）。
 * 线路与集数免登录（minimum_user_level: 0），部分线路本身会说“资源暂时不可用”，
 * 所以按优先级逐条试，取第一条拿得到的。
 *
 * 边界：站点是免费试看模式。剧集前几集免登录可直接播，后面的集数以及大部分电影会返回
 * 401 playback_user_session_required（该内容需要登录后播放）。登录走 auth 能力：
 * POST /v1/users/password/login {account, password}，会话是 cookie（ai_movie_session，一年期），
 * 由宿主的插件 Cookie 罐持久保存，所以进程重启后仍保持登录；会话缺失时抛 AUTH_REQUIRED
 * 引导登录，内容本身不可用（第三方线路一律 invalid_public_playback_id）才报 CONTENT_LOCKED。
 *
 * 稳定性：上游是多实例，且经常 503、偶尔返回 200 但列表为空（连 pagination.total 都没有），
 * 所以列表/分集都做了「空结果退避重试」，5xx 先在同域名重试、再换镜像域名。
 */
export const meta = {
  id: 'kanju.source',
  name: '看剧AI',
  version: '1.1.0',
  protocol: 1,
  kind: 'source',
  description: '看剧AI（kanju.ai）：首页分区、分类筛选、搜索、详情、剧集列表与在线播放；支持账号密码登录。',
  mature: false,
  linkDomains: ['kanju.ai', 'www.kanju.ai', 'kanju58.com', 'www.kanju58.com'],
  timeouts: { read: 20, playback: 15 },
};

// kanju.ai 是长期主域名，kanju58.com 等是并行镜像，站点有时会把旧域名跳到新域名。
// 两者接口与内容一致，签名也不绑定主机名（只签 method + path + 时间戳 + nonce），
// 所以请求可以整体换域名重试。
const DEFAULT_ORIGIN = 'https://kanju.ai';
const KNOWN_ORIGINS = ['https://kanju.ai', 'https://kanju58.com'];
const SIGN_KEY = '557d0e4ae929f438da6bd84412374e6086b8af09b3fed54bf22601d5bf8c54a0';
const CLIENT_HEADERS = {
  'x-ai-movie-client-name': 'dianyingtiantang-frontend',
  'x-ai-movie-client-version': '1.0.0',
  'x-ai-movie-protocol-version': '2026-07-05.library-v2.playback-v1',
  'x-ai-movie-build-version': 'dianyingtiantang-v2026.12.13.1-five-site-5d02107abf08-web',
};

const KIND_LABEL = {
  movie: '电影',
  series: '电视剧',
  anime: '动漫',
  variety: '综艺',
  short_drama: '短剧',
};
const KIND_TYPE = {
  movie: 'movie',
  series: 'series',
  anime: 'anime',
  variety: 'variety',
  short_drama: 'short',
};

const norm = v => (typeof v === 'string' ? v : '');
const hex = bytes => Array.from(bytes, b => (b < 16 ? '0' : '') + b.toString(16)).join('');

function query(params) {
  const parts = [];
  for (const key of Object.keys(params || {})) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join('&');
}

function originOf(url) {
  const match = norm(url).match(/^https?:\/\/[^/?#]+/i);
  return match ? match[0].toLowerCase() : '';
}

function hostOf(origin) {
  return originOf(origin).replace(/^https?:\/\//i, '');
}

export default hg => {
  // 当前使用的站点源：优先取宿主为 endpoints 选定的线路，否则用主域名。
  let origin = originOf(hg.endpoint && hg.endpoint.current && hg.endpoint.current.url) || DEFAULT_ORIGIN;
  // 本次会话里确认拿不到地址的第三方线路，避免每次都白试一遍
  const unusableProviders = new Set();

  function signedHeaders(method, pathWithQuery) {
    const timestamp = String(Date.now());
    const nonce = hex(hg.crypto.randomBytes(16));
    const message = [method, pathWithQuery, timestamp, nonce].join('\n');
    const signature = hex(hg.crypto.hmac('sha256', SIGN_KEY, message));
    return {
      accept: 'application/json',
      'x-ai-movie-site-host': hostOf(origin),
      'x-ai-movie-timestamp': timestamp,
      'x-ai-movie-nonce': nonce,
      'x-ai-movie-signature': signature,
      ...CLIENT_HEADERS,
    };
  }

  /**
   * 所有请求的出口。失败（连不上或 5xx）就换下一个已知域名重试一次；
   * 请求被 302 到新域名时，用响应里的最终地址更新 origin，后续请求直接走新域名。
   */
  async function request(path, options) {
    const { method = 'GET', params, body, ttlSec, ctx } = options || {};
    const search = query(params);
    const target = search ? `${path}?${search}` : path;
    const order = [origin, ...KNOWN_ORIGINS.filter(item => item !== origin)];
    let lastError = null;

    for (const base of order) {
      // 上游 503 很常见，同一个域名先退避重试一次，再考虑换域名
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let res;
        try {
          res = await hg.http.fetch({
            url: base + target,
            method,
            headers: signedHeaders(method, target),
            ...(body ? { body: { json: body } } : {}),
            responseType: 'text',
            timeoutMs: 20000,
            credentials: 'include',
            retry: method === 'GET' ? 2 : 0,
            signal: ctx && ctx.signal,
            ...(ttlSec ? { cache: { ttlSec, staleIfErrorSec: 3600 } } : {}),
          });
        } catch (error) {
          if (error && error.code === 'CANCELLED') throw error;
          lastError = error;
          break;
        }

        // 只有真的被重定向到别的域名才换源。备用域名兜底成功不算——Cookie 按域名隔离，
        // 换了域名登录态就丢，会表现为「明明登录了还一直 401」。
        const landed = originOf(res.url);
        if (landed && landed !== base) origin = landed;

        if (res.status >= 500) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `看剧AI 返回 ${res.status}`);
          if (attempt === 0) {
            await wait(300);
            continue;
          }
          break;
        }
        return { status: res.status, ok: res.ok, data: res.data };
      }
    }

    if (lastError instanceof hg.PluginError) throw lastError;
    throw new hg.PluginError('NETWORK', '看剧AI 连不上（已知域名都试过了）');
  }

  async function getJSON(path, params, ctx, ttlSec) {
    const res = await request(path, { params, ctx, ttlSec });
    if (!res.ok) {
      throw new hg.PluginError('UPSTREAM_ERROR', `看剧AI 返回 ${res.status}`);
    }
    try {
      return JSON.parse(res.data);
    } catch {
      throw new hg.PluginError('UPSTREAM_CHANGED', '看剧AI 返回的不是 JSON（可能被上游拦截或降级）');
    }
  }

  function wait(ms) {
    return new Promise(resolve => {
      if (typeof setTimeout === 'function') setTimeout(resolve, ms);
      else resolve();
    });
  }

  /**
   * 上游是多实例，个别实例会返回 200 但内容为空、连 pagination.total 都没有（不是真空结果，
   * 空结果会带 total: 0）。这种就是没取到数据，退避重试几次；分类页重试后仍为空按可重试错误报，
   * 免得用户看到空列表以为「这站没资源」。
   */
  async function getStableJSON(path, params, ctx, ttlSec, isEmpty, attempts = 3) {
    let data = await getJSON(path, params, ctx, ttlSec);
    for (let round = 1; round < attempts && isEmpty(data); round += 1) {
      await wait(120 * round);
      data = await getJSON(path, params, ctx, 0);
    }
    return data;
  }

  const emptyBrowse = data => !(data.cards || []).length && !(data.pagination || {}).total;
  const emptyEpisodes = data => !(data.episodes || []).length && !(data.episode_pagination || {}).total_count;

  /**
   * POST 接口（播放线路、登录、登出）用：同一套签名，方法为 POST、body 为 JSON。
   * 返回 { status, ok, data }，由调用方决定哪些状态算“这条线路不行”。
   */
  async function postJSON(path, params, body, ctx) {
    let res;
    try {
      res = await request(path, { method: 'POST', params, body, ctx });
    } catch (error) {
      if (error && error.code === 'UPSTREAM_ERROR') throw error;
      throw new hg.PluginError('UPSTREAM_ERROR', `看剧AI 请求失败：${(error && error.message) || error}`);
    }
    let data = null;
    try {
      data = JSON.parse(res.data);
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data };
  }

  function toItem(card) {
    if (!card || !card.id) return null;
    const season = (card.seasons || [])[0] || {};
    const genres = card.genres || [];
    return {
      id: card.id,
      title: norm(card.title) || '未命名',
      type: KIND_TYPE[card.content_kind] || 'other',
      cover: norm(card.poster_url) || undefined,
      backdrop: norm(card.backdrop_url) || norm(card.carousel_url) || undefined,
      tags: genres.slice(0, 8),
      year: card.year || undefined,
      description: norm(card.remarks) || genres.slice(0, 3).join(' / '),
      badge: norm(card.remarks) || undefined,
      stats: {
        hot: card.heat_value || undefined,
        plays: card.playback_count || undefined,
      },
      updatedAt: card.updated_at ? Date.parse(card.updated_at) || undefined : undefined,
      episodeCount: season.episode_count || card.available_episode_count || undefined,
    };
  }

  function toItems(cards) {
    return (cards || []).map(toItem).filter(Boolean);
  }

  function toEpisode(ep, index) {
    const number = ep.number || index;
    return {
      // 播放接口认的是 token，不是列表里的 id；token 同样是稳定的 av_ 标识
      id: norm(ep.token) || ep.id,
      index,
      episodeNumber: number,
      label: String(number),
      title: norm(ep.title) || `第${number}集`,
    };
  }

  function pageOf(data, cursor) {
    const pag = data.pagination || {};
    const page = Number(cursor) > 0 ? Number(cursor) : 1;
    return {
      items: toItems(data.cards || []),
      next: pag.has_more ? String(page + 1) : null,
      total: pag.total || undefined,
    };
  }

  /** 线路的票据：`resolve://<ticket>` 去掉协议，或 resolve_ticket 的裸值。 */
  function ticketOf(line) {
    const raw = norm(line && line.url).trim();
    if (raw.startsWith('resolve://')) return raw.slice('resolve://'.length).trim();
    if (line && line.url_kind === 'resolve_ticket' && raw) return raw;
    return '';
  }

  /**
   * 线路标识：上游的 `id`/`playback_source_id` 是 `playback:yj:<随机>`，每次 resolve 都变，
   * 不能用来记忆用户选择；provider_id（official-r、bytevod-lv3…）在同一集内稳定。
   */
  function lineId(line) {
    return norm(line.provider_id) || norm(line.play_from) || norm(line.playback_source_id) || norm(line.id);
  }

  function lineLabel(line) {
    return norm(line.display_label) || norm(line.label) || norm(line.provider_id) || '线路';
  }

  function streamFormat(url, urlKind) {
    const kind = norm(urlKind).toLowerCase();
    const lower = norm(url).toLowerCase();
    if (kind === 'hls' || kind === 'm3u8' || lower.includes('.m3u8')) return 'hls';
    if (kind === 'dash' || kind === 'mpd' || lower.includes('.mpd')) return 'dash';
    return 'progressive';
  }

  /** 签名直链带 x-expires（秒级 Unix 时间），据此给出播放信息失效时间。 */
  function expiresAtOf(url) {
    const match = norm(url).match(/[?&]x-expires=(\d{9,})/);
    return match ? Number(match[1]) * 1000 : undefined;
  }

  /** 形如 xxx.jpg~tplv-...-image.image 的地址：内容是 mp4，但地址和 content-type 都像图片。 */
  function looksLikeImage(url) {
    return /\.(?:jpe?g|png|webp)(?:[?#~]|$)/i.test(norm(url));
  }

  function playbackInfoOf(target, line, lines) {
    const servers = [];
    const seen = new Set();
    for (const item of lines) {
      const id = lineId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      servers.push({ id, label: lineLabel(item) });
    }
    return {
      streams: [
        {
          url: norm(target.url),
          kind: 'media',
          format: streamFormat(target.url, target.url_kind),
          label: lineLabel(target) || (line ? lineLabel(line) : undefined),
          serverId: lineId(target) || (line ? lineId(line) : undefined) || undefined,
        },
      ],
      servers,
      expiresAt: expiresAtOf(target.url),
    };
  }

  function isOfficial(line) {
    return norm(line.provider_id).toLowerCase().startsWith('official') || lineLabel(line).includes('官方');
  }

  /**
   * 线路排序：能用的排前面。实测官方线路稳定可播，第三方（西瓜/红牛/极速…）对没有网页会话的
   * 客户端会返回 invalid_public_playback_id，因此先按「免等级 + 官方」排序，再按上游权重。
   */
  function orderLines(lines) {
    const score = line => {
      const level = Number(line.minimum_user_level) || 0;
      return (level === 0 ? 2 : 0) + (isOfficial(line) ? 1 : 0);
    };
    return [...lines].sort((a, b) => {
      const diff = score(b) - score(a);
      if (diff) return diff;
      const weightA = Number(a.preference_weight);
      const weightB = Number(b.preference_weight);
      if (Number.isFinite(weightA) && Number.isFinite(weightB) && weightA !== weightB) return weightB - weightA;
      return (b.selected ? 1 : 0) - (a.selected ? 1 : 0);
    });
  }

  /** 当前登录用户；未登录或被踢下线时返回 null。会话靠宿主的插件 Cookie 罐维持。 */
  async function currentUser(ctx) {
    try {
      const res = await request('/v1/users/me', { ctx });
      if (!res.ok) return null;
      const data = JSON.parse(res.data);
      return data && data.id ? data : null;
    } catch {
      return null;
    }
  }

  function profileOf(user) {
    return {
      id: user.id,
      name: norm(user.display_name) || norm(user.account) || '已登录',
      description: norm(user.account) || undefined,
    };
  }

  /** episodeId 既可能是 token，也可能来自旧记录里的列表 id，两种都试。 */
  async function playbackLines(mediaId, episodeId, ctx) {
    const direct = await getJSON(`/v1/playback/resolve/${encodeURIComponent(episodeId)}`, { view: 'compact' }, ctx, 0).catch(
      () => null,
    );
    if (direct && Array.isArray(direct.line_options) && direct.line_options.length) return direct;

    for (let page = 1; page <= 10; page += 1) {
      const data = await getJSON(
        `/v1/catalog/${encodeURIComponent(mediaId)}/episodes`,
        { limit: 100, offset: (page - 1) * 100, fallback: 'default' },
        ctx,
        600,
      );
      const episodes = data.episodes || [];
      const hit = episodes.find(ep => ep.id === episodeId || norm(ep.token) === episodeId);
      if (hit && hit.token) {
        return getJSON(`/v1/playback/resolve/${encodeURIComponent(hit.token)}`, { view: 'compact' }, ctx, 0);
      }
      if (!(data.episode_pagination || {}).has_more) break;
    }
    throw new hg.PluginError('CONTENT_LOCKED', '看剧AI 没有给出这一集的播放地址');
  }

  async function bootstrap(ctx) {
    return getJSON('/v1/runtime/bootstrap', {}, ctx, 21600);
  }

  return {
    auth: {
      async getMethods() {
        return {
          registerUrl: `${origin}/register`,
          methods: [
            {
              id: 'password',
              label: '账号密码登录',
              form: {
                title: '登录看剧AI',
                description: '登录后可以播放需要账号的剧集与电影。账号只在登录时提交给看剧AI。',
                submitLabel: '登录',
                fields: [
                  { key: 'account', type: 'email', label: '邮箱', placeholder: '看剧AI 的注册邮箱', required: true },
                  { key: 'password', type: 'password', label: '密码', required: true },
                ],
              },
            },
          ],
        };
      },

      async submit(params, ctx) {
        if (norm(params.methodId) && norm(params.methodId) !== 'password') {
          throw new hg.PluginError('UNSUPPORTED', '看剧AI 只支持账号密码登录');
        }
        const values = params.values || {};
        const account = norm(values.account).trim();
        const password = typeof values.password === 'string' ? values.password : '';
        if (!account || !password) throw new hg.PluginError('INVALID_ARGUMENT', '请填写账号和密码');

        const res = await postJSON('/v1/users/password/login', undefined, { account, password }, ctx);
        const data = res.data || {};
        if (!res.ok) {
          const message = norm(data.message) || norm(data.error && data.error.message) || `登录失败（${res.status}）`;
          const code = res.status === 401 || res.status === 403 ? 'AUTH_INVALID' : 'UPSTREAM_ERROR';
          throw new hg.PluginError(code, message);
        }

        const user = await currentUser(ctx);
        if (!user) throw new hg.PluginError('UPSTREAM_ERROR', '登录成功但会话未生效，请重试');
        return { status: 'ok', user: profileOf(user) };
      },

      async getProfile(params, ctx) {
        const user = await currentUser(ctx);
        return user ? profileOf(user) : null;
      },

      async logout(params, ctx) {
        try {
          await postJSON('/v1/users/logout', undefined, {}, ctx);
        } catch {
          // 上游登出失败也要清本地会话
        }
        if (hg.cookies && typeof hg.cookies.clear === 'function') {
          try {
            await hg.cookies.clear({ url: origin });
          } catch {
            // 忽略
          }
        }
      },
    },

    endpoints: {
      async list() {
        // 第一项是默认线路；宿主要求列表本身不依赖工厂联网，这里只用固定清单。
        return KNOWN_ORIGINS.map((url, index) => ({
          id: hostOf(url),
          label: index === 0 ? '主域名' : '备用域名',
          url,
        }));
      },
    },

    home: {
      async getSections(params, ctx) {
        const data = await getStableJSON(
          '/v1/feed/home',
          { scope: 'public', mode: 'preview', sections: 10, cards: 20 },
          ctx,
          300,
          value => !(value.sections || []).length,
          2,
        );
        const sections = [];
        for (const section of data.sections || []) {
          const items = toItems(section.cards);
          if (!items.length) continue;
          sections.push({
            id: section.id,
            title: norm(section.title) || '推荐',
            layout: section.role === 'primary' ? 'banner' : 'row',
            imageAspect: section.role === 'primary' ? 'landscape' : 'portrait',
            items,
          });
        }
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页结构已变化');
        return { items: sections, next: null };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const ui = (await bootstrap(ctx)).catalog_ui || {};
        const catalogs = ui.catalogs || [];
        return catalogs.map(catalog => {
          const rows = catalog.rows || [];
          const filters = rows
            .filter(row => row.key !== 'sort' && Array.isArray(row.options) && row.options.length)
            .map(row => ({
              id: row.key,
              label: norm(row.label) || row.key,
              options: row.options
                .filter(option => option.enabled !== false)
                .map(option => ({ id: norm(option.key) || norm(option.label), label: norm(option.label) || norm(option.key) })),
            }));
          const sortRow = rows.find(row => row.key === 'sort');
          const sorts = sortRow
            ? (sortRow.options || []).filter(o => o.enabled !== false).map(o => ({
              id: norm(o.key) || norm(o.label),
              label: norm(o.label) || norm(o.key),
            }))
            : undefined;
          return {
            id: catalog.kind,
            label: KIND_LABEL[catalog.kind] || catalog.kind,
            filters: filters.length ? filters : undefined,
            sorts,
          };
        });
      },

      async list(params, ctx) {
        const kind = norm(params.categoryId);
        if (!kind) throw new hg.PluginError('INVALID_ARGUMENT', '缺少分类 id');
        const limit = Math.min(Math.max(Number(params.limit) || 24, 2), 50);
        const page = Number(params.cursor) > 0 ? Number(params.cursor) : 1;
        const request = {
          kind,
          page,
          limit,
          offset: (page - 1) * limit,
        };
        const filters = params.filters || {};
        for (const key of Object.keys(filters)) {
          const value = Array.isArray(filters[key]) ? filters[key][0] : filters[key];
          if (value) request[key] = value;
        }
        if (params.sort) request.sort = params.sort;
        const data = await getStableJSON('/v1/browse/catalog', request, ctx, 300, emptyBrowse);
        if (!(data.cards || []).length && !(data.pagination || {}).total) {
          throw new hg.PluginError('UPSTREAM_ERROR', '看剧AI 暂时没返回片单，请重试');
        }
        return pageOf(data, params.cursor);
      },
    },

    search: {
      async search(params, ctx) {
        const keyword = norm(params.query).trim();
        if (!keyword) return { items: [], next: null };
        const limit = Math.min(Math.max(Number(params.limit) || 24, 2), 50);
        const page = Number(params.cursor) > 0 ? Number(params.cursor) : 1;
        const data = await getStableJSON(
          '/v1/browse/catalog',
          { q: keyword, page, limit, offset: (page - 1) * limit },
          ctx,
          120,
          emptyBrowse,
        );
        return pageOf(data, params.cursor);
      },

      async suggest(params, ctx) {
        const data = await getJSON(
          '/v1/suggest',
          { q: norm(params.query), mode: 'home', scope: 'public' },
          ctx,
          120,
        );
        const list = data.suggestions || [];
        return list.map(item => norm(item.label)).filter(Boolean).slice(0, 8);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = norm(params.id);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '缺少影片 id');
        const detail = await getJSON(`/v1/catalog/${encodeURIComponent(id)}/detail`, {}, ctx, 900);
        const episodesData = await getStableJSON(
          `/v1/catalog/${encodeURIComponent(id)}/episodes`,
          { limit: 50, offset: 0, fallback: 'default' },
          ctx,
          600,
          emptyEpisodes,
        );
        const episodes = (episodesData.episodes || []).map((ep, index) => toEpisode(ep, index + 1));
        const pag = episodesData.episode_pagination || {};
        const genres = detail.genres || [];
        const description = norm(detail.description);
        const people = []
          .concat((detail.actors || []).map(name => ({ name, role: '演员' })))
          .concat((detail.directors || []).map(name => ({ name, role: '导演' })));
        return {
          id: detail.id || id,
          title: norm(detail.title) || '未命名',
          type: KIND_TYPE[detail.content_kind] || 'other',
          cover: norm(detail.poster_url) || undefined,
          backdrop: norm(detail.backdrop_url) || norm(detail.carousel_url) || undefined,
          description: description.length > 12 ? description : [norm(detail.area), genres.slice(0, 4).join(' / ')].filter(Boolean).join(' · '),
          tags: genres.slice(0, 10),
          year: detail.year || undefined,
          status: detail.is_completed ? 'finished' : 'ongoing',
          episodeCount: detail.available_episode_count || undefined,
          totalEpisodes: detail.episode_count || undefined,
          stats: {
            hot: detail.heat_value || undefined,
            plays: detail.playback_count || undefined,
          },
          people: people.length ? people : undefined,
          playlists: [
            {
              id: 'main',
              label: '剧集',
              kind: 'main',
              episodes,
              next: pag.has_more ? '2' : null,
            },
          ],
        };
      },

      async listEpisodes(params, ctx) {
        const limit = Math.min(Math.max(Number(params.limit) || 50, 2), 100);
        const page = Number(params.cursor) > 0 ? Number(params.cursor) : 1;
        const data = await getStableJSON(
          `/v1/catalog/${encodeURIComponent(norm(params.mediaId))}/episodes`,
          { limit, offset: (page - 1) * limit, fallback: 'default' },
          ctx,
          600,
          emptyEpisodes,
        );
        const pag = data.episode_pagination || {};
        return {
          items: (data.episodes || []).map((ep, index) => toEpisode(ep, (page - 1) * limit + index + 1)),
          next: pag.has_more ? String(page + 1) : null,
          total: pag.total_count || undefined,
        };
      },

      async resolvePlayback(params, ctx) {
        const mediaId = norm(params.mediaId);
        const episodeId = norm(params.episodeId);
        if (!mediaId || !episodeId) throw new hg.PluginError('INVALID_ARGUMENT', '缺少 mediaId 或 episodeId');

        const resolved = await playbackLines(mediaId, episodeId, ctx);
        const lines = (resolved.line_options || []).filter(line => lineId(line) && ticketOf(line));
        if (!lines.length) throw new hg.PluginError('CONTENT_LOCKED', '看剧AI 没有给出可用的播放线路');

        // 已经确认拿不到地址的第三方线路先跳过，但别把候选清空
        const usable = lines.filter(line => !unusableProviders.has(lineId(line)));
        const pool = usable.length ? usable : lines;

        const wanted = norm(params.serverId);
        const candidates = (wanted ? pool.filter(line => lineId(line) === wanted) : orderLines(pool)).slice(
          0,
          wanted ? 1 : 6,
        );
        if (!candidates.length) {
          throw new hg.PluginError('INVALID_ARGUMENT', `看剧AI 没有这条线路：${wanted}`);
        }

        let lastError = '';
        let needAuth = false;
        let fallback = null;
        for (const line of candidates) {
          let result;
          try {
            result = await postJSON('/v1/playback/resolve-line', { view: 'compact' }, { ticket: ticketOf(line) }, ctx);
          } catch (error) {
            if (error && error.code === 'UPSTREAM_ERROR') throw error;
            lastError = (error && error.message) || '播放线路请求失败';
            continue;
          }
          const body = result.data || {};
          const code = norm(body.code);
          const target = body.line;
          if (result.status >= 500) {
            throw new hg.PluginError('UPSTREAM_ERROR', `看剧AI 播放接口返回 ${result.status}`);
          }
          if (result.status === 401 || code === 'playback_user_session_required') {
            needAuth = true;
          }
          if (code === 'invalid_public_playback_id') {
            // 这类线路需要站点自己的网页会话，插件客户端永远拿不到，记住别再试
            unusableProviders.add(lineId(line));
          }
          if (!target || !norm(target.url) || ticketOf(target)) {
            lastError = norm(body.message) || code || `线路 ${lineLabel(line)} 不可用`;
            continue;
          }

          // 字节系 CDN 把 mp4 挂在 .jpg 形式的地址上、content-type 也报 image/jpeg，
          // 内容本身是 ftypisom 的 mp4。先记下来，继续找一条地址干净的线路。
          if (looksLikeImage(target.url)) {
            if (!fallback) fallback = target;
            continue;
          }
          return playbackInfoOf(target, line, lines);
        }

        if (fallback) return playbackInfoOf(fallback, null, lines);
        if (needAuth) {
          throw new hg.PluginError('AUTH_REQUIRED', '这一集需要登录观看，请在插件页登录看剧AI 后重试');
        }
        throw new hg.PluginError('CONTENT_LOCKED', `看剧AI 的所有线路都不可用${lastError ? `（${lastError}）` : ''}`);
      },

      async matchUrl(params) {
        const raw = norm(params.url);
        const hit = raw.match(/^https?:\/\/(?:www\.)?kanju(?:58\.com|\.ai)\/(?:player|catalog|detail)\/([A-Za-z0-9_-]+)/i);
        if (!hit) return null;
        return { mediaId: hit[1] };
      },
    },
  };
};
