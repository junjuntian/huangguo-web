# 独立维护手册

本文档面向 `junjuntian/huangguo-web` 独立维护分支，汇总配置外置、健康检查拨测与上游社区跟踪方法。

## 1. 配置外置（热切换域名与 Worker）

### 前端配置：`config.js`
所有前端易变参数已集中到根目录的 `config.js`（`window.HG_CONFIG`）：

- `site`：上游源站地址（当前为 `https://huangguoai.io`）
- `worker`：播放解析 Worker 地址（部署完自己的 Worker 后替换为你的 `*.workers.dev`）
- `imgKey` / `imgIv`：封面 AES-CBC 解密密钥与 IV
- `sigSecret`：可选，与 Worker 环境变量 `HG_SIG_SECRET` 保持一致
- `dxProtocol` / `dxEndpoints`：加密通道协议名与端点路径
- `hlsUrls`：`hls.js` 公共 CDN 列表（优先直连公共 CDN，失败时自动回退 Worker `/hls.js`）

### Worker 配置：`wrangler.toml` / Cloudflare 环境变量
`worker/index.js` 已改为 ES Module 入口，直接读取 `env` 环境变量。平时上游更换域名、密钥或端点时，只需在 Cloudflare Dashboard（Workers -> Settings -> Variables）修改对应变量即可，无需改代码重发：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `SITE_URL` | `https://huangguoai.io` | 上游源站地址 |
| `IMG_KEY` / `IMG_IV` | `f5d965df75336270` / `97b60394abc2fbe1` | 封面 AES-CBC 解密参数 |
| `DX_PROTOCOL` | `dx150-edge-v1` | 加密协议名 |
| `DX_PLAYBACK_ENDPOINT` | `/api/playback/request` | 播放加密通道路径 |
| `HLS_CDN_URLS` | jsdelivr + unpkg | 逗号分隔的 `hls.js` CDN 列表 |
| `ALLOWED_ORIGINS` | `*` | CORS 允许的 Origin（可填逗号分隔白名单） |
| `HG_SIG_SECRET` | 空（不校验） | 可选，通过 `npx wrangler secret put HG_SIG_SECRET` 开启 5 分钟窗口签名校验 |

### 切换到自己的 Worker
1. 部署自己的 Worker：`npx wrangler deploy`
2. （可选）设置签名密钥：`npx wrangler secret put HG_SIG_SECRET`
3. 把 `config.js` 中的 `worker` 改为你自己的 Worker 地址（如果设置了 `HG_SIG_SECRET`，同步更新 `sigSecret`）
4. 在 GitHub 仓库 `Settings -> Secrets and variables -> Actions` 中配置：
   - Variables：`HG_SITE_URL`（可选，默认 `https://huangguoai.io`）、`HG_WORKER_URL`（你的 Worker 地址）
   - Secrets：`HG_SIG_SECRET`（如启用了签名校验）

## 2. 接口健康检查拨测

- 本地手动运行（需 Node.js 18+）：
  ```bash
  node scripts/health-check.mjs
  ```
- 同时拨测自己的 Worker：
  ```bash
  WORKER_URL=https://你的worker.workers.dev node scripts/health-check.mjs
  ```
- 自动定时任务：`.github/workflows/health-check.yml` 每天北京时间 08:00 自动运行一次，也支持在 GitHub Actions 页面手动触发。失败时会自动分类输出原因（DNS/超时、WAF 拦截、加密协议变更、JSON 字段变更）。

## 4. VPS 自建部署（方案 B：`hg` / `hg.tiantianebmy.top`）

本仓库支持直接以零依赖 Node.js + Caddy 部署到自有 VPS：

- **部署目录**：`/opt/huangguo-web`
- **后端服务**：`systemd` 托管 `huangguo-web.service`，监听 `127.0.0.1:8787`，直接复用 `worker/index.js`
- **环境变量**：`/etc/huangguo-web.env`（模板见 `deploy/huangguo-web.env.example`），修改后执行：
  ```bash
  sudo systemctl restart huangguo-web
  ```
