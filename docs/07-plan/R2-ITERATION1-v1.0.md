# 契印（Qiyin）· R2 迭代一规格（最小生产运行底座 + 协作）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R2-ITER1-001 |
| 版本 | v1.0（用户指令确认推进，范围见下表） |
| 日期 | 2026-12-19 |
| 上游基线 | BRD/PRD/ARCH/FD v0.1、CONFIG v1.0、IMPL v1.0、R1-R2 清单 v1.0 |
| 范围原则 | **先跑再讨论合规管理**：仅落地保障“能部署、能送达、能隔离、能追踪、能恢复”的最低工程项；CA/TSA、eIDAS/QES、等保测评、密评、电子认证许可不阻塞本轮 |
| 验收 | 后端 pytest + 新 API 冒烟 + Playwright 真实 Chrome（邀请、切换工作区、生产配置、错误提示、回归主流程） |

## 1. 本轮范围（已确认执行）

| 编号 | 能力 | 对应 P0/清单项 | 验收标准 |
| --- | --- | --- | --- |
| R2-1 | 生产配置基线与强校验 | 生产部署与密钥基线 | `APP_ENV=production` 时强制校验 `SECRET_KEY`、`APP_BASE_URL=https`、`COOKIE_SECURE=true`、`DEMO_MODE=false`、真实 SMTP，不合规启动失败并给出字段级原因；开发/测试保持兼容 |
| R2-2 | 真实 SMTP 生产化 | 真实 SMTP | 支持 `SMTP_SECURITY`（`none/starttls/ssl`）、`SMTP_USER`、`SMTP_PASSWORD`、超时；通知失败保留错误与状态，成功写 `sent_at`；本地 Mailpit 仍走 `none` |
| R2-3 | Alembic 迁移 | 数据库迁移 | 基线迁移覆盖现有表；R2 增量迁移新增表/列；已有 R1 数据库可无损升级；空库可一次建全；容器启动前执行迁移 |
| R2-4 | 法律保全与备份最小项 | 保留、备份与不可变存储 | 终态信封支持“法律保全”标记/解除（Owner/Admin，审计留痕）；提供数据库 + 对象存储备份/恢复脚本与操作说明；不删除既有证据 |
| R2-5 | 审计错误头与可观测性 | 响应头与日志监控 | 错误响应保留 `Retry-After`、`X-Attempts-Remaining`、`X-Lock-Until`，前端可读取；`/metrics` 暴露基础运行指标；HTTP 访问日志含 request_id/状态/耗时 |
| R2-6 | 成员邀请 | 成员邀请与工作区切换 | Owner/Admin 创建/撤销邀请，邮件模板配置化；注册用户接受后加入工作区；重复成员/过期/撤销/邮箱不匹配有明确错误；全程审计 |
| R2-7 | 工作区切换 | 成员邀请与工作区切换 | 登录用户可列出所属工作区并切换；新会话绑定目标工作区角色；跨工作区数据隔离回归通过 |

## 2. 不在本轮范围

- 模板、批量发送、DOCX 转换、评论、附件字段、嵌入式签署、API Key、Webhook、Certified Delivery：排入 R2 迭代二及之后。
- CA/TSA、PAdES/LTV、eKYC、等保/密评/许可、WORM 对象锁、异地灾备：仅保留架构扩展点与配置边界，后续讨论合规与采购。

## 3. 设计要点

### 3.1 生产配置校验（settings.py）

- 新增环境变量：`APP_ENV`、`SMTP_SECURITY`、`SMTP_USER`、`SMTP_PASSWORD`、`SMTP_TIMEOUT`、`SMTP_STARTTLS`（兼容）。
- `validate_runtime_settings()`：仅当 `APP_ENV=production` 执行；返回问题列表，在 API/Worker 启动时调用并终止；开发环境仅记录警告。
- 判定：`SECRET_KEY` 长度 ≥ 32 且非示例值；`APP_BASE_URL` 以 `https://` 开头；`COOKIE_SECURE=true`；`DEMO_MODE=false`；`SMTP_SECURITY != none` 且 `SMTP_HOST` 非 `mail`/`localhost`。
- `.env.example` 同步生产示例说明。

### 3.2 邮件传输

- `mail.py`：按 `SMTP_SECURITY` 使用 `SMTP`/`SMTP_SSL`；`starttls` 调用 `starttls(context=ssl.create_default_context())`；配置凭据时 `login()`；发送结果抛出异常由 Worker 记录。
- 通知表沿用 `attempts/error/sent_at`；Worker 保留 3 次进程内重试，最终失败置 `failed`，不阻塞其他通知。
- 新增 `GET /api/v1/notifications`（Owner/Admin，工作区分页）用于查看发送状态与错误；演示收件箱逻辑不变。

