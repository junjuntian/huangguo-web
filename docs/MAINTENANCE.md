# huangguo-web 独立维护与运维手册

本文档面向 `junjuntian/huangguo-web` 独立维护分支，汇总生产环境拓扑、频道架构、性能优化、真人精选与本地视觉打分运维、回归测试发布流程、本机访问分流及上游调研归档。

> 项目级硬性红线请同时遵守仓库根目录的 `AGENTS.md`。严禁将任何密码、令牌、私钥、订阅地址或生产数据文件写入本文档或提交 Git。

---

## 1. 生产环境拓扑与关键路径

- **代码仓库**：`git@github-codex:junjuntian/huangguo-web.git`（分支 `main`）
- **生产 VPS**：SSH MCP 别名 `hg`（AWS 新加坡，`2 vCPU / 909 MiB 内存 / 0B Swap`）
- **线上域名**：`https://hg.tiantianebmy.top`（Caddy 原生 ACME 管理 TLS 证书与自动续签）

| 路径 | 用途 | 权限/说明 |
|---|---|---|
| `/opt/huangguo-web` | 生产代码目录 | Git 拉取 `main` 分支部署 |
| `/etc/huangguo-web.env` | 服务环境变量 | 模板见 `deploy/huangguo-web.env.example`（含 `AUTH_USER` / `AUTH_PASS`、`CUSTOM_CHANNELS_FILE` 等，勿入 Git） |
| `/etc/huangguo-channels.json` | 生产频道清单 | `root:www-data 0640`，变更后热加载 |
| `/etc/caddy/Caddyfile` | Caddy 反向代理配置 | 模板见 `deploy/Caddyfile`，流式代理路径单独关闭缓冲 |
| `/etc/systemd/system/huangguo-web.service` | 后端服务单元 | `User=www-data`，监听 `127.0.0.1:8787` |
| `/etc/systemd/system/huangguo-web.service.d/hd.conf` | systemd 覆盖配置 | 设置 `HG_AV_LIB=/opt/huangguo-av19` 与 `HG_QUALITY_CACHE` |
| `/opt/huangguo-av19` | PyAV 19.1.0 运行库 | 只读 Python 解码目录（供画质探测与双帧截取） |
| `/opt/huangguo-plugins/yeguo-1.0.0.mjs` | 固定版本的野果插件 | `root 0644`，适配层校验 SHA-256，勿自动更新未审核版本 |
| `/var/lib/huangguo-web/users.json` | 多用户账户存储 | `0600`，`scrypt` 随机盐哈希，不存明文密码 |
| `/var/lib/huangguo-web/traffic.json` | 按账户流量统计 | `0600`，北京时间换日/换月，每 5s 及退出时原子保存 |
| `/var/lib/huangguo-web/hd.json` | HLS 画质与画面指纹缓存 | 12 小时 TTL，最多 12000 条 |
| `/var/lib/huangguo-web/curated.json` | 真人精选库与评分元数据 | `0600`，原子写入，保存规则分、视觉分、档位与演员黑白名单 |
| `/var/lib/huangguo-web/curated-frames/` | 真人精选正片抽帧目录 | `www-data 0750`，每部保存 `_1.jpg` (35%) 与 `_2.jpg` (65%) 两张 480px JPEG |
| `/var/lib/huangguo-web/curate-sync-token.json` | 临时同步令牌哈希 | 仅在使用本机视觉打分期间存在（2h 过期），用完立即吊销删除 |

---

## 2. 当前生产频道架构与导航分组

顶部导航严格保持黄果主站居首，重复度高的底层源通过 `"navGroup": "more"` 折叠进「更多来源 ▾」下拉菜单：

1. **黄果主站**：`首页` · `排行榜` · `专题`
2. **自定义频道（一级导航，共 10 个）**：
   1. `真人精选`（`curated`）— 离线去重测活 `>=720P` 真人精品，默认按 `置顶 > S级(颜值露脸清晰) > A级(身材好清晰) > B级 > 待审` 排序
   2. `玩偶聚合`（`hkdoll`）— 37 厂牌聚合，双层 XOR 解密播放直连
   3. `糖心 Vlog`（`tangxin`，`static-json`）
   4. `橙果短剧`（`chengguo`，`chengguo-api`）
   5. `柚子短剧`（`youzi`，匿名访客会话）
   6. `野果短剧`（`yeguo`，固定 SHA-256 插件）
   7. `麻豆传媒`（`madou`，`aggregate`）
   8. `精东影业`（`jingdong`，`aggregate`）
   9. `天美传媒`（`tianmei`，`aggregate`）
   10. `蜜桃传媒`（`mitao`，`aggregate`）
