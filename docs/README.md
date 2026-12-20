# 契印（Qiyin）· 项目文档索引

> 复刻 DocuSign eSignature 核心签署逻辑的独立电子签名系统（GitHub: `trigoldsun/NeuroSign`，v0.2.0）。当前状态：**阶段一（R1、R2 迭代一/二、R3 迭代一至七、R4 迭代一/二及全部跟进修复）已实施并通过真实浏览器验收（2026-12-20）**；前端已完成 v2 体验重构（回滚点 `rollback-v0.2.0`）；核心基线文档已补充 v1.0 当前实现状态；操作手册见 [`10-manual/USER-MANUAL-v1.0.md`](10-manual/USER-MANUAL-v1.0.md)，下一阶段（R5）高价值迭代规划见 [`11-roadmap/R5-CANDIDATES-v1.0.md`](11-roadmap/R5-CANDIDATES-v1.0.md)。

## 1. 文档地图（按编制顺序）

| 顺序 | 文档 | 路径 | 版本 | 状态 | 作用 |
| --- | --- | --- | --- | --- | --- |
| 0 | 调研报告 | [`research/DS-RESEARCH-v0.1.md`](research/DS-RESEARCH-v0.1.md) | v0.1 | 已定稿（调研） | DocuSign 官方规则、状态机、完成证据、来源链接 |
| 1 | 业务需求说明书 | [`01-business/BRD-v0.1.md`](01-business/BRD-v0.1.md) | v1.0（v0.1 基线） | **阶段一已完成** | 业务目标、R1 范围、业务规则、合规边界、验收；含 v1.0 当前实现状态与规则更新 |
| 2 | 产品需求文档 | [`02-product/PRD-v0.1.md`](02-product/PRD-v0.1.md) | v1.0（v0.1 基线） | **阶段一已完成** | 角色、页面、P0 功能、用户故事、非功能、里程碑；含 v1.0 角色/路由/功能范围对照 |
| 3 | 架构设计说明书 | [`03-architecture/ARCH-v0.1.md`](03-architecture/ARCH-v0.1.md) | v1.0（v0.1 基线） | **阶段一已完成** | 技术栈、容器、模块、数据模型、API、安全、存储、测试、ADR；含 v1.0 八容器/模块/机制更新 |
| 4 | 功能设计说明书 | [`04-functional/FD-v0.1.md`](04-functional/FD-v0.1.md) | v1.0（v0.1 基线） | **阶段一已完成** | 路由算法、签署事务、披露/签名采用、证据链、证书、更正/提醒、视觉规范、验收用例；含 v1.0 功能修订汇总 |
| 5 | 配置驱动设计 | [`05-config/CONFIG-DESIGN-v1.0.md`](05-config/CONFIG-DESIGN-v1.0.md) | v1.1 | **生效** | 配置入口、默认配置、字段结构、校验、兜底、运行时接入清单；§1–§17 迭代扩展 + §18 当前配置总览 |
| 6 | 实施说明 | [`06-implementation/IMPL-NOTES-v1.0.md`](06-implementation/IMPL-NOTES-v1.0.md) | v2.1 | **生效** | 实现结果、与早期文档差异、配置落地对照、验收证据、已知限制、阶段一收尾状态（v1.0–v2.1 版本记录） |
| 7 | R1/R2 与可信签名准备清单 | [`07-plan/R1-R2-READINESS-CHECKLIST-v1.0.md`](07-plan/R1-R2-READINESS-CHECKLIST-v1.0.md) | v1.1 | **阶段一完成** | R1 技能应用、R2/R3/R4 优先级状态、CA/TSA/KMS/身份核验等基础设施与验证材料、阶段二剩余事项 |
| 8 | R2 迭代一规格与验收 | [`07-plan/R2-ITERATION1-v1.0.md`](07-plan/R2-ITERATION1-v1.0.md) | v1.0 | **已实施并验收** | 最小生产运行底座（配置守卫、SMTP TLS/AUTH、Alembic、法律保全/备份、指标、错误头）与成员邀请/工作区切换 |
| 9 | R2 迭代二规格与验收 | [`07-plan/R2-ITERATION2-v1.0.md`](07-plan/R2-ITERATION2-v1.0.md) | v1.0 | **已实施并验收** | 模板与从模板创建、CSV 批量发送、内部评论、需查看（Certified Delivery）角色与配置开关 |
| 10 | R3 业务范围与迭代一 | [`08-r3/R3-SCOPE-AND-ITERATION1-v1.0.md`](08-r3/R3-SCOPE-AND-ITERATION1-v1.0.md) | v1.0 | **已实施并验收** | R3 业务范围、本轮落地/暂缓决策；附件字段、API Key/公共 API/Webhook、品牌增强 |
| 11 | R3 迭代二规格与验收 | [`08-r3/R3-ITERATION2-v1.0.md`](08-r3/R3-ITERATION2-v1.0.md) | v1.0 | **已实施并验收** | 6 项确认方案：嵌入签署、DOCX/图片转换、WebAuthn、品牌调色板+Logo、API 限流+Webhook 加密、附件 ClamAV 扫描；配置清单与版本核验 |
| 12 | R3 迭代三：消息服务配置化 | [`08-r3/R3-ITERATION3-v1.0.md`](08-r3/R3-ITERATION3-v1.0.md) | v1.0 | **已实施并验收（真实短信送达待真实手机号验证）** | 配置中心「消息服务」管理 SMTP 与阿里云号码认证服务（PNVS）短信；密钥 AES-GCM 加密/脱敏、测试发送、短信验证码作为真人验证方式；配置项清单与验收记录 |
| 13 | R3 迭代四：忘记密码与邀请直加入 | [`08-r3/R3-ITERATION4-v1.0.md`](08-r3/R3-ITERATION4-v1.0.md) | v1.0 | **已实施并验收** | 登录页「忘记密码？」邮箱一次性链接重置（防枚举、限流、会话与可信浏览器撤销、邮件不进工作区通知）；邀请新用户设置姓名密码直接加入邀请方工作区；配置项、迁移 `0008_password_reset` 与验收 |
| 14 | R3 迭代五：审阅人、字段与签章优化 | [`08-r3/R3-ITERATION5-v1.0.md`](08-r3/R3-ITERATION5-v1.0.md) | v1.0 | **已实施并验收** | 审阅人角色 `reviewer`、字段拖拽/修改/删除与日期格式、下一步签名校验、DocuSign 两式签名章（ElectronicSigned + 邮箱）、前序签署预览、合并 PDF 签名缺失根因修复与渲染验收；迁移 `0009_fields_signing` |
| 15 | R3 迭代六：按参与方字段校验 | [`08-r3/R3-ITERATION6-v1.0.md`](08-r3/R3-ITERATION6-v1.0.md) | v1.0 | **已实施并验收** | 字段步骤下一步按参与方校验（签署人需签名字段、审阅/审批人需各自字段）；移除必须配置签署人限制，内部文件可仅审阅/仅审批发送；错误提示配置化；pytest 55 passed，新增 `e2e/field-gate.mjs`；无新迁移 |
| 16 | R3 迭代七：信封查看权限、查看申请与发起人交接 | [`08-r3/R3-ITERATION7-v1.0.md`](08-r3/R3-ITERATION7-v1.0.md) | v1.0 | **已实施并验收** | 仅 owner/auditor 可看全部信封；admin/sender 仅发起/交接受让/获批授权范围；签署完成页禁止直接下载；邮件同意/拒绝链接审批与授权时限；发起人离职由交接受让人审批；公共 API 与评论/模板同步校验；迁移 `0010_envelope_access`；pytest 60 passed，新增 `e2e/access-control.mjs` |
| 17 | R4 范围确认与需求澄清（治理与合规增强） | [`09-r4/R4-SCOPE-AND-REQUIREMENTS-v1.0.md`](09-r4/R4-SCOPE-AND-REQUIREMENTS-v1.0.md) | v1.0 | **已确认** | 15 项编号口径（A1/A2/A5、D1/D2/D3/D5/D6、E1/E2/E4、F1/F3）、默认决策、验收标准与不做项 |
| 18 | R4 迭代一：治理与合规增强 | [`09-r4/R4-ITERATION1-v1.0.md`](09-r4/R4-ITERATION1-v1.0.md) | v1.0 | **已实施并验收** | 权限矩阵、step-up 再认证、成员停用/吊销与所有权转让、最低核验策略、访问验证审计、披露版本化同意、意图确认、独立证据包、留存清理、审计哈希链校验导出、运营报表与合规台账；迁移 `0011_r4_governance`；pytest 69 passed；新增 `e2e/r4-governance.mjs` |
| 19 | R4 迭代二：强再认证、自动留存、外部锚定、自建 CA 与历史回填 | [`09-r4/R4-ITERATION2-v1.0.md`](09-r4/R4-ITERATION2-v1.0.md) | v1.0 | **已实施并验收** | 高风险操作通行密钥强再认证；默认留存 3650 天 + Worker 自动清理；审计链头写入 Object Lock 外部桶并校验；自建 CA 签名证据包（离线脚本验签）；迁移 `0012_r4_followup` 回填 `declined_at`/披露版本；pytest 70 passed，R4_API_OK 16 组，新增虚拟通行密钥 UI E2E |
| 20 | R4 菜单优化：按角色分组、折叠与深链 | [`09-r4/R4-MENU-OPTIMIZATION-v1.0.md`](09-r4/R4-MENU-OPTIMIZATION-v1.0.md) | v1.0 | **已实施并验收** | 五组角色场景菜单（新增企业用户管理：成员管理/角色与权限）；分组折叠/展开与本地持久化、活动分组自动展开、配置 `?tab=` 深链、菜单文案键；新增 `e2e/menu-navigation.mjs`，既有 14 个 E2E 回归通过，pytest 70 passed |
| 21 | R4 缺陷修复：高清屏 PDF 预览缩放/右侧空白 | [`09-r4/R4-HIDPI-PDF-PREVIEW-FIX-v1.0.md`](09-r4/R4-HIDPI-PDF-PREVIEW-FIX-v1.0.md) | v1.0 | **已修复并验收** | 根因：DPR>1 时 canvas 按 dpr 放大但 pdf.js 未传 transform，内容缩至左上 1/4；修复 `PdfCanvas` 传入 `[dpr,0,0,dpr,0,0]`；新增 `e2e/pdf-hidpi.mjs`，DPR 1/2/3 校验通过，既有 16 个 E2E 回归通过，pytest 70 passed |
| 22 | R4 跟进修复：字段校验、合并证书+PDF 数字签名、阅读附件、空标题、交接权限与全量查看/下载审计 | [`09-r4/R4-FOLLOWUP-FIXES-v1.0.md`](09-r4/R4-FOLLOWUP-FIXES-v1.0.md) | v1.0 | **已实施并验收** | 每位签署人签名/审阅/审批字段校验并补更正路径；合并 PDF 追加完成证书并以自建 CA 写入 `/adbe.pkcs7.detached` 数字签名；信封闭读附件（无需签字）；新信封标题不预设、发送必填；交接人仅在发起人离职/停用后生效；信封/文档/附件/产物/证据包/签署全量查看与下载审计（操作者+对象）；迁移 `0013_reading_attachments`，空库 45 表；pytest 74 passed，新增 `e2e/r4-followup.mjs` |
| 23 | R4 修订：签署方签名字段校验口径统一与签署确认去手写化 | [`09-r4/R4-SIGN-FIELD-VALIDATION-FIX-v1.0.md`](09-r4/R4-SIGN-FIELD-VALIDATION-FIX-v1.0.md) | v1.0 | **已实施并验收** | 签字人/审阅人/审批人三类签署方统一要求每人至少 1 个 signature 字段；仅点击「检查并发送」时校验（编辑即清旧提示，无实时校验），发送与更正接口同口径兜底；签署完成不强制手写签名，未手写时自动生成电子签名记录；更新 `field-gate`/`reviewer-signature` E2E；pytest 72 passed，R4_API_OK 16 组 |
| 24 | R4 缺陷修复：信封名称回退为空、字段校验实时复燃 | [`09-r4/R4-BUILDER-BUGFIX-v1.0.md`](09-r4/R4-BUILDER-BUGFIX-v1.0.md) | v1.0 | **已修复并验收** | 修复新建信封二次加载覆盖用户已输标题、保存失败丢 patch 与 /send 兜底；字段校验仅点击触发，结果绑定表单快照签名，编辑即隐藏旧提示、不实时校验；新增浏览器全流程 E2E `e2e/r4-validation-fix.mjs`（含邮箱验证码+不手写签名双签完整流程），既有回归通过 |
| 25 | R4 修订：字段步骤校验复现排查、旧标签页自动刷新与签署方配色 | [`09-r4/R4-FIELD-STEP-COLOR-v1.0.md`](09-r4/R4-FIELD-STEP-COLOR-v1.0.md) | v1.0 | **已实施并验收** | 逐动作复现确认当前构建无实时校验，根因为旧标签页残留旧包；新增入口版本探测自动刷新旧标签页；字段步骤每位签署方专属颜色（图例可点击切换、控件边框/底色/标签/手柄统一着色并显示归属人）；E2E 增加颜色断言；有头 Chrome 实机演示脚本 `e2e/demo-headed.mjs` 通过 |
| 26 | R4 缺陷修复：空标题导致参与方未保存与字段归属 422 | [`09-r4/R4-DRAFT-SAVE-FIX-v1.0.md`](09-r4/R4-DRAFT-SAVE-FIX-v1.0.md) | v1.0 | **已修复并验收** | 参与方保存不再依赖标题完整；放置字段时连同参与方原子保存；字段归属错误文案与“草稿字段校验未通过”区分于签名门槛；新增 `e2e/r4-draft-save-fix.mjs` 覆盖空标题加参与方/放置字段/补标题发送与竞态场景，既有回归与 pytest 72 passed |
| 27 | R4 代码审查修复：高/中优先级缺陷闭环 | [`09-r4/R4-CODE-REVIEW-FIXES-v1.0.md`](09-r4/R4-CODE-REVIEW-FIXES-v1.0.md) | v1.0 | **已修复并验收** | 参与方 PATCH 保留字段 ID/样式/日期格式；完成签署行锁与并发幂等；留存清理后禁止重建产物+再认证审计；无效元信息清理保存队列；PDF 数字签名随机占位符+OpenSSL 真实 CMS 验签；CC 查看审计、更正策略索引、工作区串行锁、自动签名失败显式报错与审计、锁定态、安全自动刷新、重复路由与配置同步测试；新增 `e2e/r4-review-fixes.mjs`，pytest 72 passed/1 skipped，R4_API_OK 16 组，全部 E2E 回归通过 |
| 28 | R4 缺陷修复：DOCX/图片后台转换导致草稿保存 409 版本冲突 | [`09-r4/R4-CONVERSION-VERSION-CONFLICT-FIX-v1.0.md`](09-r4/R4-CONVERSION-VERSION-CONFLICT-FIX-v1.0.md) | v1.0 | **已修复并验收** | 根因：Worker 文档后台转换完成时递增 `env.version`，前端仍持旧版本导致 PATCH 持续 409；修复为转换不再递增版本、轮询无待保存时同步版本、409 显示刷新最新草稿按钮；`r4-draft-save-fix` 新增 DOCX 转换并发 Case C 并通过，`r3-iter2` 回归通过，当前 Chrome 已刷新恢复 |
| 29 | R4 缺陷修复：同一信封多次查看申请的邮件区分与审批链接闭环 | [`09-r4/R4-ACCESS-REQUEST-EMAIL-FIX-v1.0.md`](09-r4/R4-ACCESS-REQUEST-EMAIL-FIX-v1.0.md) | v1.0 | **已修复并验收** | 核查两次申请通知均 sent；修复为每封邮件唯一 `Message-ID`/`Date`/`X-Entity-Ref-ID`、申请邮件主题含申请人姓名（三份配置+DB v246）；新增 `e2e/access-request-emails.mjs` 验证同信封两申请均发信、主题/Message-ID 不同、邮件链接同意与系统内拒绝均成功；`access-control`/`flow` 回归通过 |
| 30 | R4 缺陷修复：设置页敏感操作未弹出再认证密码对话框 | [`09-r4/R4-SETTINGS-STEPUP-DIALOG-FIX-v1.0.md`](09-r4/R4-SETTINGS-STEPUP-DIALOG-FIX-v1.0.md) | v1.0 | **已修复并验收** | 工作区改名、IP 规则增删、存储清理前端调用补齐 `withStepUp`；403 `step_up_required` 弹出密码对话框、再认证后自动重试，取消不报误导错误；新增 `e2e/settings-stepup-fix.mjs`，`r4-governance`/`r4-followup`/`menu-navigation` 回归通过 |
| 31 | 操作手册（v1.0） | [`10-manual/USER-MANUAL-v1.0.md`](10-manual/USER-MANUAL-v1.0.md) | v1.0 | **已发布** | 签署工作流程图（Mermaid）、账号/发起/签署/审阅审批/查看申请/发送后管理/证据校验/模板批量/成员权限/审计留存/配置消息/开发者场景操作步骤、20 条 FAQ；控制台同步 `/app/manual` 侧栏入口，支持打印/另存 PDF |
| 32 | 下一阶段（R5）高价值迭代规划建议 | [`11-roadmap/R5-CANDIDATES-v1.0.md`](11-roadmap/R5-CANDIDATES-v1.0.md) | v1.0 | **待确认范围** | 14 项候选功能矩阵（价值/复杂度/依赖/优先级）、建议 4 批迭代排期（文档智能、模板批量 2.0、签名簿、签署人替换；条件路由/或签会签/面对面、身份核验扩展；生产化/SSO/TSA/LTV；报表/国际化/文件夹等）与关键约束 |
| 33 | UI/UX 趋势调研报告（2026-12-20） | [`12-design/TREND-REPORT-2026-12-20.md`](12-design/TREND-REPORT-2026-12-20.md) | v1.0 | **已完成（调研）** | Dribbble Popular Web Design / Awwwards 当季观察：暖纸张底、编辑感衬线+无衬线、高饱和点睛、Bento 圆角、胶囊控件、深色品牌面板与克制动效；应避免样式与推荐方向 |
| 34 | 前端体验重构 v2「Warm Editorial Studio」 | [`12-design/FRONTEND-REFACTOR-v2.0.md`](12-design/FRONTEND-REFACTOR-v2.0.md) | v1.0 | **已实施并验收** | 回滚点 `rollback/pre-ui-refactor` + `rollback-v0.2.0`；新增 `design-v2.css`、AppShell 快捷 CTA、Dashboard Hero/Bento/快捷入口/去重条、登录分栏纸卡、报表/成员布局修复、手册适配、配置文案键；23 个 E2E + pytest 72 passed/1 skipped；记录公开仓库历史凭据清理与轮换提示 |

