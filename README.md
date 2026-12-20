# NeuroSign · 契印（Qiyin）电子签名系统

> **当前版本：v0.2.0**（阶段一交付）· GitHub：`trigoldsun/NeuroSign`
> 以 DocuSign eSignature 核心签署逻辑为蓝本的独立电子签名系统：信封 / 多文档 / 参与方路由 / 字段设计器 / 签署仪式 / 证据哈希链 / 完成证书 / PDF 数字签名 / 独立证据包 / 治理与审计。
> **阶段一已全部实施并验收**：R1、R2 迭代一/二、R3 迭代一至七、R4 迭代一/二及全部跟进修复（完整迭代与修复记录见 [`docs/README.md`](docs/README.md)）。
> 当前基线条目：迁移 head `0013_reading_attachments`（空库 45 张表）、8 个运行容器、35 个功能开关、36 个参数、847 条文案、10 种字段类型、13 个权限点；后端 `pytest` 72 passed / 1 skipped，23 个真实浏览器断言 E2E 脚本全部通过（另有 1 个有头演示脚本）。

## 1. 快速开始

前置：Docker Desktop（本项目在 macOS / arm64 验证）、本机 Chrome（仅 E2E 测试需要）。

```bash
# 在项目根目录
docker compose up -d --build
docker compose ps
```

启动后访问：

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| 控制台 / 签署页 | http://localhost:38080 | 注册后进入工作台；侧栏「账户与设置 → 操作手册」(`/app/manual`)；`/verify` 公开证据校验；`/sign` 签署仪式 |
| Mailpit 邮件捕获 | http://localhost:38025 | 开发环境查看所有发出的邮件 |
| API 文档（Swagger） | http://localhost:38080/api/docs | OpenAPI，经 Nginx 代理 |
| 健康检查 | http://localhost:38080/healthz · `/readyz` | Web 健康检查由 Nginx 代理到 API |

> 本机 8080 端口被其他项目占用，因此 Web 改用 **38080**；Mailpit UI 使用 **38025**；数据库、MinIO、API 均不暴露到宿主机（仅容器内网）。
> 如需修改对外地址（例如局域网访问），复制 `.env.example` 为 `.env`，设置 `APP_BASE_URL`、`SECRET_KEY` 与 SMTP 变量。**生产部署**必须设置 `APP_ENV=production`、强随机 `SECRET_KEY`、`APP_BASE_URL=https://...`、`COOKIE_SECURE=true`、`DEMO_MODE=false`、`SMTP_SECURITY=starttls|ssl`、真实 SMTP 与 `APP_ENC_KEY`（base64 编码 32 字节）；生产启动会按字段校验并拒绝不合规配置。WebAuthn 生产需稳定域名（`WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN` 可选覆盖）。生产 TLS 终止、域名/备案、SPF/DKIM/DMARC、KMS/HSM 属部署与第三方配置，代码仅做校验与接入点。
> 备份：`./scripts/backup.sh`（可用 `BACKUP_ROOT=/path` 指定输出目录），恢复流程见 `scripts/restore.md`；`docker compose exec -T api pytest -q` 运行单测。

停止服务：`docker compose down`（保留卷）；**不要**随意执行 `down -v`，会清空项目数据库与对象存储卷。

### 演示账号（可选）

本地验收生成的示例工作区：`owner8994566@example.com` / `QiyinDemo2026`，内含已完成的双签署《技术服务合作协议》、移动端完成信封及若干流转示例（更正/作废/拒绝/草稿）。也可以直接注册新的工作区，数据互相隔离。

## 2. 功能总览（阶段一已实现）

### 2.1 账号、安全与工作区

