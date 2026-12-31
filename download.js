function localEpisode(account, id, data) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('hg-local-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('episodes');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('episodes', data ? 'readwrite' : 'readonly');
      const store = tx.objectStore('episodes');
      const op = data ? store.put(data, [account, id]) : store.get([account, id]);
      tx.oncomplete = () => resolve(op.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}


let folder;
let folderOwner;
let refreshMarks = () => {};
let localUrls = [];
const directoryKey = 'download-folder';
const episodeKey = (video, ep) => JSON.stringify([video, String(ep)]);

async function directory(account) {
  if (!account) return null;
  const handle = folderOwner === account ? folder : await localEpisode(account, directoryKey);
  if (!handle || await handle.queryPermission() !== 'granted') return null;
  folder = handle;
  folderOwner = account;
  return handle;
}

async function findFile(id) {
  const account = HGStore.account;
  const dir = await directory(account);
  if (!dir) return null;
  const info = await localEpisode(account, id);
  if (!info) return null;
  for (const ext of ['mp4','ts']) {
    const filename = info.filename + '.' + ext;
    const file = await dir.getFileHandle(filename).then(handle => handle.getFile()).catch(() => null);
    if (!file || !file.size) continue;
    if (info.pending) {
      const response = await fetch('/api/download/' + info.pending + '/status', { cache:'no-store' });
      if (!response.ok) continue;
      const result = await response.json();
      if (result.state !== 'done' || result.format !== ext || result.bytes !== file.size) continue;
      info.bytes = result.bytes;
      info.segments = result.segments;
      delete info.pending;
      await localEpisode(account, id, info);
    }
    if (HGStore.account === account && file.size === info.bytes) return { file, ...info };
  }
  return null;
}

function watchLocalEpisodes(videoId) {
  let generation = 0;
  refreshMarks = async () => {
    const version = ++generation;
    for (const button of document.querySelectorAll('#episodes [data-ep]')) {
      const saved = await findFile(episodeKey(videoId, button.dataset.ep)).catch(() => null);
      if (version !== generation) return;
      button.classList.toggle('offline-ready', !!saved);
      if (saved) button.setAttribute('aria-label', '第' + button.dataset.ep + '集，已下载');
      else button.removeAttribute('aria-label');
    }
  };
  new MutationObserver(refreshMarks).observe(document.querySelector('#episodes'), {childList:true});
  window.addEventListener('focus', refreshMarks);
  const poll = setInterval(() => {
    if (!document.hidden && folder) refreshMarks();
  }, 8000);
  window.addEventListener('pagehide', () => clearInterval(poll), {once:true});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMarks(); });
  refreshMarks();
}

