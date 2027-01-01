# 第六阶段收口｜暂停评审

当前记录优先于下方历史快照。本次只在本地保存，未推送、部署、切流或修改 hg。

| 项目 | 状态 | 证据及待补项 |
|---|---|---|
| 精选存储 | 已完成 | 扫描批次、最终统计、审核、演员规则、评分导入均通过 curated_store 同一进程内互斥锁，锁内同步读改写，无 await。保存使用同目录临时文件、sync_all、persist 原子替换。final_write_races_review 通过。仅支持单进程写入。 |
| 快筛后台 | 已完成实现 | 列表、审核、演员规则、评分导入已接入，沿用现有规则评分。导入跳过人工审核项，即使传 overwriteManual 也不覆盖。外层导入限制按旧版调整至 8 MiB。 |
| 视觉评分临时令牌 | 已完成实现，联调待补 | 管理员签发、轮换和吊销；两小时有效，仅存摘要与时间。无登录的同步客户端仅允许读列表、读截图和提交导入。签发、越权、过期、撤销及本机评分同步全过程尚未做 HTTP 实测。 |
| 管理鉴权 | 已完成实现，验收待补 | 读取请求体前先校验会话和权限；未登录且无有效授权返回 401，普通用户返回 403。同步令牌不能审核、改演员、操作扫描或管理令牌。各端点的 401/403 矩阵待实测。 |
| 首页 items | 已完成代码核查，实测待补 | 既有未提交改动已将质量标记改为 get_mut，避免索引不存在的 items 时插入 null。未做本轮真实首页响应逐字段对照。 |
| hg 旧版 | 部分完成 | 只读核实服务运行进程为 Node.js v18.19.1，工作目录 Git HEAD 为 571b74c，未独立证明加载中的全部文件与 HEAD 完全一致。Chrome 既有管理员会话可进入首页，显示 63 张卡片。橙果、柚子、野果三个短剧频道首屏分别为 30、23、20 张。仅填入搜索词，未提交搜索。详情、选集、多线路起播和长片拖拽待补。 |
| Rust 真实环境 | 待补 | 缺隔离上游配置与授权下载素材。真实片源联调、MP4/HLS 分流、下载取消、本地关联与优先播放、浏览器系统设置直接撤权后回退和重新授权均未验收。未测真实扫描、探测、播放峰值 RSS，无法判断 909 MiB 无 Swap 余量。 |

本轮在 backend 运行 cargo fmt --check 和 cargo test --offline，均退出 0。库 2、媒体程序 3、Web 32，共 37 项通过，0 失败，4 项既有忽略，未新增忽略项。未新增验收夹具，未修改旧版 Node 和第一至第三阶段文档。未重跑旧版 JS 脚本、浏览器全量及 Linux 回归。

**评审结论：暂不进入第七阶段 hg 压测切换。** 下次优先验证本机管理权限、令牌生命周期和人工审核保护，再补足授权片源、浏览器目录和资源记录。不要让 Node 和 Rust 同时写同一份精选库。

---

\# 第六阶段：工作记录

基线：rust/backend-phase6 从第五阶段提交 b5690d4 创建。工作树原有 RUST\_PHASE1–3 文档改动保留，未纳入本阶段。

本机 cargo build --offline 通过；cargo test --offline：lib 2、main 3、web 24 通过，web 4 项忽略。使用隔离合成 TS 样本，显式运行 two\_real\_segments 与 collect\_and\_sample\_real\_media 均通过。这不是上游真实片源验收。

范围：核对旧版快筛后台的列表、审核、演员规则、扫描启停及状态、视觉评分导入和抽帧，并迁移缺失功能；再核对剩余频道与全站路由。

初查：Rust media.rs 已接入快筛 scan 与 frame 的管理员权限检查；旧版还提供列表、审核、演员规则和评分导入。其余路径需逐项核实、迁移和对照，不能视为完成。



浏览器对照：Windows/Edge 下，使用隔离的 mock.invalid 合成媒体，运行 node backend/browser.mjs；JS 与 Rust 默认流程退出码 0，覆盖下载、本地目录、截断恢复、账号隔离、回退移除及无选择器等。

扩充 backend/browser.mjs：普通用户访问 scan/status、scan/start、scan/stop 和 frame 均应返回 403；默认对照在两种后端通过。frame 测试使用不存在的名称，尚需结合真实生成的帧验证。

\--phase5 隔离扫描对照输出 quality、two previews、source preference、resumed scan OK；只证明合成夹具，不代表真实上游及授权验收。

