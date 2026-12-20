# 契印（Qiyin）· R3 迭代四：忘记密码（邮箱重置）与邀请新用户设密直加入

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER4-001 |
| 版本 | v1.0 |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一/二/三（均已验收）；`CONFIG-DESIGN-v1.0` §9 |
| 触发反馈 | 接受邀请的新用户无法直接设置密码；登录页缺少「忘记密码」邮箱重置能力 |
| 范围原则 | 仅补齐账号找回与邀请加入体验；不改动既有登录/注册/Passkey/可信浏览器/短信真人验证与签署流程 |

## 1. 需求与落地

| 需求 | 落地结果 |
| --- | --- |
| 登录页提供「忘记密码」入口 | `AuthPage` 登录模式密码框下方显示「忘记密码？」（受 `features.passwordReset` 控制）→ `/forgot-password` |
| 通过邮箱重置密码 | `POST /api/v1/auth/password-reset/request` 生成一次性令牌并发送邮件；`/reset-password?token=…` 打开后校验令牌并设置新密码；成功后撤销全部控制台会话与可信浏览器，旧密码立即失效 |
| 邀请新用户可设置密码 | `/accept-invite?token=…` 未登录状态默认展示「首次加入 · 设置密码」：填写姓名、设置密码、确认密码即可创建账号并直接加入邀请方工作区（不再强制先注册独立工作区）；原「已有账号」登录后接受流程保持 |
| 安全与防滥用 | 令牌仅存 SHA-256 哈希、30 分钟有效（可配 5–120）、一次性使用；同邮箱 60 秒冷却、每用户/小时 5 次、每 IP/小时 20 次静默限流；未知邮箱返回相同响应防枚举；重置邮件通知不挂工作区，管理员无法通过 `/notifications` 读取重置链接；详见 §3 |

## 2. 配置项清单（前端可管理）

| 配置键 | 类型/校验 | 默认 | 说明 |
| --- | --- | --- | --- |
| `features.passwordReset` | bool | `true` | 关闭后登录页隐藏「忘记密码？」，`/auth/password-reset/*` 返回 404 `password_reset_disabled`，找回/重置页显示不可用说明 |
| `params.passwordResetMinutes` | int 5–120 | `30` | 重置链接有效期（分钟）；申请接口返回 `expiresIn = minutes × 60`，前端成功提示与邮件正文使用该值 |

新增文案键（配置中心 → 文案，缺键内置回退）：

- `auth.login.forgot`（忘记密码？）、`auth.login.resetSuccess`（密码已重置，请使用新密码登录。）
- `auth.forgot.eyebrow/title/subtitle/email/emailPlaceholder/invalidEmail/submit/sending/sentTitle/sentBody/backLogin/tooMany`
- `auth.reset.eyebrow/title/subtitle/newPassword/confirmPassword/hint/submit/successTitle/successBody/goLogin/invalidTitle/invalidBody/requestNew/mismatch/weak/checking/unavailableTitle/unavailableBody`
- 邮件模板：`email.password_reset.subject`、`email.password_reset.body`（变量 `{brandName}`、`{recipientName}`、`{minutes}`、`{link}`；后端 `mail.FALLBACK_TEMPLATES["password_reset"]` 同文兜底）

无新增环境变量：邮件复用既有通知队列与 SMTP 生效配置（数据库「消息服务」优先，未启用回退 `SMTP_*`/Mailpit）。

## 3. 数据模型、API 与安全设计

### 3.1 迁移 `0008_password_reset`（幂等）

新建 `password_reset_tokens`：

| 列 | 说明 |
| --- | --- |
| `id` | UUID 主键 |
| `user_id` | FK `users.id` ON DELETE CASCADE，索引 |
| `token_hash` | 原始 32 字节 URL-safe 随机令牌的 SHA-256，唯一索引；明文令牌只出现在重置邮件链接中 |
| `expires_at` / `used_at` | 过期时间与使用时间；确认或重发新令牌时将旧未用令牌置为已用 |
| `request_ip` / `user_agent` / `created_at` | 限流与审计 |

验证：现有库升级至 `0008_password_reset`；空库从头升级 40 张表通过。

### 3.2 认证 API（公开，无需登录）