- 注册/登录（Argon2id、密码 ≥10 位含字母与数字）、真人验证（自托管算术挑战或阿里云 PNVS 短信验证码，一次性 HMAC 票据）、登录限流与锁定。
- 可信浏览器免密（HttpOnly 设备凭证 Cookie + 浏览器指纹哈希绑定，默认 30 天可撤销；签署环节不豁免访问码/OTP）与 WebAuthn 通行密钥（Passkey）双轨登录；Passkey 同时用于高风险操作强再认证。
- 忘记密码：邮箱一次性重置链接（默认 30 分钟、仅存哈希、防枚举/静默限流、重置后撤销全部会话与可信浏览器、通知不挂工作区）。
- 真实 SMTP 与阿里云号码认证短信可在配置中心「消息服务」管理：AES-256-GCM 加密保存、仅显示「已设置」、可发送测试、关闭时回退环境变量（开发为 Mailpit）；短信验证码用于登录/注册真人验证（尚未用于签署页访问验证）。
- 工作区成员邀请（7 天一次性令牌；新用户可设姓名/密码直接加入邀请方工作区，已有账号登录后接受）、多工作区切换、个人资料/时区/修改密码。
- 成员生命周期：角色修改、停用/恢复/移除（同事务吊销会话、可信浏览器、step-up 令牌、其创建的 API Key 与 Webhook）、所有权转让（强再认证）、最后一位在职所有者保护。
- 配置驱动权限矩阵：13 个权限点 × `admin`/`sender`/`auditor`（`owner` 恒有全部权限），`/auth/me` 派生旧布尔标志与新权限标志；守卫覆盖前后端。角色与权限页（`/app/config?tab=permissions`）。
- IP 黑白名单（IPv4/IPv6/CIDR、deny 优先、白名单模式、封禁自己需确认，仅控制台与 API 生效，签署端不受限）。
- 敏感操作再认证（step-up）：会话绑定短期令牌（默认 10 分钟、仅存 SHA-256），覆盖配置保存/恢复、品牌 Logo、消息服务保存与测试、成员/邀请/角色/停用/恢复/移除、工作区改名、披露发布、IP 规则增删、留存执行、法律保全、API Key/Webhook 管理、产物重试、存储清理、审计导出等；所有权转让、留存执行（含 dry-run）、审计导出要求通行密钥强再认证（密码令牌返回 403 `step_up_strong_required`）。前端 `StepUpProvider.withStepUp` 自动弹窗并重试，取消不报误导错误。
- 披露声明版本化：`PUT /workspace/disclosure` 追加不可变版本；新信封锁定当时版本；同意必须提交匹配 `version_id`，记录 IP/UA/哈希/时间；遗留信封同意时兜底绑定并标记 `disclosure_backfilled`。

### 2.2 信封与文档

- 四步构建器：文档 → 收件人 → 字段 → 检查并发送；自动保存、乐观版本锁、草稿单一标签编辑锁（默认 30 分钟可接管）。
- 新建信封不预设标题（空标题手输，发送必填；主题留空自动建议「请签署《标题》」）；保存失败保留待保存补丁；并发 409 显示刷新最新草稿入口。
- 上传 PDF（规范化、去脚本、旋转页展平、页数/尺寸解析、≤25MB、≤20 份）与 DOCX/PNG/JPG/WEBP（图片本地转换，DOCX 由 Gotenberg LibreOffice 转换；转换中/失败可见并可重试，转换不递增草稿版本）；仅就绪文档可发送/另存模板。
- **阅读附件**：发起人可在草稿阶段添加仅阅读、无需字段与签字的信封级附件（PDF/DOCX/PNG/JPG/WEBP/TXT，默认 ≤10 个、单个 ≤10MB，ClamAV 同步扫描）；签署人可在签署页打开阅读。
- **附件字段**：`attachment` 字段上传后进入隔离，Worker 经 ClamAV 扫描通过后才可用于完成/下载/证书清单；感染或扫描失败拒绝并记录 `recipient.attachment_rejected`。
- 字段设计器：10 种字段（text/email/number/date/dropdown/radio/checkbox/signature/initial/attachment）；拖拽/点击放置、移动、缩放、属性修改、删除；每位签署方专属配色（图例可切换放置对象，控件边框/底色/标签/手柄同色并显示归属人）；日期 10 种格式（默认 `YYYY-MM-DD HH:mm:ss UTC`，按 UTC/签署时区自动生成）；签名样式 `standard`/`detailed`（DocuSign 风格签名章）。
- **统一字段门槛**：每位签署方（签字人/审阅人/审批人）至少 1 个归属本人的 `signature` 字段；仅文本/日期/审批意见不满足；抄送人/需查看方不参与。校验只在点击「检查并发送」时执行一次（编辑隐藏旧提示，不实时校验），后端发送与更正接口同口径兜底。支持无签署人的内部审阅/审批文件。
- 路由引擎：顺序/并行/混合；同序号并行组全部必办完成后推进；CC/需查看不阻塞；支持同一人多角色/多轮次；更正后重新计算轮次。
- 发送校验：标题/主题、文档就绪、参与方、字段门槛、签名字段、最低核验等级（`signerAuthMinLevel`）、有效期/提醒合法性。

