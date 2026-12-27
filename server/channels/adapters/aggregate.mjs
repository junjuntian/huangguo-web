// 通用多源聚合适配器（adapter: "aggregate"）
// 能力：跨源并发搜索/拉取、按源保留候选，交由画面检测去重、同一视频多线路合并、单线路失败自动换源。
// 不硬编码任何具体站点，所有子源均通过配置文件中的 sources 引用已配置的自定义频道。

import crypto from 'node:crypto';

export function normalizeDedupKey(title) {
  let s = String(title || '').normalize('NFKC').toLowerCase().trim();
  // 去掉常见括号包裹的画质/版本标签，例如 [HD] (1080P) 【高清】
  s = s.replace(/[\[\(【（][^\]\)】）]{1,16}[\]\)】）]/g, ' ');
  s = s.replace(/\b(4k|2k|1080p|720p|480p|hd|fhd|uhd|ts|mp4|m3u8|h264|h265|hevc)\b/gi, ' ');
  s = s.replace(/(高清|超清|蓝光|完整版|未删减|中文字幕|中字|国语|原画)/g, ' ');
  s = s.replace(/[^\p{L}\p{N}]+/gu, '');
  return s;
}

function makeAggId(key) {
  return 'agg_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export function createAggregateAdapter(cfg, resolveChannels) {
  const ttlMs = Math.max(15, Number(cfg.cacheTtlSec || 180)) * 1000;
  const sourceIds = Array.isArray(cfg.sources) ? cfg.sources.map((s) => String(s).trim()).filter(Boolean) : [];
  const defaultQuery = String(cfg.defaultQuery || '').trim();
  const categories = Array.isArray(cfg.categories) && cfg.categories.length
    ? cfg.categories.map((c) => ({
      id: String(c.id),
      name: String(c.name || c.id),
      query: c.query !== undefined ? String(c.query) : '',
      category: c.category !== undefined ? String(c.category) : 'all'
    }))
    : [{ id: 'all', name: '全部', query: defaultQuery, category: 'all' }];

  const listCache = new Map();
  const itemMemo = new Map();

  function getActiveSources() {
    const all = resolveChannels();
    if (sourceIds.length) {
      return sourceIds.map((id) => all.get(id)).filter((ch) => ch && ch.adapterType !== 'aggregate' && !ch.adapter.externalUrl);
    }
    return Array.from(all.values()).filter((ch) => ch.adapterType !== 'aggregate' && !ch.adapter.externalUrl);
  }

  function restoredLine(id) {
    if(!cfg.verifyContent || !String(id).startsWith('src_')) return null;
    try {
      const [channelId,itemId]=JSON.parse(Buffer.from(id.slice(4),'base64url').toString());
      const ch=getActiveSources().find(c=>c.id===channelId);
      if(ch && typeof itemId==='string' && /^[a-z0-9_-]+$/i.test(itemId)) {
        return {channelId,itemId,channelName:ch.name,proxyMedia:ch.proxyMedia};
      }
    } catch {}
    return null;
  }

  function mergeItems(entries) {
    const byKey = new Map();
    const ordered = [];

    for (const { ch, item } of entries) {
      if (!item || !item.id || !item.title) continue;
      const key = (!cfg.verifyContent && normalizeDedupKey(item.title)) || `${ch.id}:${item.id}`;
      const line = {
        channelId: ch.id,
        channelName: ch.name,
        itemId: String(item.id),
        proxyMedia: !!ch.proxyMedia
      };

      if (!byKey.has(key)) {
        const aggId = cfg.verifyContent ? 'src_' + Buffer.from(JSON.stringify([ch.id,String(item.id)])).toString('base64url') : makeAggId(key);
        const merged = {
          id: aggId,
          dedupKey: key,
          title: item.title,
          author: item.author || '',
          tags: Array.isArray(item.tags) ? item.tags.slice() : [],
          duration: item.duration || '',
          durationSec: Number(item.durationSec || 0) || 0,
          description: item.description || '',
          cover: item.cover || '',
          coverChannelId: item.cover ? ch.id : '',
          lines: [line]
        };
        byKey.set(key, merged);
        ordered.push(merged);
      } else {
        const existing = byKey.get(key);
        const dup = existing.lines.some((l) => l.channelId === line.channelId && l.itemId === line.itemId);
        if (!dup) existing.lines.push(line);
        if (!existing.cover && item.cover) {
          existing.cover = item.cover;
          existing.coverChannelId = ch.id;
        }
        if (!existing.description && item.description) existing.description = item.description;
        if (!existing.author && item.author) existing.author = item.author;
        if (!existing.duration && item.duration) existing.duration = item.duration;
        if (Array.isArray(item.tags)) {
          for (const t of item.tags) {
            if (t && !existing.tags.includes(t)) existing.tags.push(t);
          }
        }
      }
    }

    // 优先把多线路条目靠前，保持原始相关性顺序
    for (const m of ordered) {
      itemMemo.set(m.id, m);
    }
    if (itemMemo.size > 4000) {
      const drop = itemMemo.size - 3000;
      let i = 0;
      for (const k of itemMemo.keys()) {
        itemMemo.delete(k);
        if (++i >= drop) break;
      }
    }
    return ordered;
  }

  function toPublicItem(m) {
    return {
      id: m.id,
      title: m.title,
      author: m.author,
      tags: m.tags,
      duration: m.duration,
      durationSec: m.durationSec,
      description: m.description,
      cover: m.cover,
      coverChannelId: m.coverChannelId,
      lineCount: m.lines.length,
      sources: m.lines.map((l) => l.channelName)
    };
  }

  return {
    type: 'aggregate',
    candidates(id) { return itemMemo.get(String(id))?.lines || [restoredLine(id)].filter(Boolean); },
    async getCategories() {
      return categories.map((c) => ({ id: c.id, name: c.name }));
    },
    async list({ category = 'all', q = '', page = 1, size = 36 }) {
      const safePage = Math.max(1, Number(page) || 1);
      const safeSize = Math.min(100, Math.max(1, Number(size) || 36));
      const catDef = categories.find((c) => c.id === category) || categories[0];
      const effectiveQ = String(q || '').trim() || (catDef && catDef.query ? catDef.query : defaultQuery);
      const effectiveCat = (catDef && catDef.category) ? catDef.category : 'all';

      const cacheKey = `${category}|${effectiveQ}|${safePage}|${safeSize}`;
      const hit = listCache.get(cacheKey);
      if (hit && (Date.now() - hit.at) < ttlMs) return hit.data;

      const sources = getActiveSources();
      if (!sources.length) {
        return { items: [], total: 0, page: safePage, pagecount: 1, size: safeSize };
      }

      const settled = await Promise.allSettled(
        sources.map((ch) => ch.adapter.list({ category: effectiveCat, q: effectiveQ, page: safePage, size: safeSize }))
      );

      const collected = [];
      let maxPages = 1;
      for (let i = 0; i < settled.length; i++) {
        if (settled[i].status !== 'fulfilled') continue;
        const res = settled[i].value || {};
        if (Number(res.pagecount) > maxPages) maxPages = Number(res.pagecount);
        if (Number(res.page) !== safePage) continue;
        for (const item of (res.items || [])) {
          collected.push({ ch: sources[i], item });
        }
      }

      // Interleave providers so a single feed cannot monopolise the first screen.
      const offsets = new Map();
      for (const e of collected) {
        e.order = offsets.get(e.ch.id) || 0;
        offsets.set(e.ch.id, e.order + 1);
      }
      const merged = mergeItems(collected.sort((a,b)=>a.order-b.order));
      const result = {
        items: merged.map(toPublicItem),
        total: merged.length,
        page: safePage,
        pagecount: Math.max(safePage, maxPages),
        size: safeSize
      };
      listCache.set(cacheKey, { at: Date.now(), data: result });
      if (listCache.size > 100) {
        const firstKey = listCache.keys().next().value;
        listCache.delete(firstKey);
      }
      return result;
    },
    async detail(id) {
      let m = itemMemo.get(String(id));
      if (!m) {
        const restored=restoredLine(id);
        if(!restored) return null;
        const ch=resolveChannels().get(restored.channelId);
        const item=await ch.adapter.detail(restored.itemId);
        if(!item) return null;
        m=mergeItems([{ch,item}])[0];
        if(!m) return null;
      }
      const all = resolveChannels();
      const firstLine = m.lines[0];
      const firstCh = firstLine ? all.get(firstLine.channelId) : null;

      let episodes = [{ ep: '1', title: '正片', duration: m.durationSec }];
      let description = m.description;
      if (firstCh) {
        try {
          const det = await firstCh.adapter.detail(firstLine.itemId);
          if (det) {
            if (Array.isArray(det.episodes) && det.episodes.length) episodes = det.episodes;
            if (!description && det.description) description = det.description;
          }
        } catch {}
      }

      const related = [];
      for (const other of itemMemo.values()) {
        if (other.id === m.id) continue;
        if (other.tags.some((t) => m.tags.includes(t)) || (m.author && other.author === m.author)) {
          related.push(toPublicItem(other));
          if (related.length >= 8) break;
        }
      }

      return {
        ...toPublicItem(m),
        description,
        episodes,
        lines: m.lines.map((l, idx) => ({
          index: idx,
          channelId: l.channelId,
          channelName: l.channelName,
          itemId: l.itemId,
          label: `线路 ${idx + 1} · ${l.channelName}`
        })),
        related
      };
    },
    async play(id, ep = '1', preferredSource = '') {
      const m = itemMemo.get(String(id));
      if (!m || !m.lines.length) throw new Error('聚合条目已过期或不存在，请从列表重新进入');
      const all = resolveChannels();

      // 若指定了 preferredSource（channelId），把它排在最前；其余线路作为自动换源备选
      const ordered = m.lines.slice();
      if (preferredSource) {
        const idx = ordered.findIndex((l) => l.channelId === preferredSource);
        if (idx > 0) {
          const [picked] = ordered.splice(idx, 1);
          ordered.unshift(picked);
        }
      }

      const errors = [];
      for (const line of ordered) {
        const ch = all.get(line.channelId);
        if (!ch) {
          errors.push(`${line.channelName}: 频道不可用`);
          continue;
        }
        try {
          const res = await ch.adapter.play(line.itemId, ep);
          if (res && res.url) {
            return {
              url: res.url,
              preferProxy: !!res.preferProxy,
              referer: res.referer || ch.referer || '',
              duration: res.duration || m.durationSec || 0,
              proxyChannelId: ch.id,
              activeSource: line.channelId,
              activeSourceName: line.channelName,
              lines: m.lines.map((l, i) => ({
                index: i,
                channelId: l.channelId,
                channelName: l.channelName,
                itemId: l.itemId,
                label: `线路 ${i + 1} · ${l.channelName}`
              }))
            };
          }
          errors.push(`${line.channelName}: 未返回播放地址`);
        } catch (err) {
          errors.push(`${line.channelName}: ${err?.message || err}`);
        }
      }
      throw new Error('全部线路均不可用（' + errors.join('；') + '）');
    },
    async health() {
      const t0 = Date.now();
      const sources = getActiveSources();
      if (!sources.length) {
        return { ok: false, latencyMs: 0, count: 0, detail: '未关联任何有效子数据源' };
      }
      const res = await Promise.allSettled(sources.map((ch) => ch.adapter.health()));
      const okCount = res.filter((r) => r.status === 'fulfilled' && r.value && r.value.ok).length;
      return {
        ok: okCount > 0,
        latencyMs: Date.now() - t0,
        count: okCount,
        detail: `${okCount}/${sources.length} 个子源正常`
      };
    }
  };
}