### 3.3 数据模型增补（Alembic）

| 表/列 | 说明 |
| --- | --- |
| `workspace_invites` | id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at, revoked_at, created_at |
| `envelopes.legal_hold` / `legal_hold_reason` / `legal_hold_set_at` / `legal_hold_set_by` | 法律保全标记 |
| `notifications` | 复用现有字段；涉及 `error/attempts/status` |
| `alembic_version` | Alembic 版本表 |

- `0001_baseline`：基于 `Base.metadata.create_all(checkfirst=True)` 建立当前全部表，兼容已存在 R1 库。
- `0002_r2_iter1`：幂等检查后添加 `workspace_invites` 表与 `envelopes` 法律保全列，兼容新库/旧库。
- Compose 中 API 启动命令先执行 `alembic upgrade head`；Worker 依赖 API 健康。

### 3.4 邀请与工作区切换

- 邀请：`POST /api/v1/invites {email, role}`（角色 owner/admin/sender/auditor，仅 owner 可授予 owner）；`GET /api/v1/invites`；`DELETE /api/v1/invites/{id}`；`POST /api/v1/invites/accept {token}`。
- 令牌：256-bit 随机，DB 存 SHA-256，7 天有效，一次性；接受时要求已登录且当前用户邮箱与邀请邮箱一致（大小写不敏感）。
- 邮件：模板 `member_invite`，链接 `${APP_BASE_URL}/accept-invite?token=...`；文案键 `email.member_invite.subject/body` 可配置，缺键回退内置模板。
- 工作区：`GET /api/v1/me/workspaces`；`POST /api/v1/me/switch-workspace {workspace_id}`：校验成员关系与 IP 规则，签发新会话并撤销旧会话，返回 `me` 结构。
- UI：成员页增加邀请表单、待接受列表（复制邀请链接、撤销）；`/accept-invite` 页面接受后进入新工作区；侧栏工作区名称为下拉切换器（多于一个工作区时显示）。

### 3.5 法律保全、备份与最小合规

- `POST /api/v1/envelopes/{id}/legal-hold {reason}`、`DELETE /api/v1/envelopes/{id}/legal-hold`：仅 Owner/Admin；详情/序列化返回字段；审计 `envelope.legal_hold_set/cleared`。
- 说明：R1/R2 当前无自动删除终态信封的路径；保全标记用于约束后续保留/清理任务，本轮不新增删除逻辑。
- `scripts/backup.sh`：使用 `docker compose exec -T db pg_dump` 与 `docker cp` 导出 MinIO 数据目录，生成带时间戳的备份目录与校验清单；`scripts/restore.md` 记录恢复步骤（默认不自动执行）。
- `/metrics`（API）输出 Prometheus 文本：信封状态计数、排队/失败任务数、失败通知数、用户/工作区数、进程启动时间。API 仍只在内网，经 Nginx 仅暴露 `/healthz`、`/readyz`。

### 3.6 可观测性

- HTTP 中间件记录 `method path status duration_ms request_id`。
- 错误处理器与 `ApiError` 已支持自定义响应头；前端 `ApiError` 解析 `Retry-After`、`X-Attempts-Remaining`、`X-Lock-Until` 并用于锁定文案。

## 4. 验收用例

| 用例 | 步骤 | 期望 |
| --- | --- | --- |
| A1 生产配置守卫 | 以 `APP_ENV=production` + 默认开发密钥启动 | 启动失败，日志列出不合规项；开发模式不受影响 |
| A2 SMTP 安全连接 | 单元测试 mock `smtplib` 验证 starttls/ssl/login 调用 | 调用序列符合配置 |
| A3 迁移 | 空库 `/tmp/qiyin_r2_fresh` 执行 `alembic upgrade head`；现有库启动 | 空库表齐全；现有库新增列/表且数据保留 |
| A4 邀请闭环 | 浏览器 Owner 发邀请 → 新用户注册 → 打开邀请链接接受 → 切换工作区 | 新成员出现在成员列表；切换后只见目标工作区数据 |
| A5 法律保全 | 终态信封设置/解除保全 | 返回字段与审计正确；非管理员 403 |
| A6 错误头 | 错误访问码触发 400/423 | 响应头含剩余次数或 Retry-After；前端显示锁定信息 |
| A7 指标 | 请求 `/metrics` | 返回 200 且包含 `qiyin_envelopes_total` 等指标 |
| A8 回归 | `pytest` + `flow.mjs` + `advanced.mjs` + `mobile-sign.mjs` + `pages.mjs` | 全部通过或差异有记录 |

## 5. 兼容与回滚