function setupDownload(button, status) {
  let current;
  const jobs = new Map();
  const authorize = document.createElement('button');
  authorize.textContent = '关联视频文件夹';
  authorize.type = 'button';
  authorize.hidden = !window.showDirectoryPicker;
  button.after(authorize);
  authorize.onclick = async () => {
    try {
      const account = HGStore.account;
      const selected = await window.showDirectoryPicker({mode:'read'});
      if (!account || account !== HGStore.account) return;
      await localEpisode(account, directoryKey, selected);
      folderOwner = account;
      folder = selected;
      refreshMarks();
      status.hidden = false;
      status.textContent = '已关联，请将本站下载的视频保存到该文件夹';
    } catch (err) {
      if (err.name !== 'AbortError') {
        status.hidden = false;
        status.textContent = '请选择单独的视频子文件夹';
      }
    }
  };

  function show(message) {
    status.hidden = false;
    status.textContent = message;
  }

  async function monitor(source, job) {
    let last = performance.now();
    let bytes = 0;
    try {
      while (true) {
        await new Promise(resolve => setTimeout(resolve, 1200));
        const response = await fetch('/api/download/' + job.key + '/status', {cache:'no-store'});
        if (!response.ok) throw Error('任务已结束，请查看浏览器下载记录');
        const state = await response.json();
        if (state.state === 'failed') throw Error('下载中断，请重试');
        if (state.state === 'done') {
          const filename = job.filename;
          await localEpisode(source.account, source.id, {filename, bytes:state.bytes, segments:state.segments});
          refreshMarks();
          show(source.name + ' · 已发送完成，请查看浏览器下载记录');
          return;
        }
        const now = performance.now();
        const speed = (state.bytes - bytes) * 1000 / (now - last);
        bytes = state.bytes;
        last = now;
        const rate = speed >= 1048576 ? (speed / 1048576).toFixed(2) + ' MB/s' : (speed / 1024).toFixed(1) + ' KB/s';
        const progress = state.percent == null ? '' : state.percent + '% · ';
        job.text = state.state === 'running' ? progress + rate + ' · ' + (bytes / 1048576).toFixed(1) + ' MB' : '排队中';
        show(Array.from(jobs.values(), j => j.title + ' · ' + j.text).join('\\n'));
      }
    } catch (err) {
      show(source.name + ' · ' + err.message);
    } finally {
      jobs.delete(source.id);
    }
  }

  button.onclick = async () => {
    if (!current) return;
    const source = { ...current(), account: HGStore.account };
    if (jobs.has(source.id)) return show('本集已在下载中');
    const job = { title:source.name, text:'准备中' };
    jobs.set(source.id, job);
    try {
      const response = await fetch('/api/download', {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(source)
      });
      if (!response.ok) throw Error('当前线路无法下载，请刷新后重试');
      Object.assign(job, await response.json());
      if (source.account) {
        await localEpisode(source.account, source.id, {filename:job.filename, pending:job.key}).catch(() => {});
      }
      const link = document.createElement('a');
      link.href = '/api/download/' + job.key;
      link.download = job.filename;
      document.body.append(link);
      link.click();
      link.remove();
      show('已提交浏览器下载');
      monitor(source, job);
    } catch (error) {
      jobs.delete(source.id);
      show(error.message);
    }
  };
  return {
    reset() { current = null; button.disabled = true; },
    ready(getSource) { current = getSource; button.disabled = false; }
  };
}

async function playLocal(videoId, ep, valid, retry) {
  const saved = await findFile(episodeKey(videoId, ep)).catch(() => null);
  if (!saved || !valid()) return false;
  const video = document.querySelector('#video');
  const ts = saved.file.name.endsWith('.ts');
  if (ts) {
    await loadHlsLib();
    if (!window.Hls?.isSupported() || !saved.segments.length) return false;
  }
  if (!valid()) return false;
  destroyPlayer();
  localUrls.forEach(url => URL.revokeObjectURL(url));
  localUrls = [];
  function objectUrl(blob) {
    const url = URL.createObjectURL(blob);
    localUrls.push(url);
    return url;
  }
  const pos = HGStore.getProgress(videoId, ep)?.time || 0;
  function resume() {
    if (!valid()) return;
    if (pos > 3 && pos < video.duration - 8) video.currentTime = pos;
    video.play().catch(() => {});
  }
  function fallback() {
    if (valid()) retry();
  }
  document.querySelector('#player-loading').style.display = 'none';
  if (ts) {
    const max = Math.ceil(Math.max(...saved.segments.map(x => x[1])));
    const lines = ['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:' + max];
    let offset = 0;
    for (const [size, seconds] of saved.segments) {
      lines.push('#EXTINF:' + seconds + ',', objectUrl(saved.file.slice(offset,offset+size,'video/mp2t')));
      offset += size;
    }
    lines.push('#EXT-X-ENDLIST');
    hlsPlayer = new Hls();
    hlsPlayer.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fallback(); });
    hlsPlayer.on(Hls.Events.MANIFEST_PARSED, resume);
    hlsPlayer.loadSource(objectUrl(new Blob([lines.join('\n')], {type:'application/vnd.apple.mpegurl'})));
    hlsPlayer.attachMedia(video);
  } else {
    video.onerror = fallback;
    video.addEventListener('loadedmetadata', resume, {once:true});
    video.src = objectUrl(saved.file);
  }
  return true;
}