### 2.3 签署仪式与参与方

- 参与方角色：`signer` 签署人、`reviewer` 审阅人、`approver` 审批人、`cc` 抄送人、`certified_delivery` 需查看方；前三级为行动角色并阻塞路由。
- 入口一次性链接 → 签署会话；访问验证支持无验证/访问码/邮箱验证码（首选；默认 10 分钟有效、最多尝试、失败与锁定审计；OTP 失败次数跨重发累计）；单标签编辑锁；移动端/桌面端响应式。
- 签署仪式：披露同意（版本/哈希/IP/UA）→ 签署意图确认（`intent_confirmed` + `recipient.intent_recorded`）→ PDF.js 阅读器与字段联动 → 填写/采用签名（绘制/键入/上传）→ 暂存并退出 → 完成二次确认 / 拒绝（原因必填）。
- **不强制手写签名**：签字、审阅、审批均可直接完成确认；未手写签名的签名/首字母字段在完成时按已验证身份与姓名自动生成电子签名记录（`recipient.signature_generated` 事件 + 审计），仍可选手写签名。审阅人点击「确认已审阅」，审批人选择同意/拒绝并填写意见。
- 前序签署预览：后续参与方与抄送/需查看方在文档对应位置只读叠加前序签名与已填内容。
- 完成签署并发保护：信封/参与方行锁 + 完成态幂等，重复点击不产生重复事件/通知/产物任务；自动签名失败显式报错并审计。

### 2.4 发送后管理

- 重发邀请（60 秒限频）、提醒（按配置天数/间隔/次数；手动提醒当前轮次未完成方）。
- 受限更正：仅修改/删除未完成参与方（姓名、邮箱、顺序、验证方式）或新增抄送/无字段审批人/需查看方；禁止改文档、字段、已完成参与方、新增签署人；更正期间暂停签署（30 分钟超时自动取消）、旧链接失效、保存后重发受影响方；修改参与方 PATCH 保留字段 ID/日期格式/签名样式。
- 作废（原因必填、二次确认、终态）；删除草稿（软删）；自动到期作废（原因 `expired`）；终态不可撤销。
- 查看权限控制（`envelopeAccessControl`）：`owner`/`auditor` 全量；`admin`/`sender` 仅见自己发起、交接受让或获批临时授权的信封；列表、工作台、详情、文档/附件/产物下载、评论、另存模板、公共 API 统一执行；写操作校验管理权。
- 查看申请：签署完成页/参与列表提交申请（理由 2–500 字）→ 每封申请邮件独立发送（主题含申请人姓名、唯一 `Message-ID`/`Date`/`X-Entity-Ref-ID`，含同意/拒绝链接）→ 审批需登录对应审批人账号 → 同意授予默认 72 小时查看/下载并邮件通知，拒绝可重申请；「查看申请」页显示待我审批/我发起的并可撤回。
- 发起人交接：`handover_user_id` 仅当原发起人不再是工作区在职成员（停用/移除）时生效并接管审批；在职期间仍由发起人审批。
- 全量查看/下载审计：信封/文档/附件/产物/证据包/签署入口/阅读附件/API 访问均写审计并识别操作者与对象；详情页 `envelope.viewed` 同人同信封 60 秒节流。

### 2.5 完成产物、数字签名与证据

