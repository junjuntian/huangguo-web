// Use only the authenticated playback proxy. Keep media on the device.
async function downloadEpisode(url, signal, progress) {
  const unsupported = '当前线路不支持下载，请尝试其他线路';
  async function read(source) {
    const target = new URL(source, location.href);
    if (target.origin !== location.origin || !/^\/(?:raw|api\/custom\/[\w-]+\/proxy)$/.test(target.pathname) || !target.searchParams.get('url')) {
      throw Error(unsupported);
    }
    const response = await fetch(target, { signal, redirect: 'error' });
    if (response.status === 401) throw Error('登录已过期，请重新登录');
    if (response.status !== 200) throw Error('下载失败，请稍后重试');
    // Let the browser spool large responses to its own Blob storage.
    return response.blob();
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

  function attributes(line) {
    const fields = Object.create(null);
    const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,"]+)(?:,|$)/y;
    const text = line.slice(line.indexOf(':') + 1);
    while (pattern.lastIndex < text.length) {
      const match = pattern.exec(text);
      if (!match || match[1] in fields) throw Error('播放列表属性无效');
      fields[match[1]] = match[2].replace(/^"|"$/g, '');
    }
    return fields;
  }

  function parseKey(line) {
    const fields = attributes(line);
    if (fields.METHOD === 'NONE') return null;
    if (fields.METHOD !== 'AES-128' || (fields.KEYFORMAT && fields.KEYFORMAT !== 'identity')) {
      throw Error('当前加密方式不支持下载');
    }
    if (!crypto.subtle) throw Error('请使用支持 Web Crypto 的 HTTPS 浏览器');
    if (!fields.URI || (fields.IV !== undefined && !/^0x[0-9a-f]{1,32}$/i.test(fields.IV))) {
      throw Error('分片密钥信息无效');
    }
    return { url: fields.URI, iv: fields.IV, key: null };
  }

  async function media(source, encryption, sequence) {
    if (!encryption) return read(source);
    if (!encryption.key) {
      const raw = await read(encryption.url);
      if (raw.size !== 16) throw Error('分片密钥长度异常');
      encryption.key = await crypto.subtle.importKey('raw', await raw.arrayBuffer(), 'AES-CBC', false, ['decrypt']);
    }
    // RFC 8216 section 5.2: unsigned sequence number in network byte order.
    const hex = (encryption.iv ? encryption.iv.slice(2) : sequence.toString(16)).padStart(32, '0');
    const iv = Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
    const ciphertext = await read(source);
    try {
      const bytes = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, encryption.key, await ciphertext.arrayBuffer());
      return new Blob([bytes]);
    } catch {
      throw Error('分片解密失败，请刷新播放页后重试');
    }
  }

  let file = await read(url);
  let format = await kind(file);
  for (let level = 0; format === 'playlist'; level++) {
    if (level > 2 || file.size > 2097152) throw Error(unsupported);
    const lines = (await file.text()).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (lines.some(x => /^#EXT-X-(BYTERANGE|DISCONTINUITY$|GAP|MEDIA:TYPE=AUDIO)/.test(x))) throw Error(unsupported);
    const sources = lines.filter(x => !x.startsWith('#'));
    if (!sources.length) throw Error(unsupported);
    if (lines.some(x => x.startsWith('#EXT-X-STREAM-INF:'))) {
      file = await read(sources[0]);
      format = await kind(file);
      continue;
    }
    if (!lines.includes('#EXT-X-ENDLIST')) throw Error('仅支持已完结的点播流');
    const parts = [];
    let encryption = null;
    let sequence = 0n;
    let index = 0;
    let hasMap = false;
    for (const line of lines) {
      signal.throwIfAborted();
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        const number = line.split(':')[1];
        if (index || !/^\d{1,20}$/.test(number)) throw Error(unsupported);
        sequence = BigInt(number);
      } else if (line.startsWith('#EXT-X-KEY:')) {
        encryption = parseKey(line);
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const init = attributes(line);
        if (hasMap || index || !init.URI || init.BYTERANGE || (encryption && !encryption.iv)) throw Error(unsupported);
        const header = await media(init.URI, encryption, sequence);
        if (await kind(header) !== 'mp4') throw Error(unsupported);
        parts.push(header);
        hasMap = true;
      } else if (!line.startsWith('#')) {
        const part = await media(line, encryption, sequence++);
        if (await kind(part) !== (hasMap ? 'fragment' : 'ts')) throw Error(unsupported);
        parts.push(part);
        progress(Math.floor(100 * ++index / sources.length));
      }
    }
    format = hasMap ? 'mp4' : 'ts';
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