归档目录：`docs/99-archive/`（仅存放被替代的历史版本，不删除评审记录）。

## 2. 当前状态与门禁

- **阶段一交付状态（2026-12-20）**：R1、R2 迭代一/二、R3 迭代一至七、R4 迭代一/二及全部跟进修复均已实施并验收；阶段一目标达成。核心基线文档（BRD/PRD/ARCH/FD）已补充 v1.0 当前实现状态；CONFIG 更新至 §18；IMPL 更新至 v2.1；操作手册已发布并加入控制台主菜单；下一阶段候选见 R5 规划文档。
- **运行与验证基线**：8 个 Docker Compose 容器（web/api/worker/db/minio/mail/gotenberg/clamav）；迁移 head `0013_reading_attachments`（空库 45 表）；35 个功能开关、36 个参数、847 条文案、10 种字段、13 个权限点；后端 `pytest` 72 passed / 1 skipped；`r4_api_check.py` `R4_API_OK 16 groups verified`；23 个真实浏览器断言 E2E 脚本 + 1 个有头演示脚本通过（含 `manual.mjs`、`settings-stepup-fix.mjs`、`r4-validation-fix.mjs`、`r4-draft-save-fix.mjs`、`r4-review-fixes.mjs`、`access-request-emails.mjs`）。
- **评审与口径**：v0.1 设计文档作为历史基线保留；凡与当前实现不一致处，以各文档「v1.0 当前实现状态/修订汇总」、迭代记录与操作手册为准。R3 迭代三起 SMTP/阿里云短信密钥独立存于 `integration_settings`（配置中心「消息服务」），不属于公开 `AppConfig`；配置为工作区共享全局配置；自建 CA/证据链不宣称公共信任/持牌 CA/TSA/QES。
- **后续迭代流程**：先更新 CONFIG/IMPL/操作手册与相应基线文档，再改代码；历史版本移入 `docs/99-archive/`（如需要）；每个迭代保持 pytest + API 集成 + Playwright 真实 Chrome E2E 门禁并更新文档索引。