- 全部必办完成后 Worker 生成合并 PDF（压平字段与签名覆盖层 + 追加完成证书页）、完成证书 PDF 与证据数据；失败可重试；已按留存清理的信封禁止重建。
- **PDF 数字签名**：使用自建 CA（根 RSA-3072 10 年 + 签名证书 RSA-2048 5 年，私钥 AES-GCM，到期前 30 天可轮换）写入标准 `/adbe.pkcs7.detached` 分离式 CMS 签名，每次签名使用随机 8192 字节占位符，覆盖除签名值外的整个文件字节范围；`verify_pdf_signature` 用 OpenSSL `cms -verify` 真实校验。自建根非公共受信 CA（不宣称公共信任/持牌 CA/QES），根证可在设置页下载导入。
- 独立证据包 ZIP：`manifest.json`、`events.json`、`certificate.pdf`、`combined.pdf`、验证说明、`verify_evidence_package.py`（与仓库脚本字节一致）、`manifest.sig`（RSA-PKCS1v15-SHA256）、`ca-root.pem`、`signer.pem`；支持离线脚本验签（cryptography 优先或 openssl 回退）、`POST /verify/evidence-package` 上传校验、`GET /verify/ca` 根证信息。
- 公开校验 `/verify`（Envelope ID + 证书校验码，不返回 PII/文档内容）；历史旧格式产物可通过详情页「重试生成产物」（需再认证/强再认证）重生成。
- 证据链：每个信封事件 `seq` 连续、RFC 8785 规范化载荷、`prev_hash/hash` 串联；完成时 `evidence.finalized` 封存链头。

### 2.6 模板、批量、评论与需查看

- 模板：草稿详情「另存为模板」、模板库查看/使用/删除、槽位姓名/邮箱/访问码覆盖与文档字段重映射；快照不保存访问码哈希。模板编辑/版本/分类未实现（列入 R5 候选）。
- 批量发送：模板页 CSV（`title`、`slot{n}_name`、`slot{n}_email`、`slot{n}_code`）≤100 行/≤1MB 逐行创建发送，返回成功/失败明细；可下载样例。
- 内部评论：信封详情评论面板（新增/标记已解决/重开/删除；仅成员可见，写审计，不进入签署证据链）。
- 需查看（Certified Delivery）：非阻塞、无字段；打开记录 `recipient.delivery_viewed`（IP/UA/时间），完成后可下载最终副本。

### 2.7 治理、审计、报表与留存

- 审计日志：`audit_logs` 仅追加（数据库触发器禁止 UPDATE/DELETE）并按工作区形成哈希链（BEFORE INSERT 触发器）；API 可校验链完整性、导出 CSV/JSON（强再认证 + `audit.exported` 审计）；页面识别操作者姓名/邮箱与对象标签。
- 外部锚定：`audit_anchors` 链表 + 独立 MinIO 桶 `<bucket>-audit-anchors`（Object Lock / GOVERNANCE 3650 天）；Worker 每 5 分钟或手动写入，校验返回本地链结果与锚定一致性。
- 运营报表：按 UTC 日区间统计创建/完成/拒绝/作废/完成率/拒绝率/平均与中位耗时/每日趋势；合规台账 CSV/JSON 导出（23 列、范围受查看权限约束、含哈希/审计）。
- 留存与法律保全：`retentionDays` 默认 3650（0 关闭）；Worker 每 30 分钟自动清理超期终态信封（单批 100，法律保全排除，保留占位/原状态/事件链/审计，删除文档/签名/附件内容）；手动预览 + 强再认证 + 显式确认执行；法律保全可由有权限者设置/解除并审计。
- 存储与去重：内容寻址对象存储（同字节只存一份）、物理/逻辑占用与去重节省、孤儿对象清理（输入工作区名称 + 再认证 + 审计）。
- 报表/审计/留存页面均按权限矩阵、可见范围、功能开关显示与鉴权。

### 2.8 集成与开发者

- API Key：创建（仅一次展示明文、仅存 SHA-256）/撤销、`X-API-Key`/`Bearer`、`read`/`send` scope、透明前缀 `qk_`；公共 API 按 Key 限流（默认 60 次/分钟，超限 429 + `Retry-After` + 审计）。
- 公共 API：`/public/me`、信封列表/详情/产物下载、从模板创建（可立即发送）、嵌入式签署一次性链接。
- Webhook：创建/撤销/测试、按事件订阅（信封 sent/completed/declined/voided/expired/corrected、参与方 completed 等）、HMAC-SHA256 签名 `X-Qiyin-Signature`、指数退避最多 5 次、投递记录；secret 使用 AES-GCM 加密存库并支持 `APP_ENC_KEY_OLD` 轮换。
- 嵌入式签署：一次性链接建立既有 `/sign` 会话；当前为顶层窗口跳转（非 iframe），保持 `SameSite=Lax` Cookie 与 `X-Frame-Options: DENY`。
- 开发环境 `DEMO_MODE=true` 提供 `/app/demo-inbox` 演示收件箱（按工作区隔离）与 `/api/v1/dev/webhook-sink`。

