# huangguo-web 项目规则

本仓库为私人影院 / 黄果短剧多源聚合站（独立维护分支），接手前必须先阅读 `docs/MAINTENANCE.md`。

## 路径与环境

- **本地目录**：`C:\Users\a6366\ssp\huangguo-web`
- **GitHub**：`git@github-codex:junjuntian/huangguo-web.git`（分支 `main`，统一使用工作区 `github-codex` SSH 别名，不得修改 remote）
- **生产 VPS**：SSH MCP 别名 `hg`（AWS 新加坡，`2 vCPU / 909 MiB 内存 / 0B Swap`）
- **生产目录**：`/opt/huangguo-web`
- **线上域名**：`https://hg.tiantianebmy.top`

## 核心红线

1. **零硬编码与零泄露**：不得将第三方成人站点域名硬编码进源码（统一放 `/etc/huangguo-channels.json`）；不得将生产配置、账号/流量/精选数据、私钥、令牌、密码或 `.local-vision/` 提交到 Git 或输出到日志/聊天。
2. **禁止回退的历史决定**：
   - 不重新添加已移除的低质资源（`155`、`FH`、`LB`、`金鹰`、`虎牙`）；
   - 不恢复列表页实时 720P 预筛选（保持首屏秒开；高画质筛选仅在离线精选池 `curated` 中执行）；
   - 保持黄果短剧主站（`首页 / 排行榜 / 专题`）稳居顶部导航最前不变。
3. **安全与合规边界**：不得绕过上游反爬挑战/鉴权（例如 `51hlws.com` JS Cookie 门禁）；对外 `/api/custom/:id/proxy` 必须保留 SSRF 防护与域名白名单校验（复合频道 `curated`/`aggregate` 禁止直接走自身 `/proxy`）。
4. **VPS 资源保护**：`hg` 仅有 `909 MiB` 内存且无 Swap，后台扫描及 PyAV 探测并发严禁超过 `2`。
5. **SSH MCP 编码约束**：调用 `ssh_execute` 操作 `hg` 时，`command` 参数必须 **100% 纯 ASCII**（注释里也不能出现中文字符，否则可能引发超时或编码错误；中文一律使用 `\uXXXX` 转义）。
6. **变更与发布纪律**：
   - 每次修改代码后必须跑通全部 12 套 `scripts/test-*.mjs` 回归测试；
   - 修改 `/etc/huangguo-channels.json` 或 `/etc/caddy/Caddyfile` 前必须先备份；
   - 修改前端 `app.js` / `style.css` 后需同步递增各 HTML 页引用版本号 `?v=...` 避免缓存。