3. **「更多来源 ▾」下拉（`navGroup: "more"`，共 4 个）**：`91MD (md91)` · `大奶子资源 (dnz)` · `JKun资源 (jkun)` · `桃花资源 (taohua)`（完整保留可访问）
4. **通用入口**：`我的收藏` · `观看历史`
5. **管理员专属（普通朋友账号不可见，直访返回 `403`）**：`快筛精选 (/curate.html)` · `账户管理 (/admin.html)`

> 已永久移除的低质资源：`155`（`zy155`）、`FH`、`LB`、`金鹰`、`虎牙`，请勿重新加回。

---

## 3. 核心功能与性能架构

### 3.1 鉴权、多用户与流量统计
- **隐蔽登录页**：未登录访问任意页面均渲染纯黑无信息 `Sign In` 页；按 IP 连续失败 5 次锁定 15 分钟。
- **永久会话**：Cookie `sid_auth` 有效期 400 天并随访问滑动续期；多用户使用 `v2.<user>.<tokenVersion>.<mac>` 签名，禁用/删除/重设密码后递增 `tokenVersion` 立即踢下线。
- **账户管理后台（`/admin.html`）**：仅管理员可见，支持新建（随机 12 位强密码）、一次性分享文案复制、改备注、重设密码、启停、删除与查看最近登录时间/IP。
- **流量统计（`server/auth/traffic.mjs`）**：按应用层请求与响应正文字节统计今日/本月/累计（北京时间换日/换月），不计第三方直连媒体、浏览器缓存、HTTP 头与 TLS 开销。

### 3.2 适配器一览（`server/channels/adapters/`）
- `static-json`：静态 JSON 二维/对象数组索引（如 `tangxin`）。
- `paginated-api`：标准分页 JSON API。
- `maccms-api`：MacCMS 分页源（如 `md91`、`dnz`、`jkun`、`taohua`），支持 `defaultCategory` 与 `cacheRows`。
- `chengguo-api`：AES-128-CBC 签名通信、动态分类、加密封面转明文、`H.264 / HEVC` 双线路与 503 重试；支持 `prefer=auto-h265`。
- `youzi`：访客会话 Cookie 仅保留在服务端内存。
- `yeguo`：校验 `/opt/huangguo-plugins/yeguo-1.0.0.mjs` 的 SHA-256，只暴露可播分集。
- `hkdoll`：37 个厂牌分类、搜索、分页、双层 XOR 播放地址解密、男同过滤；封面走代理补齐 `Referer`，播放流默认直连（`preferProxy: false`）；通过 `rememberMediaHost` / `isIssuedMediaHost`（2h TTL）为直连 403/失败场景提供安全回退代理（仅限点播签发域名，未签发域名仍 `403`）。
- `aggregate`：跨源聚合去重、多线路合并、失败自动换源。
- `curated`：只读 `curatedStore` 中已完成去重/测活/`>=720P` 的精选条目，不执行实时爬站；播放经由 `quality.mjs` 透传底层真实 `proxyChannelId` 与 `preferProxy`。

### 3.3 播放提速、体验与安全防护
- **TS/MP4 分片真流式转发**：`manager.mjs` 提供 `proxyMediaStream()`，`server/index.mjs` 对二进制分片直接 `Readable.fromWeb().pipe(res)` 并透传 `Range`、`Content-Length`、`Content-Range`、`X-Accel-Buffering: no`，客户端断开立即 `destroy()` 上游流；Caddy 对 `/api/custom/*/proxy` 与 `/media` 配置 `flush_interval -1`（见 `deploy/Caddyfile`）。
- **复合频道代理保护**：`curated` 与 `aggregate` 禁止直接走自身 `/proxy`，所有代理必须经由各自底层真实频道的域名白名单与 `Referer`；`allowPublicProbe: true` 仅对服务端内部只读探测（`raw=true`）放行公网 HTTPS。
- **`hls.js` 缓冲与重试调优**：`play.html` 与 `channel-play.html` 均配置 `maxBufferLength: 60`、`maxMaxBufferLength: 120`、`maxBufferHole: 0.8`、分片重试 4 次 / 清单重试 3 次。
- **默认优先 H.265 (HEVC)**：`play.html`（黄果主站）与 `channel-play.html`（橙果短剧）自动检测 `canPlayHevc()`，支持则优先起播 H.265，解码失败自动无缝回退 H.264。
- **点击封面新标签页打开**：`app.js` 的 `openPlayWindow(url)` 使用原生 `<a target="_blank" rel="noopener noreferrer">`（避开 `window.open(..., 'noopener')` 返回 `null` 误跳转老窗口的问题），全站视频卡片与首页 Hero 按钮均只在新标签页播放，老窗口原地不动；专题卡保持当前页跳转。
- **内容过滤（`server/channels/contentFilter.mjs`）**：精确拦截男同 / BL 标签与关键词（负向前瞻避免误杀「男同事」「男同学」「男同桌」「BLG」等）。
- **PyAV 画质探测（`probe.mjs` / `frame.py` / `frame_preview.py`）**：列表直出不阻塞；点播异步采样 50%/80% 分片计算短边分辨率、吞吐率（kbps）及 256 位 dHash 归组；精选扫描调用 `frame_preview.py` 一次性测活、校验 `>=720P` 并输出 35%/65% 两帧 480px JPEG。

