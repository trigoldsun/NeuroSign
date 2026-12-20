# 契印电子签名系统 · 实施说明（IMPL NOTES）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-IMPL-001 |
| 版本 | v1.0（实施完成记录） |
| 日期 | 2026-12-19 |
| 适用基线 | BRD/PRD/ARCH/FD v0.1 + CONFIG-DESIGN v1.0 |
| 说明 | 记录实际实现与早期设计文档之间的差异、运行方式与验收证据；后续迭代以本文件 + 最新配置规格同步 |

## 1. 实施结果

R1 核心闭环已实现、容器化并通过真实 Chrome 浏览器验收：

- 6 容器：`wkbd10-esign-web/api/worker/db/minio/mail`，网络 `wkbd10-esign-net`，卷 `wkbd10-esign-pgdata`、`wkbd10-esign-minio`。
- 配置驱动层：默认配置 `config/default-config.json`；后端 Pydantic 校验；管理 UI + API；前端 `ConfigProvider` 深合并、静态与内置兜底；功能开关、参数、文案（含邮件模板）、字段定义、展示规则、数据映射全部生效。
- 公开校验 `/verify`、完成合并 PDF + 证书 PDF、下载审计、Worker 重试/回收。

## 2. 与早期文档的差异（经用户“继续实现 + 配置驱动”指令纳入基线）

| 项 | 早期文档 | 实际实现 | 原因 |
| --- | --- | --- | --- |
| 宿主机端口 | Web 8080、Mailpit 8025、MinIO 9000/9001 暴露 | Web `127.0.0.1:38080`、Mailpit `127.0.0.1:38025`；其余仅容器内网 | 8080 等端口被本机其他项目占用；减少暴露面 |
| 可信浏览器 | WebAuthn Passkey + 指纹绑定 | HttpOnly 设备凭证 + 指纹哈希绑定（首次密码+真人验证后签发，30 天可撤销） | 降低 R1 复杂度；满足“相同浏览器指纹免密免真人验证”，签署验证不豁免；WebAuthn 列为演进 |
| 数据迁移 | Alembic | SQLAlchemy `create_all` | 加速 R1 本地交付；上线前需补迁移 |
| 成员邀请 | 邀请链接、加入工作区 | 成员列表、角色修改/移除、Owner 保护；未实现邀请/工作区切换 UI | R1 范围收敛，见 README 限制 |
| 配置参数 | 工作区级设置 | 全局系统配置（`system_configs`）+ 信封级草稿覆盖（到期/提醒） | 简化并统一配置中心；工作区仅保留名称 |
| 系统参数 `correct_timeout_minutes` | 配置项 | 固定 30 分钟 | Worker 超时自动取消更正已实现 |
| 验证码/访问码失败锁定 | 按阈值锁定并返回剩余次数 | 已实现；`Retry-After` 头返回，ApiError 未保留自定义响应头，前端显示锁定提示 | 功能可用，提示精度可后续增强 |
| 邮件通知时机 | 完成时入队 | 完成事务只写 `generate_artifacts` 任务；产物就绪后由 Worker 入队完成通知与 CC 最终副本 | 保证下载链接可用 |
| 证书页脚 | `Page X of Y` | `Page N`（单次排版）；合并 PDF 页眉保留 `Page x of y` | ReportLab 单次构建限制 |
| 签名键盘输入 | 3 种后端手写字体 | 前端 Canvas 以衬线斜体渲染键入样式并提交 PNG；服务端统一做图像裁剪/重编码 | 减少字体依赖，证据仍记录 method=typed |
| 上传格式 | 仅 PDF（R1） | 仅 PDF，多余格式拒绝 | 与范围一致 |
| 清理范围 | 过期草稿/终态保留期队列 | 已删除草稿释放引用；清理接口删除无引用孤儿对象；终态证据不自动清 | 安全优先，保留期策略留待后续 |

## 3. 配置规格落地对照