### 2.9 界面与操作手册

- 五组角色场景导航（签署协作 / 企业用户管理 / 数据与审计 / 系统与集成 / 账户与设置）：按角色排序、可折叠且本地持久化、当前分组自动展开、配置中心标签深链（`?tab=permissions`、`?tab=services`）；移动端复用。
- 高 DPI PDF 预览修复（DPR 1/2/3 一致、无右侧/底部空白）；新版本部署后旧标签页安全自动刷新（存在未保存输入/签署流程/弹窗时不打断）。
- **操作手册**：侧栏「账户与设置 → 操作手册」(`/app/manual`)，含签署工作流程图（SVG）、各类场景操作步骤、20 条 FAQ、目录跳转、打印/另存 PDF、移动端适配；对应文档 [`docs/10-manual/USER-MANUAL-v1.0.md`](docs/10-manual/USER-MANUAL-v1.0.md)。
- **界面体验 v2「Warm Editorial Studio」（2026-12-20 重构）**：暖纸底 + 深墨侧栏 + 朱红/青柠点睛；Fraunces 衬线大标题、胶囊按钮/Tabs/输入框、20+ 圆角卡片与克制微动效；工作台深色 Hero + 浮起 Bento KPI + 4 个快捷入口、侧栏「新建信封」快捷 CTA、登录/注册分栏品牌面板 + 半透明纸卡、报表五列 Bento 与筛选工具条、成员邀请三列表单修复、操作手册横幅与目录适配。重构前基线已打回滚点 `rollback/pre-ui-refactor` 分支与 `rollback-v0.2.0` 标签（commit `06efc21`）；趋势依据与变更见 [`docs/12-design/TREND-REPORT-2026-12-20.md`](docs/12-design/TREND-REPORT-2026-12-20.md)、[`docs/12-design/FRONTEND-REFACTOR-v2.0.md`](docs/12-design/FRONTEND-REFACTOR-v2.0.md)。
- 配置中心标签：功能开关、权限矩阵、参数、消息服务、文案、字段定义、展示规则、数据映射、JSON 预览；支持品牌色/字标/Logo（PNG/WebP ≤256KB）。

## 3. 配置驱动（核心设计）

配置规格详见 [`docs/05-config/CONFIG-DESIGN-v1.0.md`](docs/05-config/CONFIG-DESIGN-v1.0.md)。

- **唯一真源** `config/default-config.json`（与 `frontend/default-config.json`、`frontend/public/default-config.json` 保持字节一致；有测试校验三份同步），构建时复制为前端 `/default-config.json`。
- 顶层键：`features`（35 个开关）、`params`（36 个参数）、`copy`（847 条文案，支持 `{变量}` 插值与邮件模板）、`fieldDefinitions`（10 种字段；`enabled/hidden/order/dateFormat/signatureStyle/validation/options` 等）、`displayRules`（7 条，target 支持 `authMethods/recipientRoles/nav/section`）、`dataMappings`（状态/角色/验证方式/事件标签）、`permissions`（admin/sender/auditor × 13 权限点）。
- 管理入口：配置中心 UI（`/app/config`）与 API：`GET/PUT /api/v1/config/admin`、`POST /api/v1/config/admin/reset`、`GET/PUT /api/v1/config/admin/services`、`POST /api/v1/config/admin/services/smtp/test|sms/test`、`GET /api/v1/config/public`。保存版本 +1、写修订与审计；非法配置 422 不覆盖当前生效版本。
- 敏感集成配置：SMTP 与阿里云 PNVS 短信存 `integration_settings`（AES-256-GCM，AAD 用途隔离），接口只返回 `passwordSet/accessKeySecretSet`，不进入公开配置/版本快照/恢复默认/审计日志。
- 兜底：`/config/public` 异常回退默认配置 → 前端 `/default-config.json` → 内置回退；数据库配置损坏自动回退并告警；`t()` 缺键回退 fallback；缺键不白屏（E2E 已验证）。

## 4. 技术栈与版本（阶段一核验）