- **自定义多数据源频道（可选）**：
  - 支持 `static-json`（静态 JSON 二维数组或对象数组）与 `paginated-api`（标准分页 JSON 接口）两种独立适配器；
  - 将 `deploy/channels.example.json` 复制到 VPS `/etc/huangguo-channels.json` 并按需填写你的合法/自建数据源（在 `/etc/huangguo-web.env` 中设置 `CUSTOM_CHANNELS_FILE=/etc/huangguo-channels.json`）；
  - 修改 `/etc/huangguo-channels.json` 后自动热加载，全站导航栏将自动出现对应独立频道按钮，并拥有独立的 `channels.html` 与 `channel-play.html` 播放页，健康检查接口为 `/api/custom/health`。
- **HTTPS 与证书自动续签**：由 Caddy 原生 ACME 管理（`/etc/caddy/Caddyfile`，模板见 `deploy/Caddyfile`），到期前自动续签，无需额外 cron。
- **日常拉取更新**：
  ```bash
  cd /opt/huangguo-web && sudo git pull && sudo systemctl restart huangguo-web
  ```
- **检查服务与证书状态**：
  ```bash
  sudo systemctl status huangguo-web caddy --no-pager
  sudo journalctl -u caddy -n 50 --no-pager
  ```

## 5. 上游社区跟踪清单

| 仓库 | 用途 | 最近核对的 HEAD |
|---|---|---|
| `DRDRDRRDDRDR/huangguo-web` | 原作者上游 | `c00e83d`（与当前 Fork 基准一致） |
| `simple0907/xinhuangguo-web` | 社区其他开发者实现参考 | `d398845` |

一键检查上游是否有新提交（使用工作区统一 SSH 别名 `github-codex`）：

```powershell
git ls-remote git@github-codex:DRDRDRRDDRDR/huangguo-web.git HEAD
git ls-remote git@github-codex:simple0907/xinhuangguo-web.git HEAD
```

### MacCMS 分页频道

在 CUSTOM_CHANNELS_FILE 的 channels 数组中添加如下配置，替换示例域名。媒体白名单应包含封面、播放清单、分片和密钥实际使用的域名。代理会逐跳检查重定向。不要将生产配置提交到 Git。

```json
{"id":"demo-mac","name":"示例","adapter":"maccms-api","apiUrl":"https://example.org/api.php/provide/vod/","allowedMediaHosts":["cdn.example.org"],"proxyMedia":true,"proxyCover":true,"cacheTtlSec":120}
```

默认读取上游 class 分类，也可设置 categories 数组（id、name）。列表按上游页长分页，搜索使用 wd，分类使用 t，详情使用 ids。多线路按原顺序分组显示在线性选集列表中，集名前显示线路名。健康检查仅验证列表。上线后还需抽测播放清单与实际分片。

回归测试运行 `node scripts/test-auth-admin.mjs`、`node scripts/test-maccms.mjs`、`node scripts/test-custom-channels.mjs`、`node scripts/test-chengguo.mjs` 和 `node scripts/test-content-filter.mjs`。

### 多用户账户管理后台（`/admin.html`）

- 「刷新流量」读取每个账户的今日、本月及累计用量，按北京时间换日、换月。自启用起按应用层请求与响应正文字节累加（含登录成功、静态资源、API、代理媒体）。不计第三方直连、浏览器本地缓存命中、HTTP 头和 TLS 等开销。反代压缩或播放中断时与实际网络流量会有差异。
- 单进程每 5 秒及正常退出时原子保存至 `AUTH_USERS_FILE` 同目录的 `traffic.json`，可用 `AUTH_TRAFFIC_FILE` 指定独立文件。删除账号会删除其统计。存储异常时页面提示，若读取失败先检查文件权限与备份，恢复后重启。回归测试运行 `node scripts/test-traffic.mjs`。

- 仅管理员（`AUTH_USER` / `AUTH_PASS`）登录后在导航栏可见「账户管理」入口；普通朋友账号完全看不到入口，直访 `/admin.html` 或 `/api/admin/*` 一律返回 `403`。
- 功能：新建账户（支持一键生成 12 位强密码）、一次性分享文案复制（访问地址/账号/密码）、修改备注、重设密码、启用/禁用、删除，并记录最近登录时间与 IP。
- 安全与会话：密码使用 Node 原生 `scrypt` + 随机盐哈希存储于 `AUTH_USERS_FILE`（生产默认 `/var/lib/huangguo-web/users.json`，权限 `0600`，绝不入 Git）；所有朋友账号同样享 400 天滑动续期永久登录；执行禁用、删除或重设密码后递增 `tokenVersion`，旧设备立即被踢下线。

