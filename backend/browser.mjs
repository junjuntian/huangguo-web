import { pathToFileURL } from 'node:url';
// Run from repository root with playwright-core installed under backend/target/browser.
import { chromium } from './target/browser/node_modules/playwright-core/index.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
await readFile('backend/target/demo4.mp4');
const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--disable-background-networking'],
});
console.log(browser.version());
const dir = await mkdtemp(resolve('backend/target/browser-'));
const exe = execFileSync(
  'cargo',
  ['test', '--locked', '--no-run', '--bin', 'web', '--message-format=json'],
  { cwd: 'backend', encoding: 'utf8', maxBuffer: 8 << 20 },
)
  .trim()
  .split(/\r?\n/)
  .map((s) => JSON.parse(s))
  .find((a) => a.executable && a.profile.test).executable;
const stub = join(dir, 'upstream.mjs');
await writeFile(
  stub,
  `import {readFileSync} from 'node:fs';

globalThis.fetch=async url=>{
 const target=new URL(url.url||url);
 if(target.hostname!=='mock.invalid')throw Error('Offline fixture only');
 if(target.pathname.endsWith('.mp4'))return new Response(readFileSync('backend/target/demo4.mp4'),{headers:{'content-type':'video/mp4'}});
 const item=target.pathname==='/api/topics'?{title:'Test',slug:'outside',video_count:2}:{id:2,video_id:2,title:'Demo Sky',rank:1};
 return Response.json({data:{items:[item],pagination:{pages:1,page:1,total:1,size:12}}});
};`,
);
const config = join(dir, 'channels.json');
const site = 'http://mock.invalid';
const channels = ['demo', 'extra'].map((id, i) => ({
  id,
  name: 'Sample ' + i,
  adapter: 'static-json',
  site,
  mediaBase: site,
  allowedMediaHosts: ['mock.invalid'],
  inlineItems: [['1', '示例 Demo Film', '作者', ['电影'], 4, 'Test']],
  playTemplate: site + '/{id}/clip.mp4',
}));
await writeFile(config, JSON.stringify(channels));
async function check(engine) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const password = randomUUID();
  const storage=await mkdtemp(join(dir,engine+'-'));
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    HOST: '127.0.0.1',
    PORT: String(port),
    SITE_URL: site,
    CUSTOM_CHANNELS_FILE: config,
    AUTH_USER: 'Example',
    AUTH_PASS: password,
    AUTH_USERS_FILE: join(storage, engine + '-users.json'),
    AUTH_TRAFFIC_FILE: join(storage, engine + '-traffic.json'),
    HG_QUALITY_CACHE: join(storage,'quality.json'),
    HG_CURATED_FILE: join(storage, engine + '-pool.json'),
  };
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(
    engine === 'js' ? process.execPath : exe,
    engine === 'js'
      ? ['--import', pathToFileURL(stub).href, 'server/index.mjs']
      : ['--ignored', '--exact', 'browser_server'],
    { env, stdio: 'ignore' },
  );
  const page = await browser.newPage({ acceptDownloads: true });
  const quiet = [];
  page.on('requestfailed', (r) =>
    quiet.push(r.failure()?.errorText?.match(/ERR_[A-Z_]+/)?.[0] || 'cancelled'),
  );

  const trace = [],
    errors = [];
  let demoEpisode = false;
  await page.addInitScript(() => {
    window.showDirectoryPicker = () => navigator.storage.getDirectory();
  });
  page.on('pageerror', (e) =>
    errors.push(
      e.stack
        .split('\n')
        .slice(0, 2)
        .map((x) => x.split('/').at(-1)),
    ),
  );
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().match(/\b[45]\d\d\b|ERR_[A-Z_]+/)?.[0] || 'console');
  });
  page.on('response', (r) => {
    let p = new URL(r.url()).pathname;
    if (p.startsWith('/api/')) trace.push(p + ' ' + r.status());
  });
  try {
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw Error(engine + ' startup');
      try {
        await fetch(base + '/auth/status');
        break;
      } catch {
        await wait(50);
      }
    }
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url());
      if (u.origin === base && u.pathname === '/config.js') {
        const config = await route.fetch();
        return route.fulfill({
          response: config,
          body: (await config.text()) + '\nwindow.HG_CONFIG.worker=location.origin;',
        });
      }

      if (demoEpisode && u.pathname.endsWith('/demo/detail/1')) {
        const r = await route.fetch();
        const value = await r.json();
        value.data.episodes.push({ ep: '2', title: 'Test 2' });
        return route.fulfill({ response: r, json: value });
      }
      if (demoEpisode && u.pathname.endsWith('/demo/play') && u.searchParams.get('ep') === '2') {
        const r = await route.fetch({ url: base + u.pathname + '?id=1&ep=1' });
        const value = await r.json();
        value.url = site + '/2/clip.mp4';
        return route.fulfill({ response: r, json: value });
      }
      if (u.origin === base) return route.continue();
      if (u.hostname === 'mock.invalid' && u.pathname.endsWith('.jpg'))
        return route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="red"/></svg>',
        });
      if (u.hostname === 'mock.invalid' && u.pathname.endsWith('.mp4'))
        return route.fulfill({
          contentType: 'video/mp4',
          body: await readFile('backend/target/demo4.mp4'),
        });
      return route.fulfill({ status: 204 });
    });
    await page.goto(base + '/');
    await page.locator('input').first().fill('Example');
    await page.locator('input[type=password]').fill(password);
    await page.locator('button').first().click();
    await page.locator('.nav-custom-ch').first().waitFor();
    const nav = await page.locator('.nav-custom-ch').allTextContents();
    console.log(engine, nav.length, trace.slice(0, 8));
    assert.ok((await page.locator('.nav-custom-ch').count()) === 2);
    const user = { username: 'Other', password: randomUUID() };
    // Preserve the old timing as a diagnostic, never as a readiness signal.
    await page.waitForTimeout(900);
    const earlyCount=await page.locator('.card').count();
    await page.waitForLoadState('networkidle');
    await page.waitForFunction(()=>document.readyState==='complete' &&
      [...document.querySelectorAll('.card')].filter(e=>e.textContent.includes('Demo')).length>=2);
    const sample=()=>page.locator('.card').evaluateAll(nodes=>nodes.map(e=>[
    e.dataset.id||'',e.parentElement.id,e.classList.contains('skeleton'),e.textContent.includes('Demo')]));
    let current=await sample();
    const deadline=Date.now()+5000;