---

## 4. 真人精选（`curated`）、快筛工作台与本机视觉打分

### 4.1 候选范围与首轮基线（2026-12-28）
- **候选源隔离**：仅扫描 6 个底层真人源（`hkdoll`、`tangxin`、`md91`、`dnz`、`jkun`、`taohua`），严格排除 AI 短剧源（黄果/橙果/柚子/野果）及聚合频道（麻豆/精东/天美/蜜桃），并自动过滤 AI/动漫/3D/男同。
- **首轮扫描结果**：处理 1500 条 → 入库 **1289 部**（1080P **330 部**、720P **959 部**，100% 截取 2 张正片真实帧），踢除死链 87、低清 `<720P` 94、跨源去重合并 30。
- **首轮本机 RX 7900 XTX 视觉打分结果**（`Huihui-Qwen3-VL-8B-Instruct-abliterated-Q4_K_M` + `mmproj-F16`，总耗时 585.5s，均速 0.45s/部，0 拒答/0 报错）：
  - **S 级（颜值露脸清晰）**：232 部（含 1080P 44 部）
  - **A 级（身材佳清晰）**：546 部（含 1080P 151 部）
  - **B 级（高清保留）**：414 部
  - **自动淘汰（rejected）**：97 部
  - **待审（pending）**：0 部
- **厂牌别名归一化**：`麻豆传媒映画` → `麻豆传媒`、`蜜桃影像传媒` → `蜜桃传媒`、`星空无限传媒` → `星空无限`、`天美影视` → `天美传媒`、`91制片` → `91制片厂`、`玩偶姐姐` → `HongkongDoll`。

### 4.2 键盘快筛工作台（`/curate.html`）
- 支持按状态（待审核/S/A/B/已淘汰/全部）、来源、分辨率（`>=720P` / 仅 `1080P`）、关键词筛选，展示三图并排 `[封面 | 正片 35% | 正片 65%]` 与 AI 分值徽章。
- 快捷键：`1/S` 颜值露脸(S) · `2/A` 身材佳(A) · `3/B` 高清(B) · `4/D/Backspace` 淘汰 · `P` 置顶 · `W` 演员加权 · `X` 拉黑演员 · `Z` 撤销 · `J/K` 上下切换。
- 后台扫描控制台默认并发 `2`，每 10 条原子断点续存，不阻塞正常观影。

### 4.3 后续增量本机视觉打分（4 步实操）
Windows 本机 `.local-vision/`（已在 `.gitignore` 中排除）已保留便携 `llama-server.exe`（Vulkan）与 `Qwen3-VL-8B-Instruct-abliterated` 权重：
1. **启动本机推理服务**：
   ```powershell
   .local-vision\bin\llama-server.exe `
     -m .local-vision\models\Huihui-Qwen3-VL-8B-Instruct-abliterated-Q4_K_M.gguf `
     --mmproj .local-vision\models\mmproj-F16.gguf `
     -ngl 99 -fa on -c 16384 -np 4 --host 127.0.0.1 --port 11435
   ```
2. **签发短期同步令牌**：打开 `https://hg.tiantianebmy.top/curate.html`，点击「生成本机打分令牌」（2 小时有效，仅存 SHA-256 哈希，且仅能访问 `/api/admin/curated/*`）。
3. **运行增量打分**（自动跳过已人工标定条目，每 20 部实时同步回 `hg`）：
   ```powershell
   node scripts/curate-vision.mjs `
     --site https://hg.tiantianebmy.top `
     --token <临时令牌> `
     --api http://127.0.0.1:11435/v1 `
     --model qwen3-vl --all --concurrency 4 --batch 20 --skip-cover `
     --checkpoint .local-vision\progress.json
   ```
4. **安全收尾**：关闭 `llama-server.exe` 释放 RX 7900 XTX 显存，并在 `/curate.html` 点击「吊销令牌」。

---

## 5. 测试、发布与回滚流程