### 内容过滤（黄果短剧 & 橙果短剧）

- 已接入精确、防误杀的男同 / BL 内容自动过滤，对当前与未来新增内容均实时生效：
  - **后端共享模块**：`server/channels/contentFilter.mjs`（接入 `server/channels/adapters/chengguo.mjs`，覆盖分类、推荐、最新、搜索、相关推荐与详情直访；支持环境变量 `BLOCKED_CONTENT_KEYWORDS` 动态追加屏蔽词）。
  - **黄果短剧**：前端 `config.js`（`blockedTags`、`blockedKeywords`）+ `app.js` 主通路过滤，后端 `worker/index.js` 兜底通路同步过滤。
  - **防误杀策略**：使用负向前瞻 `/男同(?!事|学|桌|胞)/i` 等规则，避免误杀包含「男同事」「男同学」「男同桌」「BLG」「直男医生」「双男（异性恋）」等正常剧集。

### 橙果短剧适配器（`chengguo-api`）

- 适配器文件：`server/channels/adapters/chengguo.mjs`（零外部依赖，使用 Node 原生 `node:crypto` + `fetch`）。
- 能力：AES-128-CBC 加解密与签名校验、`/api/v1/home` 动态分类读取（排除上游已返回 422 的下线分类）、首页推荐与最新上架、关键词搜索与 `dramas_has_more` 分页、加密封面自动转明文图床域名、剧集详情与相关推荐、`H.264 / HEVC (H.265)` 双线路切换与 503 重试、LRU 缓存与健康检查。
- 安全要求：强制 `apiUrl` 为 HTTPS 且必须配置非空 `allowedMediaHosts`；默认 `proxyCover: true`、`proxyMedia: false`（播放流直连，失败自动回退代理并逐跳校验重定向防 SSRF）。
- 示例配置见 `deploy/channels.example.json`（`demo-chengguo`）。

### 当前生产频道顺序（VPS `hg` `/etc/huangguo-channels.json`）

2026-12-27 调整：新增「橙果短剧（`chengguo`）」；移除低清晰度资源「FH资源（`fh`）」与「LB资源（`lb`）」；所有 `aggregate` 聚合频道显式限定 `sources: ["md91", "zy155", "tangxin"]`（不再调用 `fh`/`lb`）。`server/channels/manager.mjs` 会严格按配置数组原始顺序返回频道，当前顺序为：

1. 糖心 Vlog（`tangxin`）
2. 橙果短剧（`chengguo`）
3. 91MD（`md91`）
4. 155资源（`zy155`）
5. 麻豆传媒（`madou`）
6. 精东影业（`jingdong`）
7. 天美传媒（`tianmei`）
8. 蜜桃传媒（`mitao`）

### 列表直出与跨源选片

- hg 的 systemd 覆盖配置设置 HG_AV_LIB（只读 Python PyAV 19.1.0 安装目录）和 HG_QUALITY_CACHE（www-data 可写的独立 JSON 文件）。启用前在服务用户下验证 python3 可导入 av。服务器取样仅通过已配置白名单，主站媒体域名使用 HG_PRIMARY_HOSTS 逗号分隔。生产频道清单单独放在 /etc/huangguo-channels.json。
- 首页和频道不设分辨率下限，整页直接显示。列表只读已缓存的画面分组，旧版 /api/custom/quality 仅返回空标记。点播后异步采样，不等待检测，不阻止未知画质或低清播放。缓存 12 小时，最多 12000 条。
- 探测 HLS 时选择高分辨率变体，按时长的 50% 和 80% 取分片，解码首帧比较短边。缓存两张 256 位差值哈希、片长及 hg 获取分片的平均吞吐率。时长相差不超过 1.5 秒、两点哈希距离各不超过 16 且画面有变化时归组。相同列表去重，各来源仍可独立浏览，点播优先选择已测同片中短边更高、同分辨率吞吐率更高的线路。不同剪辑、片头或水印有可能影响识别，分片码率和延迟会变化。
- aggregate 的 verifyContent=true 保留候选到实际检测后再折叠，配置 sources 控制检索范围。MacCMS 的 defaultCategory 用于推荐页，cacheRows 复用详情列表。youzi 使用访客会话，Cookie 只在内存保留。official-link 仅打开外部官网，不参与代理、聚合和画质筛选。
- 运行 node scripts/test-quality.mjs 和 scripts 下其他 test-*.mjs。回滚时一并恢复频道文件、移除本次新增的 systemd 覆盖文件并 daemon-reload，恢复对应代码后重启服务。