| 层 | 选型 | 版本 / 说明 |
| --- | --- | --- |
| 前端 | React + TypeScript + Vite | React 19.3.1、TypeScript 7.1.2、Vite 8.4.4、React Router 7.18.8、TanStack Query 5.108.9、pdfjs-dist 6.5.438、lucide-react 1.94.0 |
| 字体与样式 | Fontsource 自托管 + 原生 CSS 设计系统 | Fraunces Variable、Noto Serif SC Variable、Noto Sans SC Variable；无运行时外网字体请求 |
| 后端 | Python 3.14 + FastAPI + SQLAlchemy 2 async | FastAPI 0.168.3、SQLAlchemy 2.1.10、asyncpg 0.32.0、Pydantic 2.14.4、Uvicorn 0.58.0、Argon2id、fido2 2.3.0、clamd 1.0.2、cryptography 51.0.1 |
| PDF 与签名 | pikepdf 10.18.5 + pypdf 7.4.1 + ReportLab 5.1.3 + Pillow 13.0.0 | 规范化、旋转页展平、覆盖层压平、完成证书、图片转 PDF、自建 CA PKCS#7 数字签名（OpenSSL 验签）、证据包签名；内置文泉驿字体 |
| 转换与扫描 | Gotenberg `gotenberg/gotenberg:9.16.0-libreoffice`；ClamAV `clamav/clamav:1.5.5-debian13-slim` | DOCX→PDF 独立转换；clamd 附件病毒扫描（仅容器网络） |
| 存储/数据库 | PostgreSQL 19（`postgres:19-alpine`）、MinIO `RELEASE.2025-09-07T16-13-09Z` | 关系数据 + 私有对象桶 `qiyin` + Object Lock 审计锚定桶；内容寻址去重 |
| 邮件 | Mailpit（`axllent/mailpit:latest`） | 开发捕获；生产可切真实 SMTP（当前已配置阿里云企业邮箱并测试成功） |
| 反向代理 | Nginx（`nginx:alpine`） | SPA 静态托管 + `/api` 反代 + 安全响应头 + `.mjs/.wasm` MIME 修正；入口/HTML 禁缓存 |
| 测试 | pytest 9.2.0、Playwright 1.66.1（系统 Chrome） | 后端 72 passed / 1 skipped；23 个真实浏览器断言 E2E 脚本 |

## 5. 容器与目录

| 容器 | 镜像/构建 | 端口（宿主机） | 说明 |
| --- | --- | --- | --- |
| `wkbd10-esign-web` | `frontend/Dockerfile` | `127.0.0.1:38080 → 8080` | Nginx 静态站点 + API 代理 |
| `wkbd10-esign-api` | `backend/Dockerfile` | 仅内网 8000 | FastAPI（启动前 Alembic 升级） |
| `wkbd10-esign-worker` | 同一后端镜像，`python -m app.worker` | 无 | 产物生成/证书/PDF 签名、DOCX 转换、附件扫描、Webhook 投递、邮件、提醒、到期、更正超时、留存清理、审计锚定 |
| `wkbd10-esign-db` | `postgres:19-alpine` | 仅内网 5432 | 卷 `wkbd10-esign-pgdata` |
| `wkbd10-esign-minio` | `minio/minio:RELEASE.2025-09-07T16-13-09Z` | 仅内网 9000/9001 | 卷 `wkbd10-esign-minio`（含审计锚定桶 Object Lock） |
| `wkbd10-esign-mail` | `axllent/mailpit:latest` | `127.0.0.1:38025 → 8025` | 开发邮件捕获 |
| `wkbd10-esign-gotenberg` | `gotenberg/gotenberg:9.16.0-libreoffice` | 仅内网 3000 | DOCX → PDF 转换 |
| `wkbd10-esign-clamav` | `clamav/clamav:1.5.5-debian13-slim` | 仅内网 3310 | 附件/阅读附件病毒扫描，卷 `wkbd10-esign-clamdb` |

网络：`wkbd10-esign-net`。

```
config/                 默认配置唯一真源与配置相关文件
backend/app/            FastAPI、模型、配置服务、路由、证据、PDF/数字签名、Worker
backend/migrations/     Alembic 迁移（0001_baseline … 0013_reading_attachments）
backend/tests/          pytest 单元测试与 r4_api_check.py 等集成脚本
frontend/src/           React 应用：config / auth / components / pages（含 ManualPage）/ 设计系统 CSS
frontend/public/pdfjs/  构建时复制的 PDF.js cmap/fonts/wasm 资源
nginx/nginx.conf        反向代理与安全头
e2e/                    Playwright 验收脚本与 PDF/DOCX fixture
scripts/                备份、恢复说明、证据包离线校验脚本
docs/                   业务、产品、架构、功能、配置、实施、迭代记录、操作手册、下一阶段规划
compose.yaml            Docker Compose 编排
```