### 5.1 全量回归测试（12 套）
```powershell
$tests = @(
  'test-hkdoll.mjs','test-curated.mjs','test-auth-admin.mjs','test-traffic.mjs',
  'test-quality.mjs','test-custom-channels.mjs','test-maccms.mjs','test-chengguo.mjs',
  'test-content-filter.mjs','test-youzi.mjs','test-yeguo.mjs','test-channel-feed.mjs'
)
foreach ($t in $tests) { node "scripts/$t"; if ($LASTEXITCODE -ne 0) { exit 1 } }
```

### 5.2 标准部署到 `hg`（SSH MCP 命令必须 100% 纯 ASCII）
```bash
cd /opt/huangguo-web && sudo git pull --ff-only origin main && sudo systemctl restart huangguo-web && systemctl is-active huangguo-web
```
修改 Caddyfile 后先校验再重载：
```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

### 5.3 关键备份与回滚
- 频道配置备份：`/etc/huangguo-channels.json.bak.20261228`
- Caddy 配置备份：`/etc/caddy/Caddyfile.bak.20261228`
- 回滚：恢复对应备份文件 → `sudo systemctl reload caddy` / `sudo systemctl restart huangguo-web`；代码回滚则在 `/opt/huangguo-web` 切回上一个稳定提交并重启服务。

### 5.4 健康检查与拨测
- 服务端频道健康检查接口：`/api/custom/health`（需已登录会话）。
- 主站拨测脚本：`node scripts/health-check.mjs`（每日 `.github/workflows/health-check.yml` 定时运行）。
- 查看服务状态与日志：`sudo systemctl status huangguo-web caddy --no-pager`、`sudo journalctl -u huangguo-web -n 50 --no-pager`。

---

## 6. 本机访问分流备注（Windows 便携版 Clash Verge）

- `hg` 服务器位于 AWS 新加坡，服务端本身**不走任何代理**。
- 本机当前运行的便携版 Clash Verge（目录：`I:\onedrive\设计猫\入口\Clash.Verge旧\.config\io.github.clash-verge-rev.clash-verge-rev`）已配置仅将 `DOMAIN,hg.tiantianebmy.top` 指向香港节点，其余流量规则与节点选择完全未动：
  - 持久化扩展脚本：`profiles\sgTsXp59RBRI.js`（自动匹配香港节点创建 `🇭🇰HG专用香港` url-test 组，订阅更新不丢失；如需省流量改走新加坡 1 倍节点，可将正则改为新加坡并重载）；
  - 运行时配置文件：`clash-verge.yaml`；
  - 备份文件：`profiles\sgTsXp59RBRI.js.bak.20261228`、`clash-verge.yaml.bak.20261228`。
- 实测经代理访问 `https://hg.tiantianebmy.top/login` 的 TTFB 从 `2.57s` 降至 `0.34s`（提升约 7.5 倍）。

---

## 7. 上游社区跟踪与短剧源调研归档

| 仓库 | 用途 | 最近核对 HEAD |
|---|---|---|
| `DRDRDRRDDRDR/huangguo-web` | 原作者上游 | `c00e83d` |
| `simple0907/xinhuangguo-web` | 社区实现参考 | `d398845` |
| `poisonhs/HGhub-Plugin` | 插件源主参考 | `765c58a` |
| `junjuntian/HGhub-Plugin` | 个人 Fork（落后于 `poisonhs`） | `1ce7ce2` |
| `CoderL98/hghub-plugins` | 18+ 插件参考（含 `hkdoll` / `madou`） | `3736921` |

**2026-12-28 候选短剧源实测归档（避免重复踩坑）**：
- `cg91`（91吃瓜 `dydj`）：不建议，与现有 5 源核心剧名重复率高达 **71.7%**，且 4 条样本 3 条为 **480P**。
- `hlws`（51黑料）：不可用，分类页触发 JS Cookie 门禁（`hlch=...`），不绕过反爬。
- `lovebox`（18PORNY）：不建议，表面重复低（6.3%），但前 2 页仅约 7 部多集短剧，其余混入单集 AV 且含 **270P** 低清。
- `av321`（321AV）：定位不符，100% 日本 AV 番号长片，不含短剧（720P，`/enter` 入口）。
- `hl365`（黑料不打烊 `swdj`）/ `heiliao`（黑料网 `ysdj`）：可选备选（同属 `pic.biacea.cn` + `op.orwebn.cn` 生态，720P，但为「2–3 集拼一篇」非标准剧集形态，重复率分别 40.0% / 50.9%；`hl365` 需过滤固定 2 秒广告流 `op.orwebn.cn/videos5/8336b0b0b849e19984729790e6d2a7a0/...`）。
- `hkdoll`（`hongkongdollvideo.com`）：**已接入为「玩偶聚合」**（37 厂牌、1080P/720P、XOR 双层解密）。