待办：继续逐项实现并对照后台列表、审核、演员规则和评分导入，核查首页 Rust 响应多出的 items 字段；完成剩余频道、RSS、目录撤权及经授权的真实播放下载验收。第七阶段切换和压测未开展。



规则评分差异（未修复）：合成的 Sample recording、1080p、单条存活线路、无演员规则，旧版 computeRuleScore 得 70；Rust scan::merge 新条目目前固定 ruleScore 为 0，可能影响无视觉评分时的排序。

已加忽略测试 new\_candidate\_rule\_score\_matches\_node；显式运行 cargo test --offline new\_candidate\_rule\_score\_matches\_node -- --ignored 复现 0 != 70。默认 web 测试 24 通过、5 忽略（含此测试）；cargo fmt --check 通过。需移植完整规则及合并更新后解除忽略。



合并元数据：对照旧版 mergeLineInto，Rust 合并等价候选时现在去重合并标签（最多20个），并在原值缺失时补充演员、封面及其来源频道。

回归：合成双哈希和时长的两个候选先复现缺失，再通过 merge\_fills\_missing\_metadata\_and\_unions\_tags。cargo test --offline：lib 2、main 3、web 25 通过；web 另有5项忽略（含规则评分差异）。cargo fmt 已执行，git diff --check 无空白错误。

修复后重跑隔离 browser.mjs --phase5：扫描、抽帧、来源偏好和续扫均通过，退出码0；不是上游验收。



规则评分续修：从旧版规则表生成静态数据，新增 Rust scorer；扫描新增及合并时按当时的演员规则重算。原 70 分差异回归已转为常规测试。10 个 Node 对照夹具以及合并后演员加权回归通过。

验证：cargo fmt；cargo test --offline：lib 2、main 3、web 27 通过，4 ignored；git diff --check 未见空白错误。仍需更广泛边界对照。

未完成：后台列表/审核/演员规则/评分导入尚未迁移；写入接口须先解决扫描快照覆盖并发修改。剩余频道与真实上游验收、隔离试跑、压测和回滚演练均未完成。



\## 第六阶段交接快照（2026-12-31）

结论：阶段未完成，未部署、未切流。按用户要求先暂停修复和测试，写此报告供 Gemini 审阅。此快照仅记录收口前的历史状态，以文首收口记录为准。

目标：把 Node 精选频道的扫描、规则评分和后台管理迁移到 Rust。刚才主要在接后台列表，同时检查扫描写回是否覆盖审核数据；慢在逐项对照旧语义和做隔离回归。



\### 已做

* 规则评分：新增 backend/src/rule\_score.rs 和静态规则数据，新增及合并候选时重算 ruleScore。Node 的 70 分例子和 10 个评分夹具通过，但覆盖并非穷尽。
* \- composite::score 增加空 actor 回退 author、缺失或 null ruleScore 回退规则评分；显式 0 不重算，对应边界夹具通过。
* \- 扫描写回：scan.rs 增加进程内 DB\_LOCK，批次和最终元数据写回前持锁重读文件；受控交错测试保留审核条目和 actorRules。无效 JSON 或畸形 actorRules 测试不覆盖原文件。
* \- 后台列表：curated\_admin.rs 已写过滤、排序、分页、统计和隔离夹具；scan::list 已加锁读取，media.rs 已接管理员 GET /api/admin/curated/list。路由和与 Node 的边界对照尚未验收。

\### 验证与限制

* 列表接入前的 cargo test --offline：lib 2、main 3、web 30 通过，4 ignored。列表纯函数夹具另有 1 passed；接入路由后只运行了 cargo fmt，全量测试被中断，不能据此认为当前路由已编译或通过。
* \- DB\_LOCK 仅在单个 Rust 进程有效；不能防止 Node 或多个 Rust 实例同时写同一文件。交错测试并非真正并发测试，最终写回也缺少专门交错测试。

\### 未完成与建议审阅

* 审核、演员规则、评分导入等管理写接口尚未实现；列表的授权、过滤、排序、分页及默认值需与 server/channels/curatedStore.mjs 对照并做 HTTP 回归。
* \- 真实上游、频道及片源验收未完成；第七阶段隔离试跑、压测和回滚验证也未完成，不能上线。
* \- 请 Gemini 重点审阅：单写者或跨进程存储方案、扫描与审核并发的数据安全、Node/Rust 行为差异和剩余验收顺序。
*