- 开发/本地 Compose 默认行为不变（Mailpit、`DEMO_MODE=true`、HTTP）。
- 生产校验仅在 `APP_ENV=production` 触发；可通过修正环境变量回退。
- 数据库迁移只增不删；回滚通过 Alembic downgrade 或备份恢复，不在常规发布中自动执行。
- 本轮不引入外部付费依赖，不进行 CA/TSA/实名核验/短信接入。

---

## 6. 实施与验收记录（2026-12-19）

| 项 | 实现情况 | 验证证据 |
| --- | --- | --- |
| 生产配置守卫 | `settings.py` 增加 `runtime_setting_issues()/assert_runtime_settings()`；API/Worker 启动前校验；开发/测试环境非阻塞 | 以不合规生产环境运行，启动抛出 7 项字段级错误；合规生产环境输出 `PROD_SETTINGS_OK` |
| SMTP 生产化 | 支持 `SMTP_SECURITY=none/starttls/ssl`、`SMTP_USER/PASSWORD`、超时；`smtp.starttls()` 使用系统默认证书校验；通知失败写审计 `notification.failed` | 新增单测覆盖 STARTTLS+AUTH、SSL 无认证；pytest 共 **25 passed** |
| Alembic 迁移 | 新增 `backend/alembic.ini`、`migrations/`（`0001_baseline`、`0002_r2_iter1`）；镜像启动先 `alembic upgrade head` | 现有 R1 库升级到 `0002_r2_iter1`，新增 4 列与 `workspace_invites` 表；空库临时库一次建全（28 表） |
| 法律保全 | 信封新增 `legal_hold` 等 4 列；Owner/Admin 可设置/解除并写审计；详情页显示保全横幅与操作按钮 | API 冒烟通过；`e2e/r2.mjs` 验证界面横幅与解除 |
| 备份 | 新增 `scripts/backup.sh`（pg_dump + MinIO 目录 + SHA256SUMS）与 `scripts/restore.md` | 实跑生成备份（约 764KB），校验清单全部 `OK`；未自动执行恢复 |
| 可观测性 | 新增 `/metrics`（Prometheus 文本：信封状态、任务/通知状态、用户/工作区、uptime）；HTTP 访问日志含方法/路径/状态/耗时/request_id | API 冒烟确认 `qiyin_envelopes_total`、`qiyin_users_total` 等指标 |
| 错误头精度 | 后端保留 `Retry-After`、`X-Attempts-Remaining`、`X-Lock-Until`；前端 `ApiError` 解析并在锁定提示展示分钟数 | 连续输错访问码：前 4 次返回 400 且剩余次数 4→1，第 5 次 423 返回 `Retry-After: 900`；锁定后正确访问码仍被 423 拒绝 |
| 成员邀请 | 新增 `workspace_invites` 表与 `/api/v1/invites` 全套 API；配置化邮件模板；7 天一次性令牌；错误邮箱/撤销/重复成员校验 | API 冒烟覆盖创建、邮箱不匹配 403、接受、撤销后 404；`e2e/r2.mjs` 浏览器覆盖邀请创建与接受 |
| 工作区切换 | 新增 `/api/v1/me/workspaces` 与 `/api/v1/me/switch-workspace`，撤销旧会话、签发新会话；侧栏多工作区下拉 | `e2e/r2.mjs` 浏览器验证：成员加入后可见 2 个工作区，可切回自己空间再切回邀请方空间，角色为发件人 |
| 通知查看 | 新增 `GET /api/v1/notifications`（Owner/Admin，工作区隔离、分页/状态筛选） | API 冒烟通过 |

### 回归结果

- `docker compose exec -T api pytest -q` → **25 passed**。
- `e2e/r2.mjs` → `R2_E2E_OK`（邀请、接受、工作区切换、法律保全 UI）。
- 回归：`flow.mjs` → `FLOW_OK`；`advanced.mjs` → `ADVANCED_OK`；`mobile-sign.mjs` → `MOBILE_SIGN_OK`；`pages.mjs` → `PAGES_OK`。
- 截图走查：成员邀请面板、接受邀请页、切换后工作台、法律保全横幅布局正常，无横向溢出。

### 本轮未做 / 留待后续

- TLS 证书、域名/备案、SPF/DKIM/DMARC、KMS/HSM 属部署与第三方配置，代码仅做校验与接入点；未实际采购。
- WORM 对象锁、数据库 PITR/异地备份、SIEM/Prometheus 服务端与告警规则未接入；仅提供最小脚本/指标端点。
- P1 业务功能（模板、批量、DOCX、嵌入式签署、API Key/Webhook、Certified Delivery、评论、附件、品牌增强、WebAuthn 升级）未开始。