- 野果使用独立安装的 poisonhs/HGhub-Plugin plugins/yeguo.source.js（Git blob 91da12a064511e93ecc1c8b9a6f75b329703b9c2），保留 LF，安装到 /opt/huangguo-plugins/yeguo-1.0.0.mjs，root 所有、0644。适配器校验 SHA-256，只展示插件允许播放的分集。不要自动下载执行未审核的新版本。生产配置移除 jinying、huya、zy155 及其聚合引用。

### 玩偶聚合（`hkdoll`）、真人精选（`curated`）与键盘快筛工作台（`/curate.html`）

  - 播放流默认走浏览器直连（`preferProxy: false`），并支持动态签发域名短期白名单（`rememberMediaHost` / `isIssuedMediaHost`），当直连被 403 或失败时自动回退经 `hg` 流式代理转发；
  - `/api/custom/:id/proxy` 已升级为 TS/MP4 二进制分片真流式转发（`proxyMediaStream` + `X-Accel-Buffering: no` + Caddy `flush_interval -1`），支持 `Range` 透传与客户端断连即毁；
  - `play.html` 与 `channel-play.html` 已调优 `hls.js` 预缓冲窗口（60s/120s）与重试策略，支持 HEVC 的浏览器默认优先 H.265 播放（失败自动无缝回退 H.264）。
- **导航分组折叠（`navGroup: "more"`）**：在 `/etc/huangguo-channels.json` 中标记 `"navGroup": "more"` 的频道会自动折叠进一级导航「更多来源 ▾」下拉菜单，黄果首页/排行榜/专题稳居最前，重复底层源（`md91`、`dnz`、`jkun`、`taohua`）保留完整访问能力而不占一级导航宽度。
- **真人精选仓库与频道**（`server/channels/curatedStore.mjs`、`server/channels/adapters/curated.mjs`）：
  - 仅扫描真人底层源（`hkdoll`、`tangxin`、`md91`、`dnz`、`jkun`、`taohua`），自动过滤 AI 短剧/动漫/3D/男同内容；
  - 使用 `server/channels/frame_preview.py`（PyAV MJPEG）一次性测活、校验正片真实短边 `>= 720P` 并抽取正片 `35%` 与 `65%` 两帧缩略图至 `HG_CURATED_FRAMES_DIR`（默认 `/var/lib/huangguo-web/curated-frames`），数据持久化至 `HG_CURATED_FILE`（默认 `/var/lib/huangguo-web/curated.json`）；
  - 按标准番号 + 归一化标题 + PyAV 画面指纹去重并合并多线路，点播优先选择存活且分辨率最高/速度最快的线路；
  - 严格按 `置顶 > S级(颜值露脸清晰) > A级(身材好清晰) > B级 > 待审` 排序。
- **管理员键盘快筛工作台**（`/curate.html`，仅 `role === 'admin'` 可访问，普通账号 `403`）：
  - 三图并排展示 `[封面 | 正片 35% | 正片 65%]`，支持单手快捷键：`1/S`（颜值露脸）、`2/A`（身材佳）、`3/B`（高清）、`4/D/Backspace`（淘汰拉黑）、`P`（置顶）、`W`（演员加权）、`X`（演员拉黑）、`Z`（撤销）、`J/K`（切换焦点）；
  - 内置低并发（`concurrency=2`）后台扫描控制台，每 10 条原子断点续存，不阻塞正常观影。
- **可选本机视觉打分脚本**（`scripts/curate-vision.mjs`）：预留给 Windows 本机（如 RX 7900 XTX）运行 Ollama / LM Studio OpenAI 兼容视觉模型后批量 `POST /api/admin/curated/import` 导入 `visionScore`（默认不覆盖人工标定项）。
- **新增回归测试**：`node scripts/test-hkdoll.mjs`、`node scripts/test-curated.mjs`。