- 公开接口：`GET /api/v1/config/public`；管理：`GET/PUT /api/v1/config/admin`、`POST /api/v1/config/admin/reset`；描述符随 admin 返回。
- `features` 生效点：前后端均校验（如 `pdfUpload=false` 隐藏新建并在创建/上传返回 403；`auditLog/storageManagement/evidenceVerify/ipRules/demoInbox` 接口 404；`accessCode/emailOtp/approverRole/autoReminders` 发送校验与服务端行为；`humanVerification/trustedBrowser` 登录链路）。
- `params` 生效点：`defaultExpireDays/defaultReminder*` 创建草稿默认值；`maxUploadMb/maxDocuments` 上传上限；`authMaxAttempts/authLockMinutes/otpTtlMinutes` 验证策略；`signingLockMinutes` 编辑锁；`trustedDeviceDays` 设备有效期；`brand*`/`footerNote` 品牌展示。
- `fieldDefinitions` 生效点：设计器字段面板、字段新增默认属性/尺寸/校验/选项；已存在字段保存自身快照。
- `displayRules` 生效点：`authMethods`、`recipientRoles`、`nav`、`section`（工作台存储卡片）；后端功能门禁独立生效，不依赖规则。
- `dataMappings` 生效点：信封/收件人状态徽标、角色标签、验证方式标签、事件时间线标签；缺键回退原值。
- `copy` 生效点：页面主要文案与邮件模板；`{变量}` 插值；缺键回退默认；后端邮件模板缺键回退内置模板。
- 兜底验证：拦截 `/api/v1/config/public` 时登录页仍由静态默认配置渲染；非法配置 422 且版本不变；恢复默认后全站还原。

## 4. 验收证据

| 验收 | 脚本/命令 | 结果 |
| --- | --- | --- |
| 后端单测 | `docker compose exec -T api pytest -q` | 20 passed（路由/哈希链/配置/PDF） |
| 主流程 | `node e2e/flow.mjs` | `FLOW_OK`：注册→建信封（2 顺序签署人，访问码/无验证）→5 字段→发送→访问码→同意披露→键入签名→完成等待→第二位绘制签名→完成→合并 PDF（27KB 级、嵌入中文字体）→证书→公开校验通过 |
| 配置/安全扩展 | `node e2e/advanced.mjs` | `ADVANCED_OK`：配置 7 项断言全部通过、非法配置 422、默认恢复、可信浏览器免密、配置接口失败兜底、更正/作废/拒绝、终态不可作废、移动端无横向溢出 |
| 移动端签署 | `node e2e/mobile-sign.mjs` | `MOBILE_SIGN_OK`：390×844 视口完成同意→采用签名→填写→确认→下载，无横向溢出与页面错误 |
| 页面巡检 | `node e2e/pages.mjs` | `PAGES_OK`：存储/审计/成员/设置/演示收件箱/信封列表/配置全部标签可渲染；错误校验码被拒绝并展示错误 |
| 字体修复 | 镜像安装 `fonts-wqy-microhei`，ReportLab 注册 TTF | PDF.js 中中文不再显示方块，合并 PDF/证书中文正常嵌入 |

## 5. 已知限制与后续建议

1. 成员协作：建议 R2 增加邀请/接受邀请与工作区切换（或 SSO），并补充对应 E2E。
2. 迁移：上线前将 `create_all` 替换为 Alembic 初始迁移与 CI 校验。
3. 签名键入体验：可引入自托管手写字体或 SVG 路径，避免依赖用户设备字体差异。
4. 自定义响应头（如 `Retry-After`/`X-Attempts-Remaining`）可在 `ApiError` 中保留，以展示精确剩余等待时间。
5. 真实生产环境：必须设置强随机 `SECRET_KEY`、TLS、`COOKIE_SECURE=true`、关闭 `DEMO_MODE`、独立 SMTP、数据库与对象存储备份、日志与指标采集。
6. 本系统提供证据链与流程，不构成法律意见或 QES/可靠电子签名资质；生产合规需结合适用法律与持牌 CA/TSA 评估。

## 6. 阶段一收尾状态（v2.1，2026-12-20）

阶段一（R1–R4 及全部跟进修复）已全部完成并验收，当前系统状态：