## 3. 评审重点（历史记录）

> 以下为 v0.1 起草时的评审问题与决策记录，保留作历史追踪；当前范围与实现状态以 §2、操作手册与各迭代记录为准。

### 3.1 范围与关键取舍

| 编号 | 事项 | 当前草案结论 |
| --- | --- | --- |
| D-01 | R1 范围 | 不做模板、批量发送、嵌入签署/API、Webhook、DOCX 转换、评论、附件、Witness/Notary/Seal |
| D-02 | 收件人角色 | Signer、CC + **Approver（扩展显式角色）**；Certified Delivery 等放 R2 |
| D-03 | 更正范围 | 仅修改/删除未完成收件人，或新增 CC/无字段 Approver；不改文档/字段、不新增 Signer |
| D-04 | 证据边界 | 自哈希链 + 完成证书 + 校验页；**不宣称** CA/TSA/QES/可靠电子签名资质 |
| D-05 | 默认参数 | 到期 120 天；提醒默认开启（首次 3 天、每 3 天、最多 3 次） |
| D-06 | 完成邮件 | 只发安全下载链接，不直接附 PDF |
| D-07 | 产品名 | 暂定“契印（Qiyin）” |
| D-08 | 技术栈 | React + TypeScript + Vite / Python FastAPI / PostgreSQL / MinIO / Mailpit / Nginx，Docker Compose 六服务 |
| D-09 | 容器与网络 | 前缀 `wkbd10-esign-`、网络 `wkbd10-esign-net`；Web 8080、Mailpit UI 8025、MinIO 9000/9001 仅本机 |
| D-10 | 演示模式 | `DEMO_MODE=true` 才显示演示收件箱（捕获邀请/OTP/完成邮件）；生产强制关闭 |

### 3.2 需要用户拍板的最小问题集

1. 是否接受上述 **D-01 ~ D-10**？如有不同意见请指出编号。
2. 容器名、网络名、端口是否按 **D-09** 执行？
3. 是否同意文档升为 v1.0 后立即按 M1→M5 开始开发？

## 4. 文档维护规则

- 版本命名：`<类型>-v<主>.<次>.md`；主版本用于评审通过/范围冻结，次版本用于修订；旧版本移入 `99-archive/` 并在变更记录注明。
- 修改顺序：需求变更先改 BRD → PRD → ARCH → FD，再改代码；紧急修复可先修复，完成后 24 小时内补齐文档。
- 文档内所有时间线、状态名、字段名以 ARCH/FD 为开发口径；如发现冲突，以最新评审纪要为准并更新所有下游文档。
- 官方来源仅作为调研依据；本产品不复制 DocuSign 商标、素材或代码。

## 5. 评审记录

| 日期 | 评审人 | 结论 | 意见摘要 |
| --- | --- | --- | --- |
| 2026-12-19 | 用户指令 | 按现有方案继续实现，并增加配置驱动要求 | 以 D-01~D-10 默认项为基线实施；配置驱动规格见 CONFIG v1.0；实施差异见 IMPL v1.0 |
