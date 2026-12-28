// 真人精选频道适配器（adapter: "curated"）
// 仅从 curatedStore 读取已完成去重、测活、≥720P 校验及人工/模型打分的精品条目。
// 零实时爬站、零算力占用；点播自动优选最高分辨率与最快存活线路，失败自动回退下一条。

export function createCuratedAdapter(cfg, resolveChannels, curatedStore) {
  function requireStore() {
    if (!curatedStore) throw new Error('curatedStore 未初始化');
    return curatedStore;
  }

  function sortedLines(item) {
    const alive = (item?.lines || []).filter((l) => l.alive !== false);
    return alive.slice().sort((a, b) => (b.pixels || 0) - (a.pixels || 0) || (b.speed || 0) - (a.speed || 0));
  }

  return {
    type: 'curated',
    candidates(id) {
      const store = requireStore();
      const item = store.findById(id);
      if (!item) return [];
      return sortedLines(item).map((l) => ({ channelId: l.channelId, itemId: String(l.itemId) }));
    },
    async getCategories() {
      return requireStore().getPublicCategories();
    },
    async list({ category = 'all', q = '', page = 1, size = 36 } = {}) {
      return requireStore().listPublic({ category, q, page, size });
    },
    async detail(id) {
      const store = requireStore();
      const item = store.findById(id);
      if (!item || item.tier === 'rejected') return null;
      const lines = sortedLines(item);
      const related = store.listPublic({ category: 'all', page: 1, size: 13 })
        .items.filter((x) => x.id !== item.id).slice(0, 12);
      return {
        id: item.id,
        title: item.title,
        author: item.actor || item.studio || '',
        studio: item.studio || '',
        tags: item.tags || [],
        duration: item.duration || '',
        durationSec: item.durationSec || 0,
        cover: item.cover || '',
        coverChannelId: item.coverChannelId || (lines[0]?.channelId || ''),
        tier: item.tier || 'pending',
        pinned: !!item.pinned,
        pixels: item.pixels || 0,
        episodes: [{ ep: '1', title: '正片' }],
        lines: lines.map((l) => ({
          channelId: l.channelId,
          channelName: l.channelName || l.channelId,
          label: `${l.channelName || l.channelId}${l.pixels ? ` · ${l.pixels}P` : ''}`
        })),
        related
      };
    },
    async play(id, ep = '1', preferredSource = '') {
      const store = requireStore();
      const item = store.findById(id);
      if (!item) throw new Error('精选条目不存在');
      const all = resolveChannels();
      const lines = sortedLines(item);
      if (preferredSource) {
        lines.sort((a, b) => Number(b.channelId === preferredSource) - Number(a.channelId === preferredSource));
      }
      let lastErr = null;
      for (const line of lines) {
        const ch = all.get(line.channelId);
        if (!ch || !ch.adapter?.play) continue;
        try {
          const p = await ch.adapter.play(line.itemId, ep);
          if (!p?.url) continue;
          return {
            ...p,
            proxyChannelId: ch.id,
            activeSource: ch.id,
            activeSourceName: ch.name,
            lines: lines.map((l) => ({
              channelId: l.channelId,
              channelName: l.channelName || l.channelId,
              label: `${l.channelName || l.channelId}${l.pixels ? ` · ${l.pixels}P` : ''}`
            }))
          };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('暂无可用播放线路');
    },
    async health() {
      const stats = requireStore().getStats();
      const active = stats.total - stats.rejected;
      return {
        ok: true,
        latencyMs: 1,
        count: active,
        detail: `已收录 ${active} 部（S级 ${stats.S} / A级 ${stats.A} / 待审 ${stats.pending}）`
      };
    }
  };
}