## 6. 测试与验收

### 6.1 后端单元测试与 API 检查

```bash
docker compose exec -T api python -m pytest -q
docker compose exec -T api python tests/r4_api_check.py
```

- `pytest`：**72 passed, 1 skipped**（skip 为容器内无 frontend 目录时的三份配置同步测试）。覆盖：路由算法、哈希链/篡改/封存；配置校验、默认值、三份副本同步；PDF 解析/旋转页/压平/两种签章/日期/`render_typed_signature`；生产配置守卫、SMTP/PNVS 签名与脱敏、密码重置、邀请直加入；权限矩阵、成员生命周期、step-up 与强再认证、留存资格/清理、报表与台账、证据包与自建 CA 签名/验签、PDF 合并证书与 CMS 签名/篡改、查看权限与交接、访问验证与 OTP 跨重发锁定、自动签名与完成幂等/行锁等。
- `r4_api_check.py`：`R4_API_OK 16 groups verified`。

### 6.2 真实浏览器 E2E（Playwright + 本机 Chrome）

```bash
cd e2e && npm install
# 主链路
node flow.mjs                  # 注册→建信封→字段→发送→顺序双签→产物→公开校验
node advanced.mjs              # 配置中心全链路、可信浏览器、配置兜底、更正/作废/拒绝
node mobile-sign.mjs           # 390px 移动端完整签署
node pages.mjs                 # 存储/审计/成员/设置/演示收件箱/配置页巡检
# 迭代回归
node r2.mjs && node r2-iter2.mjs && node r3.mjs && node r3-iter2.mjs
node integrations.mjs && node account-recovery.mjs
node reviewer-signature.mjs && node field-gate.mjs && node access-control.mjs
node r4-governance.mjs && node r4-review-fixes.mjs
# 近期修复专项
node r4-followup.mjs           # 阅读附件、统一字段校验、合并证书+数字签名、全量审计、交接权限
node r4-validation-fix.mjs     # 空标题/校验快照、免手写签名双签全流程、签署方配色
node r4-draft-save-fix.mjs     # 空标题保存参与方、字段归属 422、DOCX 转换并发 409
node access-request-emails.mjs # 同一信封多次查看申请邮件区分与审批链接
node pdf-hidpi.mjs             # DPR 1/2/3 高清预览
node menu-navigation.mjs       # 分组导航/折叠持久化/深链/移动端
node settings-stepup-fix.mjs   # 工作区/IP 敏感操作再认证弹窗
node manual.mjs                # 操作手册入口、流程图、TOC、FAQ、移动端
node demo-headed.mjs           # 有头 Chrome 实机演示（非断言 E2E）
```

- 全部断言脚本在当前构建实测通过；无未处理页面错误，PDF 产物为合法 `%PDF-`，证据链校验返回 `chain_valid=true`。
- 注意：保存真实 SMTP 配置后，信封相关 E2E 会向测试假地址触发真实外发尝试；回归时请临时关闭「启用自定义 SMTP 配置」（回退 Mailpit）或使用专用测试收件域（测试完成后恢复 `enabled=true`）。
- 截图输出至 `/tmp/qiyin_shots`（本地验收产物，不随仓库分发）。

## 7. 实现说明、边界与已知限制（诚实披露）