for(let k=0;k<3;k++){
 if(Date.now()>deadline)throw Error("home never settled");
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      const next=await sample();
      if(JSON.stringify(current)!==JSON.stringify(next)){k=-1;current=next;}
      if(current.length>16)throw Error('unexpected home duplication');
    }
    console.log(engine,'early, settled and sample rows',earlyCount,current.length,current.filter(v=>v[3]).length);
    console.log(engine,'diagnostic sections',current.map(([id,section,loading,sample])=>[id==="2"?"fixture":id?"other":"empty",section,loading,sample]));
assert.equal(current.filter(v=>v[3]).length,2);
 assert.equal(current.filter(v=>v[1]==='continue-row').length,0);
 assert.equal(new Set(current.map(r=>r[0]+'|'+r[1])).size,current.length);
    console.log(
      engine,
      'home API',
      trace.filter((x) => !x.includes('/custom/')).slice(0, 10),
      'cards',
      await page.locator('.card').count(),
      'errors',
      errors,
    );
    const made = await page.request.post(base + '/api/admin/users', { data: user });
    assert.equal(made.status(), 201);
    const health = await page.request.get(base + '/api/custom/health');
    const report = await health.json();
    assert.equal(health.status(),200);
    assert.ok(report.channels.every(x=>x.ok&&x.count===1));
    console.log(
      engine,
      'health error shape',
      report.channels?.map((c) =>
        /undefined|not a function/.test(c.detail)
          ? 'adapter exception'
          : /timeout/.test(c.detail)
            ? 'timeout'
            : c.ok
              ? 'ok'
              : 'other',
      ),
    );
    const summaries = await page.evaluate(
      async (endpoints) =>
        Promise.all(
          endpoints
            .filter((v, i, a) => a.indexOf(v) === i)
            .map(async (p) => {
              const r = await fetch(p);
              const data = await r.json().catch(() => ({}));
              return [
                p,
                r.status,
                Object.keys(data).filter((k) =>
                  ['list', 'items', 'page', 'total', 'categories'].includes(k),
                ),
                data.list?.length,
              ];
            }),
        ),
      trace
        .filter((s) => s.endsWith(' 200') && /^\/api\/(ranks|category)/.test(s))
        .map((s) => s.split(' ')[0]),
    );
    console.log(engine, 'home shapes', JSON.stringify(summaries));
    assert.ok(summaries.every(([, status, , n]) => status === 200 && n === 1));
    console.log(
      engine,
      'home sections',
      await page.locator('.card').evaluateAll((a) => a.map((c) => c.textContent.includes('Demo Sky'))),
    );
    console.log(
      engine,
      'health',
      health.status(),
      report.channels?.map((c) => [c.adapter, c.ok, c.count]),
    );
    await page.goto(base + '/channels.html?ch=demo');
    await page.waitForTimeout(800);
    console.log(trace.slice(-6), errors);
    assert.ok(await page.locator('#grid .card').count());
    const refreshed = await page.request.get(base + '/api/custom/health');
    assert.equal(refreshed.status(),200);
    console.log(engine, 'warm health', refreshed.status());
    await page.locator('#search input').first().fill('Demo');
    await page.locator('#search input').first().press('Enter');
    await page.waitForTimeout(500);
    assert.ok(
      await page
        .locator('#grid .card img')
        .first()
        .evaluate((img) => img.naturalWidth > 0),
    );
    assert.deepEqual(
      await page
        .locator('.nav-custom-ch')
        .evaluateAll((rows) => rows.map((a) => new URL(a.href).searchParams.get('ch'))),
      ['demo', 'extra'],
    );
    const key = await page.locator('#grid .card').first().getAttribute('data-id');
    assert.equal(key, 'custom:demo:1');
    assert.ok(trace.some((s) => s.includes('/demo/list 200')));
    assert.ok(
      await page
        .locator('#grid .card')
        .first()
        .innerText()
        .then((s) => s.includes('Demo')),
    );
    await page.locator('.nav-custom-ch').nth(1).click();
    await page.locator('#grid .card[data-id="custom:extra:1"]').first().waitFor();
    await page.locator('.nav-custom-ch').first().click();
    await page.locator('#grid .card[data-id="custom:demo:1"]').first().waitFor();
    await page.goto(base + '/channel-play.html?ch=demo&id=1&ep=1');
    await page
      .locator('video')
      .first()
      .evaluate((v) => (v.muted = true));
    await page.waitForFunction(
      () =>
        document.querySelector('video')?.readyState >= 2 &&
        document.querySelector('video').currentTime > 0,
    );
    console.log(
      engine,
      new URL(page.url()).pathname,
      trace.slice(-9),
      errors.length,
      await page.locator('video').evaluateAll((v) => v.map((x) => [x.readyState, x.currentTime > 0])),
    );
    assert.ok(await page.locator('video').evaluate((v) => v.readyState >= 2));
    const download = page.waitForEvent('download', { timeout: 7000 });
    await page.locator('#download-episode').click();
    const file = await download;
    const media = await readFile(await file.path());
    assert.deepEqual(media, await readFile('backend/target/demo4.mp4'));
    console.log(engine, 'download bytes', media.length);
    const filename = file.suggestedFilename();
    await page.evaluate(
      async ({ filename, bytes }) => {
        const folder = await navigator.storage.getDirectory();
        const f = await folder.getFileHandle(filename, { create: true });
        const w = await f.createWritable();
        await w.write(Uint8Array.from(bytes));
        await w.close();
      },
      { filename, bytes: Array.from(media) },
    );
    await page.locator('#download-episode + button').click();
    await page.waitForTimeout(2100);
    await page.reload();
    await page.waitForTimeout(1000);
    assert.ok(
      await page.locator('video').evaluate((v) => v.currentSrc.startsWith('blob:') && v.readyState >= 2),
    );
    assert.equal(await page.locator('#episodes [data-ep="1"].offline-ready').count(), 1);
    console.log(engine, 'local and badge OK');
    await page.evaluate(async (filename) => {
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle(filename);
      const writer = await file.createWritable({ keepExistingData: true });
      await writer.truncate(32);
      await writer.close();
    }, filename);
    await page.reload();
    await page.waitForTimeout(1000);
    assert.equal(await page.locator('#episodes .offline-ready').count(), 0);
    assert.ok(
      await page
        .locator('video')
        .evaluate((v) => v.readyState >= 2 && !v.currentSrc.startsWith('blob:')),
    );
    await page.evaluate(
      async ({ filename, media }) => {
        const root = await navigator.storage.getDirectory();
        const file = await root.getFileHandle(filename);
        const writer = await file.createWritable();
        await writer.write(Uint8Array.from(media));
        await writer.close();
      },
      { filename, media: Array.from(media) },
    );
    console.log(engine, 'truncation recovery OK');
    const adminCookies = await page.context().cookies();
    const switchResult = await page.request.post(base + '/auth/login', { data: user });
    assert.equal(switchResult.status(), 200);
    const statusURL = file.url() + '/status';
    assert.equal((await page.request.get(statusURL)).status(), 404);
    await page.reload();
    await page.waitForTimeout(1200);
    assert.equal(await page.locator('#episodes .offline-ready').count(), 0);
    assert.ok(
      await page
        .locator('video')
        .evaluate((v) => v.readyState >= 2 && !v.currentSrc.startsWith('blob:')),
    );
      // Regular users must not access scan control or preview frames.
      assert.equal((await page.request.get(base + '/api/admin/curated/scan/status')).status(), 403);
      assert.equal((await page.request.post(base + '/api/admin/curated/scan/start', { data: {} })).status(), 403);
      assert.equal((await page.request.get(base + '/api/admin/curated/frame/missing.jpg')).status(), 403);
      assert.equal((await page.request.post(base + '/api/admin/curated/scan/stop')).status(), 403);
    await page.context().clearCookies();
    await page.context().addCookies(adminCookies);
    console.log(engine, 'account isolation OK');
    await page.evaluate(async (file) => {
      await (await navigator.storage.getDirectory()).removeEntry(file);
    }, filename);
    await page.reload();
    await page.waitForTimeout(1000);
    assert.ok(
      await page
        .locator('video')
        .evaluate((v) => v.readyState >= 2 && !v.currentSrc.startsWith('blob:')),
    );
    assert.equal(await page.locator('#episodes .offline-ready').count(), 0);
    console.log(engine, 'fallback and removal OK', errors);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });
    });
    await page.reload();
    await page.waitForTimeout(900);
    assert.equal(await page.locator('#download-episode + button').isVisible(), false);
    assert.ok(await page.locator('#download-episode').isEnabled());
    console.log(engine, 'picker absent: local UI hidden, download still available');
    await page.route('**/1/clip.mp4', (r) => r.abort());
    await page.reload();
    await page.waitForTimeout(1900);
    console.log(
      engine,
      'proxy status and readiness',
      trace.filter((x) => x.includes('/proxy ')),
      await page.locator('video').evaluate((v) => v.readyState),
    );
    assert.ok(trace.some((x) => x.includes('/proxy 200')));
    assert.ok(await page.locator('video').evaluate((v) => v.readyState >= 2));
    demoEpisode = true;
    await page.reload();
    await page.locator('#episodes [data-ep="2"]').click();
    await page.waitForFunction(
      () =>
        document.querySelector('video')?.currentSrc.includes('/2/clip.mp4') &&
        document.querySelector('video').readyState >= 2,
    );
    assert.equal(await page.locator('#episodes [data-ep="2"].offline-ready').count(), 0);
    console.log(engine, 'simulated second episode decode OK', quiet);
    console.log(engine, 'final console errors', errors);
    if(engine==='rust'&&process.argv.includes('--phase5')){
      // The test server pins .invalid to a synthetic listener. Never runs
      // against arbitrary production data or channels.
      const mediaCfg=['probeA','probeB'].map((id,index)=>({
        ...channels[index],id,name:'Sample '+id,playTemplate:site+'/grade5.m3u8',
        inlineItems:[['seed','Offline scene A'],['next','Offline scene B']]
      }));
      await writeFile(config,JSON.stringify(mediaCfg));
      const request=async(path,method='GET',data)=>{
        const r=await page.request.fetch(base+path,{method,data});
        assert.equal(r.status(),200,path+' '+r.status());
        return r.json();
      };
      const rest='/api/admin/curated/scan/';
      const play='/api/custom/probeA/play?id=seed&ep=1';
      const list='/api/custom/probeA/list';
      const began=performance.now();
      const results=await Promise.all([request(play),request(play),request('/api/custom/probeB/play?id=seed&ep=1')]);
      const first=await request(list);
      assert.equal(results[0].quality,undefined);
      assert.equal(first.items[0].quality,undefined);
      console.log('before probe: three plays and list',Math.round(performance.now()-began),'ms');
      const start=await request(rest+'start','POST',{sources:['probeA','probeB'],targetCount:10});
      assert.ok(start.started);
      assert.equal((await request(rest+'start','POST',{})).started,false);
      const until=async(f,limit=85000)=>{
        const deadline=Date.now()+limit;
        while(Date.now()<deadline){const r=await f();if(r)return r;await wait(60)}
        throw new Error('phase 5 timed out');
      };
      await until(async()=> (await request(rest+'status')).phase==='probing');
      await request(rest+'stop','POST',{});
      const paused=await until(async()=>{const s=await request(rest+'status');return !s.running&&s});
      assert.equal(paused.phase,'stopped');
      const row=await until(async()=> (await request(list)).items[0]?.quality);
      assert.equal(row.pixels,720);
      await until(async()=>{const a=await request(play);return a.lines?.length===2});
      const pinned=await request(play+'&source=probeB');assert.equal(pinned.activeSource,'probeB');
      const restart=await request(rest+'start','POST',{resume:true});
      assert.equal(restart.status.processed,paused.processed);
      const end=await until(async()=>{const s=await request(rest+'status');return !s.running&&s});
      console.log('scan checkpoint',paused.processed,'of',end.collected,'done',end.processed,end.kept,end.mergedDup,end.droppedDead,end.droppedLowRes);
      assert.equal(end.phase,'finished');assert.equal(end.processed,4);assert.equal(end.kept,1);assert.equal(end.mergedDup,3);
      const doc=JSON.parse(await readFile(env.HG_CURATED_FILE,'utf8'));
      assert.equal(doc.items[0].lines.length,4);
      for(const frame of doc.items[0].frames){
       const jpeg=await page.request.get(base+'/api/admin/curated/frame/'+frame);
       assert.equal(jpeg.status(),200);
       const stream=await jpeg.body();
assert.equal(jpeg.headers()['content-type'],'image/jpeg');
assert.equal(stream.subarray(0,3).toString('hex'),'ffd8ff');
const dims=await page.evaluate(async bytes=>{const photo=new Image();photo.src='data:image/jpeg;base64,'+bytes;await photo.decode();return [photo.naturalWidth,photo.naturalHeight]},stream.toString('base64'));
       assert.equal(dims[0],480);
      }
      const cache=await until(async()=>{try{const rows=JSON.parse(await readFile(env.HG_QUALITY_CACHE,'utf8'));return rows.filter(r=>r.pixels>0).length>=2&&rows}catch{return null}});
      assert.equal(cache.filter(r=>r.pixels>0).length,2);
      const onDisk=JSON.stringify(cache);
      assert.ok(!onDisk.includes(site)&&!onDisk.includes('m3u8'));
      assert.ok(cache.filter(r=>r.pixels>0).every(r=>r.hashes.length===2&&r.until>Date.now()));
      console.log('quality, two previews, source preference, resumed scan OK');
    }
    return nav;
  } finally {
    await page.close();
    if (child.exitCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  }
}
try {
  const a = await check('js');
  const b = await check('rust');
  assert.deepEqual(a, b);
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
