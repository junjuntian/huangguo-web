# 后端第一阶段评审 · 571b74c

严格纯 Rust 已能处理下表中的单帧 TS，尚不能证明全部片源可替换。当前是本地 CLI 和适配器库，未接 HTTP，不能上线。建议保留纯 Rust 目标，先补授权样本。若必须覆盖当前未验证的媒体路径，需另行决定是否接受 libav。它不能解决插件授权。

## 兼容清单

冻结 app.js、download.js 和 HTML 调用、环境变量、频道 JSON、既有状态文件和错误码。以下测试名省略 scripts/test- 和 .mjs，均指旧实现，覆盖范围按主题标注。

|入口与实现|迁移需保持|已有测试及缺口|
|---|---|---|
|server/index、auth/userStore、traffic|/login、/auth/login、logout、status，会话与管理员权限，/api/admin/users 及单用户管理，媒体字节归户及流量落盘|auth-admin、traffic，缺 Rust 跨进程会话和并发记账|
|auth/library|GET/POST /api/library，按账号 JSON 临时文件替换，account 不符 409，非法记录 400，episodes 用 [vod_id,ep] 序列化键，time/duration/updatedAt 保持单位|缺独立多端冲突与旧档回放|
|worker/index.js 主站|分类、排行、专题、搜索、详情、/api/play，保留 vod_id、选集、请求签名窗口及上游请求封装，/media、/raw、/hls.js|缺完整主站回放及媒体 Range 测试|
|channels/manager、adapters、contentFilter|/api/custom/channels、health、quality 和频道 categories/list/detail/play，保留页码、封面、来源 ID、集号与 preferProxy。static-json、paginated-api、aggregate、official-link、curated 及下列专用适配器|custom-channels、channel-feed、content-filter、chengguo（chengguo-api）、maccms（maccms-api）、hkdoll、youzi、yeguo、curated。缺全部配置组合与真实播放验证|
|频道 proxy、download.mjs、download.js|限制主机、私网、重定向及 HLS 子资源，复合频道禁直代。POST /api/download，GET /:key 触发及 /:key/status 查询，校验 owner，双槽、待排上限 100，ready→queued→running→done/failed，保留 bytes/percent/format/segments。浏览器 hg-local-v1 目录授权、文件存在优先、缺失回源、集角标|缺队列竞争、目录撤权及浏览器回归|
|quality、probe、frame.py、frame_preview.py、curatedStore|/api/admin/curated 下 list、items、actors、scan/start、stop、status、import、frame、sync-token，维持令牌作用域及撤销、hashes、durationSec、visionScore 和 visionSummary。本机 curate-vision 拉帧回传。只离线筛画质|quality、curated，缺真实双帧跨版本去重、扫描恢复与评分往返|

## 离线实测

Windows x64，Cargo 1.97.1。backend 下 cargo build --release，cargo test（4 项），cargo fmt --check，cargo clippy --all-targets -- -D warnings 通过。旧 JS 12/12 退出 0。Cargo.lock 固定 rust_h264 0.6.1、rust_h265 0.5.0、jpeg-encoder 0.7.1、sha2 0.11.3。pefile 查 release/backend.exe 导入仅 Windows 系统、UCRT 和 VCRUNTIME140，未见外部媒体库或解释器。未检查 Linux 部署产物。

根目录用 Windows Python 安装 av==19.1.0 和 Pillow 后执行 python backend/bench.py。仅测试使用 PyAV 编码自制交替灰条，调用原 frame_preview.py（Windows 空实现 resource 限制）。四个等长分片选第 2、3 片，每片单个 8 位 420 I 帧。下表为单次进程墙钟毫秒 / 峰值工作集 MiB，含启动与输出，Python 每片新进程，Rust 一次两片，首轮冷启动影响明显。未在 hg 跑负载。

|MPEG-TS|Python 第一片|Python 第二片|Rust 两片|
|---|---|---|---|
|AVC 720p|115/42.9|109/42.7|300/12.7|
|AVC 1080p|113/46.3|121/46.3|100/23.3|
|HEVC 720p|110/42.7|110/42.7|22/8.5|
|HEVC 1080p|117/46.1|127/46.2|31/13.4|

8 帧原尺寸正确，JPEG 480×270，17×16 灰度横比得到 64 个十六进制字符，各帧对 Python 汉明距离 0。双帧自匹配通过。时长差 ≤1.5 秒、片内距离 ≥25、对应帧距离 ≤16。Rust 用块均值和灰度最近邻，旧版用 PyAV 缩放及彩色 MJPEG，不能保证自然画面哈希或视觉评分一致。

仅供可信夹具使用，CLI 固定四片，按单视频 PID、单 PES 解包，未处理多路音频、连续帧输出、坏包、主播放列表、加密分片、初始化段与 fMP4、10 bit、变分辨率及超时隔离。缺合法脱敏真实样本，不能估算线上覆盖率。生产前要在读取前限流、限制解码资源并对异常返回错误，hg 探测并发最多 2。

## 野果与顺序

旧适配器读取固定 1.0.0 模块，SHA-256 匹配后调用默认工厂，宿主限制访问目标。backend/src/yeguo.rs 复用摘要并拒绝未知样本，离线模拟 catalog.getCategories、catalog.list、search.search、media.getDetail、media.resolvePlayback，验证 explore/all、字符串游标、首播放列表过滤 locked 后从 1 编号、HTTPS HLS 和代理标记。未取得可移植授权或审核源码，未联网验证，未实现真实请求、封面转换、复杂分页和完整 JSON 映射。接入仍须代理白名单及 SSRF 校验。

1. 账号、管理、流量和同步先用脱敏旧 JSON 做读写对照。
2. 主站与各频道按固定响应回放，核实野果许可、播放和代理。
3. 下载队列和本地关联用浏览器验证断点、角标及回源。
4. 精选任务先补真实 TS/fMP4 样本、去重和评分差异测试，再评估资源上限。
5. 生产切换前验证 Linux 依赖、备份与恢复、单写入者及旧服务回滚。当前停在评审。