1. **可信浏览器与通行密钥**：可信浏览器为 HttpOnly 设备凭证 + 凭证哈希 + 浏览器指纹哈希绑定（30 天可撤销）；WebAuthn Passkey 用于控制台登录、设置页管理与高风险强再认证，不替代签署页访问验证与披露同意。WebAuthn 依赖稳定域名与 HTTPS。
2. **数据库结构**：Alembic 迁移 head `0013_reading_attachments`，空库 45 张表；API 启动前自动 `alembic upgrade head`；历史库无版本号时以 `0001_baseline` `checkfirst` 兼容。
3. **更正范围**：仅修改/删除未完成收件人（姓名、邮箱、顺序、验证方式），或新增抄送/无字段审批人/需查看方；禁止改文档、字段、已完成参与方、新增签署人。其余变更请作废后新建。
4. **字段门槛与签署确认**：每位签署方（签字/审阅/审批）至少 1 个归属本人的 `signature` 字段；签署页不强制手写签名，未手写时自动生成电子签名。此前“审阅/审批只需任意字段”“签署人必须手写”的口径已废弃。
5. **数字签名与证据边界**：PDF 数字签名使用自建 CA（非公共受信 CA），Adobe Reader 需导入根证；证据包 manifest 由同一自建 CA 签名；证据链为系统自哈希链 + 完成证书 + 独立证据包（另支持外部锚定）。**不宣称** 公共信任、持牌 CA、TSA、QES 或“可靠电子签名”资质；生产合规需结合适用法律与持牌 CA/TSA 评估。
6. **未实现 / 后续规划**：iframe 嵌入式签署（当前仅顶层跳转）、SSO/SCIM、自定义角色、条件路由、或签/会签、见证人/公证、机构电子印章、第三方 CA/TSA 与 LTV、短信验证码用于签署页、证件/人脸核验、文档智能字段识别、模板版本化、工作区级独立配置、Redis 共享限流与多实例高可用、国际化、文件夹/全局搜索等。完整优先级与建议排期见 [`docs/11-roadmap/R5-CANDIDATES-v1.0.md`](docs/11-roadmap/R5-CANDIDATES-v1.0.md)。
7. **已知限制**：配置为工作区共享的全局配置；公共 API 限流为单进程内存计数（多实例前需迁移共享存储）；Gotenberg 仅 Office 转换且仅容器网络可达；ClamAV 建议 ≥4GB 内存，扫描引擎不可用时失败拒绝；阅读附件未纳入证据包 manifest（仅审计/详情可见）；已清理留存信封不可重建产物；自建 CA 签名对普通用户默认显示“不受信任”；短信真实送达与验证码登录仍待用本人手机号在配置中心「发送测试短信」或登录页实测。
8. **消息服务**：开发默认 Mailpit；当前已保存真实 SMTP（阿里云企业邮箱）并可发送测试邮件；阿里云号码认证服务（PNVS）配置已保存并切换至具备号码认证权限的 AccessKey，非法手机号返回 `ILLEGAL_MOBILE`（鉴权/权限已通过），真实短信送达待真实手机号实测；官方 SDK 与锁定 `cryptography` 冲突，采用官方 RPC 签名直连。

## 8. 文档索引

完整文档地图见 [`docs/README.md`](docs/README.md)。核心入口：

| 文档 | 路径 |
| --- | --- |
| 操作手册（v1.0，含流程图/场景/FAQ） | [`docs/10-manual/USER-MANUAL-v1.0.md`](docs/10-manual/USER-MANUAL-v1.0.md) |
| 下一阶段（R5）高价值迭代规划建议 | [`docs/11-roadmap/R5-CANDIDATES-v1.0.md`](docs/11-roadmap/R5-CANDIDATES-v1.0.md) |
| UI/UX 趋势调研与前端 v2 重构说明 | [`docs/12-design/TREND-REPORT-2026-12-20.md`](docs/12-design/TREND-REPORT-2026-12-20.md)、[`docs/12-design/FRONTEND-REFACTOR-v2.0.md`](docs/12-design/FRONTEND-REFACTOR-v2.0.md) |
| 配置驱动设计 | [`docs/05-config/CONFIG-DESIGN-v1.0.md`](docs/05-config/CONFIG-DESIGN-v1.0.md) |
| 实施说明（含 v2.1 当前状态） | [`docs/06-implementation/IMPL-NOTES-v1.0.md`](docs/06-implementation/IMPL-NOTES-v1.0.md) |
| 业务需求 / 产品需求 / 架构 / 功能设计（均含 v1.0 当前状态更新） | `docs/01-business/BRD-v0.1.md`、`docs/02-product/PRD-v0.1.md`、`docs/03-architecture/ARCH-v0.1.md`、`docs/04-functional/FD-v0.1.md` |
| R2/R3/R4 迭代规格与验收记录 | `docs/07-plan/*`、`docs/08-r3/*`、`docs/09-r4/*` |
| 文档总索引（含全部修复记录） | [`docs/README.md`](docs/README.md) |