| 方法 | 路径 | 入参 | 行为 |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/password-reset/request` | `{email}` | 校验邮箱格式；未知邮箱与成功返回完全一致 `{ok:true, expiresIn, cooldownSeconds:60}`；已知用户受 60s 冷却 + 每用户/小时 5 次 + 每 IP/小时 20 次（即使用尽也返回同一成功结构，不泄露账号存在；超限记 `auth.password_reset_throttled` 审计）；生成令牌并入队 `password_reset` 邮件；审计 `auth.password_reset_requested` |
| POST | `/api/v1/auth/password-reset/validate` | `{token}` | 返回 `{valid: boolean}`，不消费令牌；用于重置页打开时预检 |
| POST | `/api/v1/auth/password-reset/confirm` | `{token, new_password}` | 强密码校验（≥10 位且同时含字母与数字，失败 422 `new_password`）；令牌不存在/已用/过期统一 400 `password_reset_invalid`「重置链接无效或已过期，请重新申请」；成功则更新 Argon2 密码哈希、消费全部未用令牌、批量撤销该用户所有活跃 `sessions` 与 `trusted_devices`、写审计 `auth.password_reset_completed`，返回 `{ok:true}` |

重置链接：`{APP_BASE_URL}/reset-password?token={raw}`。重置邮件通过 `queue_email` 入队，`notifications.workspace_id` 故意留空（`""`），因此工作区 Owner/Admin 的 `GET /api/v1/notifications` 无法看到该邮件正文/链接（集成验证 `total=0`，避免管理员读取成员重置链接造成越权）。可信浏览器凭证与所有会话在重置后失效；Passkey 凭证不撤销（设备侧私钥仍在原持有人控制下）。

### 3.3 邀请直加入 API 与页面

- `POST /api/v1/invites/accept-new`（公开；`InviteAcceptNewIn {token, name, password}`）：
  - 校验令牌存在/未撤销/未使用/未过期；密码策略同注册；已存在同邮箱账号返回 409 `invite_account_exists`（提示改用「已有账号」登录后接受）。
  - 通过后创建 `users`（邮箱取自邀请，角色取自邀请）、仅创建目标工作区 `memberships`（**不创建个人工作区**）、标记 `accepted_at`、建立会话并写 Cookie、审计 `invite.accepted(new_user=true)` 与 `auth.registered(via=invite)`，返回 `me_payload`。
- 前端 `InviteAcceptPage`：
  - 未登录且带 token：`role="tablist"` 两个页签「首次加入 · 设置密码」（默认）/「已有账号」。
  - 首次加入表单：姓名、设置密码、确认密码；前端校验弱密码与两次不一致，字段级错误输入即清除；提交成功后直接进入邀请方工作区 `/app`。
  - 已有账号：保留「登录后接受」（带 `next` 返回本邀请页）；登录后已登录视图与原「接受邀请并进入工作区」完全一致（R2 E2E 不受影响）。

## 4. 前端页面

- `/login`：密码框下方右对齐「忘记密码？」链接；从重置页返回 `?reset=1` 时显示绿色成功提示「密码已重置，请使用新密码登录。」
- `/forgot-password`：复用登录页品牌版式（`AuthAside`），输入注册邮箱 → 提交后显示「请查收邮件」与邮箱、有效分钟数；未启用时显示不可用说明。
- `/reset-password?token=…`：挂载时先调用 validate；无效/已用/过期展示「重置链接无效」+「重新申请重置」；有效时输入新密码与确认密码；成功展示「密码已重置」+「前往登录」（跳 `/login?reset=1`）。
- 样式沿用「纸墨 + 朱砂」主题，移动端 390px 无横向溢出（实测 `forgot-password` 页）；截图 92–98。

## 5. 验收结果（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 `pytest -q` | **45 passed**（新增 `is_strong_password` 策略与 `password_reset` 邮件模板兜底断言） |
| API 集成验证（真实 HTTP + DB） | `API_RECOVERY_INVITE_OK`：未知/已知邮箱同形响应；邮件入队并由 Worker 实际投递至开发通道（`status=sent`，主题「【契印】重置你的登录密码」，正文含 30 分钟与链接）；收件箱通知不出现在工作区 `/notifications`；validate 正常/伪造；弱密码 422 路径 `new_password`；错令牌 400；确认成功后旧会话 `/me` 401、令牌复用 400、旧令牌 validate false、旧密码登录 401、新密码登录 200；审计 `auth.password_reset_requested/completed`；邀请直加入：弱密码 422、成功加入仅 1 个工作区且角色 sender、邀请复用 409、已有邮箱 409 `invite_account_exists`、新用户用自设密码登录 200 |
| 新 E2E `node e2e/account-recovery.mjs` | `ACCOUNT_RECOVERY_E2E_OK`：管理员邀请新邮箱 → 新浏览器打开邀请链接设密直加入且无个人工作区 → 退出后从登录页点「忘记密码？」→ 邮件取自 Mailpit → 打开重置链接（含无效链接页校验）→ 两次密码不一致校验 → 重置成功 → 登录页成功提示 → 新密码登录成功、旧密码被拒绝；390px 忘记密码页无溢出；截图 92–98 |
| 回归 E2E | `flow / advanced / mobile-sign / pages / r2 / r2-iter2 / r3 / r3-iter2 / integrations` 全部通过（回归与账号邮件测试期间临时停用数据库 SMTP 回退 Mailpit，避免向 `@example.com` 测试地址真实外发；完成后已恢复 SMTP 启用） |
| 迁移 | 现有库升级到 `0008_password_reset`；空库 `alembic upgrade head` 新建 40 表通过 |

## 6. 已知限制与后续

1. 密码重置邮件依赖可用的邮件通道；开发环境默认 Mailpit（`DEMO_MODE=true` 可在演示收件箱查看），真实送达使用配置中心「消息服务」中已保存的 SMTP。重置链接不会通过 API 返回给申请人。
2. 重置会撤销本系统全部控制台会话与可信浏览器，但不撤销已注册的 Passkey；如设备丢失需在设置页手动撤销 Passkey。
3. 无密码历史/周期强制更换/账号锁定自助解锁；被邀请人如已有账号仍需登录后接受邀请（不会自动合并账号）。
4. 邀请直加入创建的账号不包含个人工作区；后续如需个人工作区，应由用户另行注册或用管理员创建。
5. 限流按用户/令牌表与请求 IP 统计（与现有全局配置一致单库计数，适用于当前单实例部署）。
