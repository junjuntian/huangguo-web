// Use only the authenticated playback proxy. Keep media on the device.
async function downloadEpisode(url, signal, progress) {
  const unsupported = '当前线路不支持下载，请尝试其他线路';
  const limit = 512 * 1024 * 1024;
  let total = 0;
  async function read(source) {
    const target = new URL(source, location.href);
    if (target.origin !== location.origin || !/^\/(?:raw|api\/custom\/[\w-]+\/proxy)$/.test(target.pathname) || !target.searchParams.get('url')) {
      throw Error(unsupported);
    }
    const response = await fetch(target, { signal, redirect: 'error' });
    if (response.status === 401) throw Error('登录已过期，请重新登录');
    if (response.status !== 200) throw Error('下载失败，请稍后重试');
    const reader = response.body.getReader();
    const parts = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw Error('本集超过浏览器下载上限 512 MB');
      }
      parts.push(value);
    }
    return new Blob(parts);
  }
  async function kind(blob) {
    const bytes = new Uint8Array(await blob.slice(0, 564).arrayBuffer());
    const tag = new TextDecoder().decode(bytes.slice(4, 8));
    if (tag === 'ftyp') return 'mp4';
    if (['moof', 'styp', 'sidx', 'emsg'].includes(tag)) return 'fragment';
    if (bytes[0] === 71 && bytes[188] === 71 && blob.size % 188 === 0) return 'ts';
    if (new TextDecoder().decode(bytes).startsWith('#EXTM3U')) return 'playlist';
    throw Error('视频格式异常，请更换线路后重试');
  }

  let file = await read(url);
  let format = await kind(file);
  for (let level = 0; format === 'playlist'; level++) {
    if (level > 2 || file.size > 2097152) throw Error(unsupported);
    const lines = (await file.text()).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (lines.some(x => /^#EXT-X-(SESSION-KEY|KEY):/.test(x) && !x.endsWith(':METHOD=NONE'))) {
      throw Error('此视频使用加密分片，无法下载');
    }
    if (lines.some(x => /^#EXT-X-(BYTERANGE|DISCONTINUITY$|GAP|MEDIA:TYPE=AUDIO)/.test(x))) throw Error(unsupported);
    const sources = lines.filter(x => !x.startsWith('#'));
    if (!sources.length) throw Error(unsupported);
    if (lines.some(x => x.startsWith('#EXT-X-STREAM-INF:'))) {
      file = await read(sources[0]);
      format = await kind(file);
      continue;
    }
    if (!lines.includes('#EXT-X-ENDLIST')) throw Error('仅支持已完结的点播流');
    const maps = lines.filter(x => x.startsWith('#EXT-X-MAP:'));
    const parts = [];
    if (maps.length) {
      const init = maps[0].match(/URI="([^"]+)"/);
      if (maps.length !== 1 || !init || maps[0].includes('BYTERANGE')) throw Error(unsupported);
      const header = await read(init[1]);
      if (await kind(header) !== 'mp4') throw Error(unsupported);
      parts.push(header);
    }
    for (const [index, source] of sources.entries()) {
      const part = await read(source);
      if (await kind(part) !== (maps.length ? 'fragment' : 'ts')) throw Error(unsupported);
      parts.push(part);
      progress(Math.floor(100 * (index + 1) / sources.length));
    }
    format = maps.length ? 'mp4' : 'ts';
    file = new Blob(parts);
  }
  if (!['ts', 'mp4'].includes(format)) throw Error(unsupported);
  return { file: file.slice(0, file.size, format === 'ts' ? 'video/mp2t' : 'video/mp4'), format };
}

function setupDownload(button, status) {
  let current;
  let task;
  function reset() {
    task?.abort();
    task = current = null;
    button.disabled = true;
    button.textContent = '↓ 下载本集';
    status.hidden = true;
  }
  button.onclick = async () => {
    if (task) {
      task.abort();
      return;
    }
    const { url, name } = current();
    const controller = new AbortController();
    task = controller;
    button.textContent = '取消下载';
    status.hidden = false;
    status.textContent = '正在获取视频…';
    try {
      const { file, format } = await downloadEpisode(url, controller.signal, percent => {
        if (task === controller) status.textContent = '正在下载 · ' + percent + '%';
      });
      if (controller.signal.aborted) throw Error();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) + '.' + format;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      status.textContent = '已提交浏览器保存 · ' + format.toUpperCase() + ' · ' + (file.size / 1048576).toFixed(1) + ' MB';
    } catch (error) {
      if (task === controller) status.textContent = controller.signal.aborted ? '已取消下载' : error.message;
    } finally {
      if (task === controller) {
        task = null;
        button.textContent = '↓ 下载本集';
      }
    }
  };
  return {
    reset,
    ready(getSource) {
      current = getSource;
      button.disabled = false;
    }
  };
}
