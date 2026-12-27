// Public catalogue and the site's anonymous playback session. Cookies stay server-side.
export function createYouziAdapter(cfg) {
  const base = new URL(cfg.site).origin;
  const sessions = new Map();
  let account = '';
  let pendingAccount;
  const pairs = r => (r.headers.getSetCookie?.() || [r.headers.get('set-cookie') || ''])
    .map(s => s.split(';')[0]).filter(Boolean).join('; ');
  async function request(path, headers = {}, post = false) {
    const url = new URL(path, base);
    if (url.origin !== base) throw Error('跨站请求');
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: base + '/', ...headers },
      ...(post ? { method: 'POST', body: '{}' } : {}) });
    if (!res.ok) throw Error('柚子 HTTP ' + res.status);
    return res;
  }
  function pathFor(id) {
    if (!/^[a-z0-9_-]+$/i.test(id)) throw Error('剧集编号无效');
    return '/dramas/' + id + '/';
  }
  async function detail(id) {
    const html = await (await request(pathFor(id))).text();
    const paths = [...new Set(Array.from(html.matchAll(/href="([^"]+\/episode-\d+\/)"/g),
      m => new URL(m[1], base).pathname).filter(p => p.startsWith(pathFor(id))))];
    return { id, title: html.match(/<title>([^<]+)/)?.[1].split('｜')[0] || id,
      episodes: paths.map((p,i) => ({ ep: String(i+1), title: p.match(/season-(\d+)/)?.[1] + '季 · 第' + p.match(/episode-(\d+)/)[1] + '集', path:p })),
      related: [] };
  }
  async function list({ page = 1, q = '' } = {}) {
    const path = q ? '/search/?q=' + encodeURIComponent(q) + (page>1 ? '&page=' + page : '') :
      '/dramas/' + (page > 1 ? 'page/' + page + '/' : '');
    const html = await (await request(path)).text();
    const rows = new Map();
    for (const [a] of html.matchAll(/<a\s[^>]*>[\s\S]*?<\/a>/gi)) {
      const id = a.match(/href="[^"]*\/dramas\/([a-z0-9_-]+)\/"/i)?.[1];
      const title = a.match(/class="drama-card-title"[^>]*title="([^"]+)"/)?.[1];
      const src = a.match(/<img [^>]*src="([^"]+)"/)?.[1];
      if (id && title) rows.set(id,{ id, title, cover: src ? new URL(src, base).href : '' });
    }
    const pagecount = Math.max(page,...Array.from(html.matchAll(/href="[^"]*(?:\/page\/|(?:[?&]|&amp;)page=)(\d+)/g),m=>Number(m[1])));
    return { items:[...rows.values()], page, pagecount, size:rows.size, total:rows.size };
  }
  return { list, detail, async getCategories(){return [{id:'all',name:'短剧'}];},
    async health(){const l=await list();return {ok:!!l.total,count:l.total,detail:'短剧列表'};},
    mediaHeaders(url) {
      const u = new URL(url);
      if (u.origin !== base || !u.pathname.startsWith('/media/')) return {};
      const session = sessions.get(u.pathname.split('/')[2]);
      return session?.until > Date.now() ? {Cookie:session.cookie} : {};
    },
    async play(id, ep='1') {
      const entry = (await detail(id)).episodes.find(e => e.ep === String(ep));
      if (!entry) throw Error('未找到该集');
      const html = await (await request(entry.path)).text();
      const video = html.match(/data-video="([a-z0-9-]{8,})"/i)?.[1];
      if (!video) throw Error('未公开播放编号');
      const headers = { Origin:base, Referer:base+entry.path, 'Content-Type':'application/json' };
      if (!account) {
        pendingAccount ||= request('/api/account/bootstrap',headers,true).then(pairs)
          .finally(()=>{pendingAccount=undefined;});
        account=await pendingAccount;
      }
      let r;
      try {
        r = await request('/api/playback/'+video+'?mode=native',{...headers,Cookie:account},true);
      } catch (e) { account='';throw e; }
      const url = new URL((await r.json()).url,base);
      if (url.origin !== base || !url.pathname.startsWith('/media/')) throw Error('媒体来源异常');
      for (const [k,v] of sessions) if (v.until<Date.now()) sessions.delete(k);
      sessions.set(url.pathname.split('/')[2],{cookie:account+'; '+pairs(r),until:Date.now()+890000});
      return {url:url.href,preferProxy:true};
    }
  };
}