- **数据库**：Alembic head `0013_reading_attachments`（空库 45 表）；启动自动迁移。
- **配置**：35 features / 36 params / 847 copy / 10 fieldDefinitions / 7 displayRules / 13 permissions；三份默认配置同步测试；活动配置版本约 v249。
- **测试**：后端 `pytest` 72 passed / 1 skipped（skip 为容器内无 frontend 目录时的配置同步测试）；`r4_api_check.py` `R4_API_OK 16 groups`；23 个真实浏览器断言 E2E + 1 个有头演示脚本全部通过（含 `manual.mjs`、`settings-stepup-fix.mjs`、`r4-validation-fix.mjs`、`r4-draft-save-fix.mjs`、`r4-review-fixes.mjs`、`access-request-emails.mjs`）。
- **收尾修复补充**（本轮代码审查与用户反馈闭环）：
  - 参与方 PATCH 保留字段 ID、`date_format`、`signature_style`；草稿保存空标题不再阻止参与方/字段保存，字段保存与参与方原子提交；无效元信息清理待保存队列；
  - 完成签署行锁 + 完成态幂等；自动电子签名失败显式 500 并审计；新增 `signing.signature_generated` / `signing.completed` 审计；抄送人查看审计；锁定态下发；更正身份策略索引对齐；
  - 工作区级行锁串行化成员/所有者/披露版本变更；交接受让人校验在职状态；
  - 留存清理后禁止重建产物并需再认证+审计；审计详情查看 60 秒节流；配置三份同步测试；
  - DOCX/图片后台转换不再递增草稿版本（修复持续 409）；409 显示刷新最新草稿入口；转换/保存轮询同步版本；
  - 同一信封多次查看申请每封邮件唯一 `Message-ID`/`Date`/`X-Entity-Ref-ID` 且主题含申请人姓名；
  - 设置页工作区改名、IP 规则增删、存储清理补齐 `withStepUp`，403 `step_up_required` 弹出密码框并自动重试，取消不报误导错误；
  - PDF 数字签名随机 8192B 占位符 + OpenSSL `cms -verify` 真实校验；渲染函数去死代码并自适应中英文字号；
  - 操作手册页面 `/app/manual` 与 `docs/10-manual/USER-MANUAL-v1.0.md`；核心文档全面更新至 v1.0；下一阶段规划 `docs/11-roadmap/R5-CANDIDATES-v1.0.md`。

**仍需在后续阶段/生产前完成**：Redis 共享限流与多实例高可用、per-workspace 配置覆盖、配置草稿/回滚、可观测性增强（Prometheus/Tracing）、备份自动校验/恢复演练、SSO/SCIM/自定义角色、短信/第三方 OTP 接入签署页、第三方 CA/TSA/LTV、文档智能字段识别等（详见 R5 规划）。

## 7. 版本记录

| 版本 | 日期 | 内容 |
| --- | --- | --- |
| v1.0 | 2026-12-19 | 首版实施记录：实现范围、差异、配置落地、验收证据与限制 |
| v1.1（R3 迭代三） | 2026-12-19 | 配置中心新增「消息服务」：SMTP 与阿里云号码认证服务（PNVS）短信配置前端可管理、密钥加密脱敏、测试发送；短信验证码接入真人验证；pytest 44 passed，新增 `e2e/integrations.mjs`；后续经管理 API 将短信 AccessKey 切换为具备号码认证权限的新 Key，非法手机号复测通过鉴权/权限校验（`ILLEGAL_MOBILE`）；详见 `docs/08-r3/R3-ITERATION3-v1.0.md` |
| v1.2（R3 迭代四） | 2026-12-19 | 登录页忘记密码 + 邮箱一次性链接重置密码（`password_reset_tokens`，迁移 `0008_password_reset`，防枚举/静默限流/撤销会话与可信浏览器/重置邮件不进工作区通知）；邀请新用户设置姓名密码直接加入邀请方工作区（`/api/v1/invites/accept-new` + 邀请页表单）；`features.passwordReset`、`params.passwordResetMinutes` 与相关文案/邮件模板；pytest 45 passed，新增 `e2e/account-recovery.mjs`；详见 `docs/08-r3/R3-ITERATION4-v1.0.md` |
| v1.3（R3 迭代五） | 2026-12-19 | 新增审阅人角色 `reviewer`；字段支持拖拽放置/移动/缩放/修改/删除（修复放置后布点模式阻止拖动）、日期 10 种格式（默认完整 UTC）与签名字段样式（standard/detailed），下一步与发送校验签名必填；DocuSign 风格签名章（`ElectronicSigned by:` + 邮箱 + 参考 ID/详细信息），修复 ReportLab `ImageReader` 签名绘制缺失并验证 PDF 可见/文本可提取；签署上下文与 `/prior-signatures` 支持前序签署预览；`FieldDef dateFormat/signatureStyle`、文案键、迁移 `0009_fields_signing`；pytest 51 passed，新增 `e2e/reviewer-signature.mjs`；详见 `docs/08-r3/R3-ITERATION5-v1.0.md` |
| v1.4（R3 迭代六） | 2026-12-19 | 字段步骤下一步按参与方校验字段配置（签署人需签名字段，审阅人/审批人需各自字段）；移除构建器/后端发送/更正中对签署人的强制要求，支持仅审阅、仅审批内部文件发送；新增文案键 `builder.fields.fieldsRequired/signerFieldRequired/reviewerFieldRequired/approverFieldRequired` 并调整空状态/归属提示；pytest 55 passed，更新 `e2e/reviewer-signature.mjs`，新增 `e2e/field-gate.mjs`；无新迁移；详见 `docs/08-r3/R3-ITERATION6-v1.0.md` |
| v1.5（R3 迭代七） | 2026-12-19 | 信封查看权限控制（owner/auditor 全量；admin/sender 仅发起/交接受让/获批授权；评论/模板/公共API/工作台同步）；签署完成页与签署接口禁止直接下载（certified_delivery 除外）；查看申请模型与路由（邮件同意/拒绝链接、令牌哈希、审批需登录审批人、授权时限、撤回、审批工作台）；发起人交接 `handover_user_id` 与详情页设置、离职后由交接受让人审批；配置 `envelopeAccessControl`、`accessRequestExpireHours`、`accessGrantHours` 及 `access.*`/邮件文案；迁移 `0010_envelope_access`（空库 41 表）；pytest 60 passed；API 集成 `ACCESS_API_FLOW_OK`；新增 `e2e/access-control.mjs`，`flow`/`mobile-sign` 适配完成页；12 个既有 E2E 回归通过；详见 `docs/08-r3/R3-ITERATION7-v1.0.md` |
| v1.6（R4 迭代一） | 2026-12-20 | 治理与合规增强 15 项：配置驱动权限矩阵（13 权限点 + `/auth/me` 派生 + 守卫改造）；成员停用/恢复/移除同事务吊销会话/可信浏览器/step-up 令牌/API Key/Webhook 与所有权转让、最后在职所有者保护；敏感操作 step-up（会话绑定 10 分钟令牌、SHA-256、失败审计与限次）；最低核验等级 `signerAuthMinLevel`（发送/更正校验）；访问码/OTP 失败与锁定审计、OTP 跨重发累计；披露声明版本固定、同意 IP/UA/版本哈希与只追加版本；签署意图确认（`intent_confirmed` + `recipient.intent_recorded` 先于完成）；独立证据包 ZIP + 离线脚本 + 公开校验接口；留存预览/清理（保留占位/原状态/事件链/审计，排除法律保全）；`audit_logs` 仅追加触发器与工作区哈希链（回填、校验、CSV/JSON 导出）；运营报表与合规台账 CSV/JSON（可见性范围、口径说明、哈希）；迁移 `0011_r4_governance`（空库 42 表，含 `declined_at`）；pytest 69 passed；`r4_api_check.py` `R4_API_OK`；新增 `e2e/r4-governance.mjs`，13 个既有 E2E 适配后回归通过；已知限制与待确认事项见 `docs/09-r4/R4-ITERATION1-v1.0.md` §5 |
| v1.7（R4 迭代二） | 2026-12-20 | 按用户确认项完善：高风险操作（所有权转让/留存执行/审计导出）升级为通行密钥强再认证（`step_up_tokens.level`，WebAuthn step-up 选项/验证，密码令牌 403 `step_up_strong_required`）；`retentionDays` 默认 3650，Worker 每 30 分钟自动清理超期终态信封（`retention.purged` auto 审计）；审计链头写入独立 MinIO Object Lock 桶（GOVERNANCE 3650 天）+ `audit_anchors` 链表/链式 `prev_anchor_hash`，手动锚定与 Worker 每 5 分钟补锚定，verify 输出锚定状态并可识别坏锚定；自建 CA（根 RSA-3072 + 签名证书 RSA-2048，私钥 AES-GCM 加密）对证据包 manifest 做 RSA-PKCS1v15 签名，包内附证书链，API 与离线脚本（cryptography/openssl 回退）验签，提供 `/verify/ca` 与根证下载，明确非公共信任/非 QES；迁移 `0012_r4_followup`（新表 `audit_anchors`/`ca_keys`、`step_up_tokens.level`、回填 `declined_at` 与缺失披露版本，空库 44 表）；同意对遗留无披露信封兜底绑定并标记 `disclosure_backfilled`；真实终端用户已实测成功；pytest 70 passed；`r4_api_check.py` 扩展至 16 组 `R4_API_OK`；`e2e/r4-governance.mjs` 增加虚拟通行密钥注册/强再认证导出/CA 卡/锚定断言并通过；13 个既有 E2E 回归通过 |
| v1.8（R4 菜单优化） | 2026-12-20 | 按用户类型场景重组侧边导航为五组（签署协作 / 企业用户管理 / 数据与审计 / 系统与集成 / 账户与设置），owner/admin 顺序同上，sender 为签署协作→数据与审计→账户与设置，auditor 为数据与审计→签署协作→账户与设置；补齐「企业用户管理」入口（成员管理、角色与权限→`/app/config?tab=permissions`）与「消息服务」快捷入口（`?tab=services`）；每组支持点击折叠/展开，`aria-expanded`、箭头旋转与动画，状态按工作区+角色持久化 `localStorage`，活动分组自动展开并修正存储；配置中心标签由 URL query 派生并双向同步，活动菜单按 pathname+tab 精确判定；菜单项沿用权限矩阵/功能开关/displayRules 过滤，空分组隐藏；新增文案键并同步三份默认配置；新增 `e2e/menu-navigation.mjs`（owner/sender/auditor 菜单、折叠持久化、深链、移动端）通过，既有 14 个 E2E 回归通过，pytest 70 passed；未改后端逻辑/接口 |
| v1.9（高清屏 PDF 预览修复） | 2026-12-20 | 修复 Retina/DPR>1 下 `PdfCanvas` 内容只显示左上 1/4、右侧底部大片空白及字段覆盖层错位：画布 backing store 按 dpr 放大（上限2）但 `pdfPage.render` 缺少 `transform`；补充 `transform: dpr!==1 ? [dpr,0,0,dpr,0,0] : undefined`，DPR=1 行为不变；影响构建器文档/字段预览、信封详情预览、签署页全部 `PdfCanvas`；新增 `e2e/pdf-hidpi.mjs`（DPR 1/2/3 归一化内容 bbox 一致、画布尺寸校验，`PDF_HIDPI_E2E_OK`）；既有 16 个 E2E 回归全部通过，pytest 70 passed；排查草稿已清理；未改后端/转换/规范化逻辑 |
| v2.0（R4 跟进修复） | 2026-12-20 | 5 项修复/需求+全量审计：每位签署人至少一个签名字段校验（前端/发送/更正路径；多签署人 E2E+后端 422）；完成合并 PDF 追加完成证书页并以自建 CA 生成 `/adbe.pkcs7.detached` 分离式 CMS 数字签名（`pdf_signing.py`，8192B 占位+ByteRange+PKCS7，`openssl cms -verify` 通过；旧合并 PDF 可自动识别重生成，用户工作区 5 个完成信封已重生成）；发起人「阅读附件」新表 `envelope_reading_attachments`（迁移 `0013_reading_attachments`，空库 45 表）、配置 `readingAttachments`/`maxReadingAttachments`/`maxReadingAttachmentMb`、草案上传/删除/详情、签署上下文与顶层打开、ClamAV 同步扫描、留存清理；新建信封不预设标题（空标题手输+发送必填+主题自动填充）；查看权限修正交接人仅在发起人离职/停用后生效（`sender_is_active`/`manage_allowed`/可见性子查询），在职期间签署人+交接人仍 403 须申请；全量查看/下载审计（信封/文档/附件/产物/证据包/签署入口/签署文档/阅读附件/API）并补全审计 API/页面操作者姓名+邮箱与对象标识；pytest 74 passed；`r4_api_check.py` 通过；新增 `e2e/r4-followup.mjs` `R4_FOLLOWUP_E2E_OK`，既有 16 个 E2E 全部回归通过；SMTP `enabled=true` |
| v2.1（阶段一收尾） | 2026-12-20 | 代码审查高/中优先级修复与收尾：参与方 PATCH 保留字段元数据、完成签署行锁幂等、留存清理后禁重建、无效元信息保存队列、随机占位符+OpenSSL 真实验签、CC 查看、工作区串行锁、自动签名失败显式报错与审计、锁定态、安全自动刷新、重复路由清理、三份配置同步测试；修复 DOCX 转换递增版本导致持续 409；查看申请邮件唯一 Message-ID/主题含申请人；设置页敏感操作补齐再认证弹窗；新增操作手册页 `/app/manual` 与 `docs/10-manual/USER-MANUAL-v1.0.md`，全面更新 README/核心文档，新增 R5 规划 `docs/11-roadmap/R5-CANDIDATES-v1.0.md`；pytest 72 passed/1 skipped，23 个断言 E2E + demo-headed 通过 |
