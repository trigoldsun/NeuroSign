# 契印电子签名系统 · 配置驱动设计说明（CONFIG）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-CONFIG-001 |
| 版本 | v1.1（v1.0 基线 + 阶段一配置总览，2026-12-20） |
| 日期 | 2026-12-20（v1.0：2026-12-19） |
| 状态 | 生效，开发与验收依据 |
| 关联文档 | `docs/README.md`、`PRD-v0.1`、`ARCH-v0.1`、`FD-v0.1` |

## 1. 目标与边界

将下列“会随运营变化”的内容全部收敛到**一份版本化配置**，前端与后端统一读取，页面/组件不硬编码：

| 类别 | 配置键 | 运行时消费者 |
| --- | --- | --- |
| 功能开关 | `features` | 前端导航/按钮/选项、后端接口门禁 |
| 配置参数 | `params` | 品牌、默认到期/提醒、上传限制、验证码/锁定/会话/签名有效期等 |
| 文案内容 | `copy` | 登录/注册、工作台、设计器、签署、空状态、邮件主题与正文、错误提示补充 |
| 字段定义 | `fieldDefinitions` | 字段面板（显隐/排序/名称/默认必填/默认尺寸/默认选项/校验规则/默认只读） |
| 展示规则 | `displayRules` | 角色选项、验证方式选项、侧栏入口、卡片区域等按条件隐藏 |
| 数据映射 | `dataMappings` | 信封状态/收件人状态/角色/验证方式/事件类型的标签、说明、语气 |

**不交给配置的内容**：服务端安全不变量（字段归属、坐标边界、路由完整性、证据链、租户隔离、密钥、RBAC 检查）。配置可以收紧展示与默认值，不能削弱服务端校验。

## 2. 配置入口

| 入口 | 说明 |
| --- | --- |
| 管理界面 | 控制台 → 配置中心 `/app/config`（仅 Owner/Admin）。分组标签：功能开关、参数、文案、字段定义、展示规则、数据映射、JSON 预览 |
| 管理 API | `GET /api/v1/config/admin`（读取当前配置+元信息+参数/开关描述符+默认值）；`PUT /api/v1/config/admin`（整体保存并校验）；`POST /api/v1/config/admin/reset`（恢复默认）；`GET /api/v1/config/revisions`（最近 20 次变更） |
| 公开 API | `GET /api/v1/config/public`（登录页/签署页/控制台启动时拉取；不含管理元数据） |
| 默认文件 | `config/default-config.json`，同时复制为 `frontend/public/default-config.json` 作为静态兜底 |
| 后端代码 | `backend/app/config_service.py`（Pydantic 模型、校验、合并、修订记录） |

保存流程：后端用 Pydantic 严格校验（`extra="forbid"`）→ 通过则版本号 +1、写 `system_configs` 与 `config_revisions`、写 `audit_logs(config.updated)`；失败返回 422 + `errors[{path, message}]`，不改变当前配置。

生效：前端保存成功后刷新配置上下文，立即反映到界面；其他已打开页面在下次路由进入/刷新后生效；后端每次请求读取当前有效配置（带 5 秒进程内缓存，保存时主动失效），无需重启。

## 3. 字段结构定义

### 3.1 顶层

```json
{
  "features": { "<featureKey>": true },
  "params": { "<paramKey>": "value" },
  "copy": { "<copyKey>": "文案，可用 {变量}" },
  "fieldDefinitions": {
    "signature": {
      "label": "签名", "description": "签署人采用的手写签名", "enabled": true, "hidden": false,
      "order": 10, "defaultRequired": true, "defaultReadonly": false,
      "defaultWidth": 0.22, "defaultHeight": 0.07,
      "options": [], "validation": { "maxLength": 0, "pattern": "", "min": null, "max": null }
    }
  },
  "displayRules": [
    { "id": "hide-otp", "target": "authMethods", "when": { "feature": "emailOtp", "equals": false }, "effect": { "hide": ["email_otp"] } }
  ],
  "dataMappings": {
    "envelopeStatus": { "draft": { "label": "草稿", "description": "仅你可见，尚未发送", "tone": "muted" } },
    "recipientStatus": { "sent": { "label": "待处理", "description": "已通知，等待查看", "tone": "indigo" } },
    "roles": { "signer": "签署人", "approver": "审批人", "cc": "抄送人" },
    "authMethods": { "none": "无需验证", "access_code": "访问码", "email_otp": "邮箱验证码" },
    "events": { "envelope.sent": "信封已发送" }
  }
}
```

### 3.2 `features`（全部 bool）

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `pdfUpload` | true | 创建信封与上传入口 |
| `approverRole` | true | 审批人角色选项与服务端发送校验 |
| `accessCode` | true | 访问码验证方式 |
| `emailOtp` | true | 邮箱验证码验证方式 |
| `autoReminders` | true | 默认提醒策略与 Worker 提醒任务 |
| `evidenceVerify` | true | 证据校验页与 `/verify` API |
| `auditLog` | true | 审计日志导航与查询 |
| `storageManagement` | true | 存储页、用量与清理能力 |
| `ipRules` | true | 设置页 IP 黑白名单 |
| `trustedBrowser` | true | 可信浏览器免密登录与设备管理 |
| `humanVerification` | true | 注册/登录真人验证 |
| `smsVerification` | true | 真人验证可切换为阿里云号码认证服务（PNVS）短信验证码（R3 迭代三；同时要求「消息服务」中短信配置已启用且完整） |
| `passwordReset` | true | 登录页「忘记密码」与 `/api/v1/auth/password-reset/*`、`/forgot-password`、`/reset-password` 页面（R3 迭代四） |
| `envelopeAccessControl` | true | 信封查看权限控制（R3 迭代七）：仅 `owner`/`auditor` 可见全部；其余角色仅自己发起、交接受让人或获批授权范围；关闭恢复全员可见 |
| `demoInbox` | true | 演示收件箱（同时要求服务端 `DEMO_MODE=true` 才实际暴露） |
| `templates` | true | 模板与从模板创建（R2 迭代二，关闭后模板接口与导航不可用） |
| `bulkSend` | true | 模板 CSV 批量发送（R2 迭代二） |
| `comments` | true | 信封内部评论（R2 迭代二） |
| `certifiedDelivery` | true | 需查看（送达证明）角色与查看事件（R2 迭代二） |
| `attachments` | true | 附件字段上传/下载/证书清单（R3 迭代一） |
| `apiKeys` | true | 工作区 API Key 与 `/api/v1/public/*` 公共接口（R3 迭代一） |
| `webhooks` | true | Webhook 端点、HMAC 投递与测试（R3 迭代一） |
| `embeddedSigning` | true | 公共 API 创建一次性顶层窗口嵌入签署链接（R3 迭代二） |
| `documentConversion` | true | 允许 DOCX 与图片上传并转换为 PDF（R3 迭代二） |
| `webauthn` | true | 通行密钥 Passkey 注册/登录双轨（R3 迭代二） |
| `attachmentScanning` | true | 附件上传后经 ClamAV 扫描，通过后才可使用（R3 迭代二） |
| `brandLogo` | true | 品牌 Logo 上传与公开读取（R3 迭代二） |

### 3.3 `params`（带范围校验）

| 键 | 类型/范围 | 默认 | 说明 |
| --- | --- | --- | --- |
| `brandName` | string 1–20 | 契印 | 品牌中文名 |
| `brandLatin` | string 1–30 | QIYIN | 品牌拉丁副标 |
| `brandTagline` | string 1–60 | 每一笔签署，都有据可查。 | 品牌标语 |
| `brandAccentColor` | hex `#RRGGBB` | #B53A2D | **主色调**（映射 `--seal`，`--seal-soft` 自动派生） |
| `brandAccentDeep` | hex `#RRGGBB` | #8A2A20 | 主色调深色（映射 `--seal-deep`） |
| `brandSecondaryColor` | hex `#RRGGBB` | #1F3A4D | **次色调**（映射 `--indigo`/`--focus`，`--indigo-soft` 自动派生；R3 迭代二） |
| `brandAuxColor` | hex `#RRGGBB` | #2F6B5E | **辅助色调**（映射 `--teal`，`--teal-soft` 自动派生；R3 迭代二） |
| `brandMark` | string 1–2 | 契 | 印章字（未上传 Logo 时显示） |
| `brandWordmark` | string 0–24 | `""` | 品牌字标，留空回退 `brandName`（R3 迭代二） |
| `brandLogoBlobSha256` | hex64 或空 | `""` | 品牌 Logo 内容哈希（PNG/WebP ≤256KB，禁止 SVG；R3 迭代二） |
| `defaultExpireDays` | int 1–999 | 120 | 发送默认有效天数 |
| `maxUploadMb` | number 1–100 | 25 | 单份文档（PDF/DOCX/图片）上限 |
| `maxDocuments` | int 1–50 | 20 | 单信封文档数上限 |
| `maxAttachmentMb` | int 1–50 | 10 | 单个附件字段上传上限（MB） |
| `conversionTimeoutSeconds` | int 5–300 | 60 | DOCX 转换请求超时（秒，R3 迭代二） |
| `defaultReminderEnabled` | bool | true | 默认自动提醒 |
| `defaultFirstReminderDays` | int 1–999 | 3 | 首次提醒天数（须小于到期天数） |
| `defaultReminderIntervalDays` | int 0–999 | 3 | 提醒间隔；0 表示仅一次 |
| `defaultMaxReminders` | int 1–999 | 3 | 最大提醒次数 |
| `authMaxAttempts` | int 3–10 | 5 | 访问码/OTP 最大尝试 |
| `authLockMinutes` | int 5–60 | 15 | 锁定分钟 |
| `otpTtlMinutes` | int 5–30 | 10 | 邮箱验证码有效期 |
| `passwordResetMinutes` | int 5–120 | 30 | 密码重置链接有效期（分钟，R3 迭代四）；申请接口 `expiresIn` 与邮件正文使用 |
| `accessRequestExpireHours` | int 1–720 | 168 | 查看申请审批链接有效期（小时，R3 迭代七） |
| `accessGrantHours` | int 1–720 | 72 | 查看申请批准后授权查看/下载时长（小时，R3 迭代七） |
| `trustedDeviceDays` | int 1–90 | 30 | 可信浏览器有效期 |
| `signingLockMinutes` | int 5–120 | 30 | 单标签编辑锁 |
| `embeddedSessionMinutes` | int 1–60 | 15 | 嵌入签署一次性链接有效期（分钟，R3 迭代二） |
| `publicApiRateLimitPerMinute` | int 1–600 | 60 | 公共 API 每个 Key 每分钟请求上限（R3 迭代二） |
| `listPageSize` | int 5–100 | 20 | 列表分页大小 |
| `footerNote` | string 0–120 | 电子签署 · 证据留存 | 页脚短句 |

跨字段校验：提醒开启时 `defaultFirstReminderDays < defaultExpireDays`。

### 3.4 `fieldDefinitions`（字段类型定义）

允许的类型限定为：`signature, initial, date, text, email, number, checkbox, radio, dropdown, attachment`。每个类型：

| 属性 | 类型/范围 | 说明 |
| --- | --- | --- |
| `label` | string 1–20 | 字段面板与属性面板显示名 |
| `description` | string 0–80 | 面板提示 |
| `enabled` | bool | false 时不可从面板新增；已存在字段仍可展示与填写 |
| `hidden` | bool | true 时面板隐藏（等同不可新增，但保留配置） |
| `order` | int 1–999 | 面板排序，越小越靠前 |
| `defaultRequired` | bool | 新增字段默认必填；`date/signature/initial` 后端强制必填，不受该项影响 |
| `defaultReadonly` | bool | 新增字段默认只读（`signature/initial/date` 强制不可只读） |
| `defaultWidth` / `defaultHeight` | number 0.02–1 | 新增字段归一化默认尺寸；两者之和上限由放置页约束（≤1） |
| `options` | string[]（0–50，每项 1–60 字，不重复） | `radio/dropdown` 的默认选项；至少 1 项才可新增该类型；`checkbox` 可配一个勾选显示文案（选填） |
| `dateFormat` | string（白名单，R3 迭代五） | `date` 字段新放置时的默认格式；默认 `YYYY-MM-DD HH:mm:ss UTC`（含年/月/日/时/分/秒 UTC），可选 10 种格式 |
| `signatureStyle` | `standard` \| `detailed`（R3 迭代五） | `signature` 字段新放置时的默认外观样式（普通模块 / 详细 Part 11 风格） |
| `validation` | object | `maxLength` int 0–2000（0=不限，text/email/number 默认）；`pattern` string ≤200（空=不校验，仅 text/email 前端提示+后端复用 Python `re` 校验）；`min`/`max` number|null（number 类型范围，min≤max） |

字段定义只影响“新建字段的默认值与面板显隐/排序”；已创建字段保存自身的 `label/required/options/validation` 快照，避免管理员调整配置导致存量信封字段变化。

### 3.5 `displayRules`

规则结构：`{id, target, when, effect}`。

- `target`：`authMethods` | `recipientRoles` | `nav` | `section`。
- `when`：条件对象，支持 `feature`（+`equals` bool）或 `param`（+`equals` 值）或 `status`（+`equals` 字符串）；多条规则按顺序全部评估。
- `effect.hide`：要隐藏的值数组；对 `nav`/`section` 为界面键（如 `storage`、`dashboard.storage`），对选项为目标枚举值（如 `approver`、`email_otp`）。
- 初始默认规则：
  1. `hide-otp`：`emailOtp=false` → 隐藏 `email_otp`
  2. `hide-access-code`：`accessCode=false` → 隐藏 `access_code`
  3. `hide-approver`：`approverRole=false` → 隐藏 `approver`
  4. `hide-storage-nav`：`storageManagement=false` → 隐藏导航 `storage`
  5. `hide-audit-nav`：`auditLog=false` → 隐藏导航 `audit`
  6. `hide-verify-nav`：`evidenceVerify=false` → 隐藏导航 `verify`
- 功能开关在服务端仍独立生效（即使规则被删除，后端门禁仍按 `features` 执行）；展示规则只负责界面层收口。

### 3.6 `dataMappings`

| 键 | 默认键集合 | 每项 |
| --- | --- | --- |
| `envelopeStatus` | `draft, sent, delivered, correcting, completed, declined, voided, expired` | `{label, description, tone}`，tone ∈ `muted/indigo/teal/amber/seal/danger` |
| `recipientStatus` | `pending, sent, viewed, completed, declined, cancelled` | 同上 |
| `roles` | `signer, approver, reviewer, cc, certified_delivery` | 字符串标签（R3 迭代五新增 `reviewer: 审阅人`） |
| `authMethods` | `none, access_code, email_otp` | 字符串标签 |
| `events` | 见默认配置（全部事件类型） | 字符串标签，未命中时前端回退展示原始 `type` |

前端映射函数在缺失键时：状态映射回退到“原始状态名 + muted 语气”，角色/验证方式/事件回退原始 key，绝不抛错。

## 4. 默认配置与兜底

- **默认配置**：`config/default-config.json`（唯一真源，后端启动时读取；前端 `public/default-config.json` 同内容构建时复制）。
- **保存后读取**：数据库 `system_configs.config`（当前生效）。启动时若表为空则写入默认配置版本 1；若数据库内容损坏，接口加载时回退默认并记录告警日志（`config.invalid_fallback`）。
- **公开接口兜底**：`/config/public` 自身异常时返回默认配置 200（不让登录/签署页白屏）；前端 `ConfigProvider` 加载顺序：
  1. 初始化内置最小兜底（品牌名/默认参数/空映射/内置字段标签），保证首屏可渲染；
  2. 请求 `/api/v1/config/public`，`deepMerge(内置兜底, 响应)`；
  3. 请求失败 → 请求 `/default-config.json`，失败 → 保留内置兜底并标记 `degraded=true`（页面顶部不阻断的小提示）。
- **局部缺失**：`deepMerge` 对对象递归、数组整体替换；`getCopy(key, fallback)` 找不到文案返回 `fallback ?? key`；字段定义缺失的类型不出现在面板；非法 `defaultWidth` 被夹到 `[0.02,1]`。
- **管理表单**：数字输入按 schema 显示 min/max；保存前前端本地检查，后端仍全量校验；422 错误按路径定位到对应标签/字段并展示。
- **安全**：`copy` 仅作文本插值，不执行 HTML；React 默认转义；邮件模板变量替换只替换白名单变量并转义 HTML 版本正文。

## 5. 运行时接入清单（组件必须配置驱动）

| 位置 | 接入方式 |
| --- | --- |
| 登录/注册 | `copy['auth.*']`、`features.humanVerification/trustedBrowser`、品牌参数、真人验证题面来自 API |
| 侧栏/路由守卫 | `nav` 展示规则 + `features`；关闭的功能直接不显示入口，直接访问显示不可用说明 |
| 工作台 | `copy['dashboard.*']`、`params.brandTagline`、`section:dashboard.storage` 规则、状态映射 |
| 信封列表/详情 | 状态标签/说明/语气来自 `dataMappings`；事件文案来自 `dataMappings.events`；角色/验证方式标签来自映射 |
| 设计器 | 字段面板来自 `fieldDefinitions`（enabled/hidden/order/label/description/默认尺寸/默认必填/默认只读/默认选项/校验）；新增字段写入这些默认值；收件人角色与验证方式按展示规则过滤；上传上限/数量来自 `params` |
| 签署页 | `copy['sign.*']`、`authMethods` 规则、披露版本来自信封快照、按钮/提示文案配置化 |
| 配置中心 | 依据后端描述符/默认配置动态生成全部表单；保存/重置/历史版本 |
| 校验/页脚 | `copy['verify.*']`、`params.footerNote` |
| 邮件 | 后端用 `copy['email.*.subject'/'body']` 模板 + `{变量}` 渲染 |

## 6. 验收要点

1. 修改 `params.brandName`、登录标题、工作台标题，刷新后全站（含浏览器标题）变化；恢复默认后还原。
2. 关闭 `trustedBrowser`：登录页不再显示可信浏览器入口，后端设备登录接口 404。
3. 在字段定义中隐藏 `checkbox`、调整 `text` 顺序与默认必填/宽度：设计器字段面板顺序与新增字段默认值随之变化；已存在字段不受影响。
4. 在字段定义中修改 `dropdown.options`：新增下拉字段默认带入新选项。
5. 在数据映射中修改 `completed.label` 与颜色语气：信封列表/详情/签署完成页标签随之变化。
6. 删除/置空部分 `copy` 键或损坏配置：页面不白屏，对应文案回退；管理 API 拒绝非法配置并返回路径错误。
7. 修改 `defaultExpireDays` 后新建信封的到期日随之变化；已有信封到期时间不变。
8. `/config/public` 不可用（模拟）时前端仍可通过静态默认配置渲染登录页。

## 7. 变更记录

| 版本 | 日期 | 内容 |
| --- | --- | --- |
| v1.0 | 2026-12-19 | 首版：配置入口、字段结构、默认值、校验、兜底与接入清单 |


## 8. 变更记录（R3 迭代二，2026-12-19）

- `features` 新增 `embeddedSigning`、`documentConversion`、`webauthn`、`attachmentScanning`、`brandLogo`。
- `params` 新增 `brandSecondaryColor`、`brandAuxColor`、`brandWordmark`、`brandLogoBlobSha256`、`embeddedSessionMinutes`、`publicApiRateLimitPerMinute`、`conversionTimeoutSeconds`；`brandAccentColor`/`brandAccentDeep` 语义明确为主色调与主色调深色。
- 参数描述器新增 `type: "color"`（调色板色块 + 十六进制输入）与 `type: "logo"`（上传/更换/移除 + 预览）；「品牌调色板」分组顶部显示实时色卡预览。
- 新增配置接口 `POST /api/v1/config/admin/brand-logo` 与 `GET /api/v1/config/public/brand-logo`；`brandLogoBlobSha256` 保存时校验文件存在。
- 所有新增键均有默认值，旧配置无需迁移即可加载；缺键/非法值行为与既有兜底策略一致。详见 `docs/08-r3/R3-ITERATION2-v1.0.md`。


## 9. 消息服务集成配置（R3 迭代三，2026-12-19）

SMTP 与阿里云号码认证服务（PNVS）短信参数属于**敏感集成配置**，与前文公开的 `AppConfig`（`system_configs`）分离，单独存于 `integration_settings` 表，由配置中心「消息服务」页签管理：

- **为什么分离**：避免密钥进入 `/api/v1/config/public`、配置版本快照和「恢复默认配置」；恢复默认配置不影响已保存的邮件/短信通道。`public_payload.meta.runtime.smsVerification` 仅暴露布尔可用标志。
- **加密与脱敏**：SMTP 密码与阿里云 AccessKey Secret 以 AES-256-GCM 加密存储（`store_crypto`，AAD 用途隔离 `qiyin-smtp-secret-v1` / `qiyin-sms-secret-v1`，主密钥 `APP_ENC_KEY`，支持 `APP_ENC_KEY_OLD` 轮换）。`GET/PUT /api/v1/config/admin/services` 永不返回明文：仅返回 `password: ""` + `passwordSet`、`accessKeySecret: ""` + `accessKeySecretSet`；空值表示保持不变，`clearPassword` / `clearAccessKeySecret` 显式清除。
- **校验与错误路径**：`ServicesUpdateIn`（`extra="forbid"`）校验类型/范围/枚举/邮箱/模板参数 JSON（`code` 必须含 `##code##`）；跨字段必填与密码/启用约束由 `validate_services_requirements` 与 `save_services` 返回 `errors[{path, message}]`（如 `smtp.host`、`smtp.fromAddress`、`smtp.password`、`smtp.security`、`sms.accessKeyId`、`sms.accessKeySecret`、`sms.signName`、`sms.templateCode`）。
- **SMTP 生效优先级**：`integration_settings['smtp']` 存在且 `enabled=true` → 使用数据库配置（`source=database`）；否则回退部署环境变量 `SMTP_*`（`source=environment`，开发即 Mailpit；生产守卫保持原样）。Worker 每批投递前读取生效配置，保存即生效，无需重启。
- **短信生效条件**：`features.humanVerification && features.smsVerification && sms.enabled && 完整配置`；任一不满足则登录/注册页不出现短信方式，新增接口返回 404/409。`GET /api/v1/config/public` 的 `meta.runtime.smsVerification` 为唯一前端判据。
- **新增管理接口**：`GET/PUT /api/v1/config/admin/services`、`POST /api/v1/config/admin/services/smtp/test`、`POST /api/v1/config/admin/services/sms/test`；**新增认证接口**：`POST /api/v1/auth/sms/send`、`POST /api/v1/auth/sms/verify`（核验通过返回既有格式一次性 `human_token`，复用现有注册/登录校验）。
- **文案键**：`auth.human.tab.*`、`auth.human.sms.*`、`config.tabs.services`、`config.services.*`（缺键均有内置回退）。
- 完整规格与验收见 `docs/08-r3/R3-ITERATION3-v1.0.md`。


## 10. 账号找回与邀请直加入（R3 迭代四，2026-12-19）

- `features.passwordReset`（默认 true）：登录页「忘记密码？」入口、`/forgot-password`、`/reset-password` 页面与 `/api/v1/auth/password-reset/request|validate|confirm` 接口；关闭后入口隐藏、接口 404 `password_reset_disabled`。
- `params.passwordResetMinutes`（5–120，默认 30）：重置链接有效期。
- 文案键：`auth.login.forgot`、`auth.login.resetSuccess`、`auth.forgot.*`、`auth.reset.*`、`email.password_reset.subject/body`（缺键均有内置回退）。
- 敏感数据：重置令牌仅存 `password_reset_tokens.token_hash`（SHA-256），明文只在邮件链接；未知邮箱与已知邮箱返回相同响应；每邮箱 60s 冷却、每用户/小时 5 次、每 IP/小时 20 次静默限流；重置邮件通知 `workspace_id=""`，不进入工作区 `/notifications`，避免管理员读取重置链接。
- 邀请直加入：`POST /api/v1/invites/accept-new`（邀请 token + 姓名 + 密码，公开接口）创建受邀邮箱账号并仅加入邀请方工作区，不创建个人工作区；`InviteAcceptPage` 未登录默认显示「首次加入 · 设置密码」表单。
- 详见 `docs/08-r3/R3-ITERATION4-v1.0.md`。


## 11. 审阅人、日期格式、签章样式与前序预览（R3 迭代五，2026-12-19）

- 角色：`dataMappings.roles` 新增 `reviewer: 审阅人`；审阅人为行动角色（可路由、需披露同意与确认审阅，无需签名）；无独立功能开关。配置中心「数据映射 → roles」可直接改标签。
- 字段定义扩展：`fieldDefinitions.date.dateFormat`（默认 `YYYY-MM-DD HH:mm:ss UTC`）与 `fieldDefinitions.signature.signatureStyle`（默认 `standard`），枚举白名单校验；配置中心「字段定义」卡片可编辑。信封字段保存自身 `date_format`/`signature_style` 快照（迁移 `0009_fields_signing`），模板快照与 `/signing/context` 透传。
- 日期格式：`YYYY-MM-DD HH:mm:ss UTC`（默认）、`YYYY年MM月DD日 HH:mm:ss`、`YYYY年MM月DD日`、`YYYY-MM-DD HH:mm:ss`、`YYYY-MM-DD HH:mm`、`YYYY-MM-DD`、`YYYY/MM/DD HH:mm:ss`、`YYYY/MM/DD`、`MM/DD/YYYY`、`DD/MM/YYYY`；含 `UTC` 用 UTC，其余用签署人时区。
- 签名样式：`standard`（`ElectronicSigned by:` + 签名 + 邮箱 + 参考 ID + 蓝色圆角括线）与 `detailed`（盾牌括线 + 签名者名称/邮箱/签名原因/签名时间 + 参考 ID）；签署页与 PDF 同版式。
- 新增文案键：`builder.fields.help/signatureRequired/dateFormat/dateFormatHint/signatureStyle/signatureStyleHint`、`signing.reviewerTitle/reviewerHelp/reviewerFinish/reviewerDoneTitle/reviewerDoneWaiting`（缺键均有回退）。
- 详见 `docs/08-r3/R3-ITERATION5-v1.0.md`。


## 12. 字段步骤按参与方校验与错误文案（R3 迭代六，2026-12-19）

- 校验按参与方角色执行，场景由角色自然区分，无需单独场景开关：
  - `signer`：至少 1 个 `signature` 字段；
  - `reviewer`：至少 1 个归属该审阅人的字段（审阅字段）；
  - `approver`：至少 1 个归属该审批人的字段（审批字段）；
  - `cc` / `certified_delivery`：不要求字段且禁止拥有字段；
  - 信封至少包含 1 位行动参与方（`signer` / `reviewer` / `approver` 任一），**不再要求必须有签署人**。
- 新增/调整文案键（缺键均有内置回退）：
  - `builder.fields.fieldsRequired`：`请先完成每位参与方的字段配置后再继续。`
  - `builder.fields.signerFieldRequired`：`签署人「{name}」缺少签名字段，请至少放置一个签名字段。`
  - `builder.fields.reviewerFieldRequired`：`审阅人「{name}」缺少审阅字段，请至少放置一个字段。`
  - `builder.fields.approverFieldRequired`：`审批人「{name}」缺少审批字段，请至少放置一个字段。`
  - `builder.recipients.emptyDesc`：`至少添加一位签署人、审阅人或审批人，才能发送这份信封。`
  - `builder.fields.noRecipientHelp`：`字段必须归属于某位签署人、审阅人或审批人。`
- 后端 `_validate_for_send` 同步按角色校验字段；更正接口/更正页仅要求保留至少一位行动参与方。
- 详见 `docs/08-r3/R3-ITERATION6-v1.0.md`。


## 13. 信封查看权限、查看申请与发起人交接（R3 迭代七，2026-12-19）

- 功能开关 `features.envelopeAccessControl`（默认 true）；关闭后恢复工作区成员可见全部信封的旧行为（写管理仍按角色）。
- 参数：`params.accessRequestExpireHours`（1–720，默认 168）、`params.accessGrantHours`（1–720，默认 72）。
- 可见性矩阵（开启时）：`owner`/`auditor` 全部可见；`admin`/`sender` 仅 `env.sender_id == 自己`、`env.handover_user_id == 自己` 或存在 `status=approved && revoked_at IS NULL && granted_until > now` 的本人查看申请。列表、工作台统计/最近、详情、文档/附件/产物下载、评论、模板另存、公共 API（按 API Key 创建者身份）统一执行；写操作校验 `can_manage_envelope`。审计员只读。
- 签署会话：`completed` / `completed_waiting` 阶段仅 `certified_delivery` 返回文档与产物；其余角色返回 `artifacts_restricted=true`、文档/产物接口 `403 access_request_required`（页面提示前往控制台申请）。
- 查看申请：`POST /envelopes/{id}/access-requests`、`GET /envelopes/{id}/access`、`GET /me/participating-envelopes`、`GET /access-requests`、`POST /access-requests/{id}/decision|cancel`、`GET/POST /access-requests/review`（`token` 查询/正文）。令牌仅存 SHA-256；审批邮件 `workspace_id=""` 不进入工作区通知/演示收件箱；审批需登录当前审批人（发起人；发起人非工作区成员时为交接受让人）；批准后写入 `granted_until` 并邮件通知申请人，拒绝后可重新申请。
- 交接：`PUT /envelopes/{id}/handover`（所有者或发起人，目标为当前工作区成员且非发起人本人）；信封新增 `handover_user_id/handover_set_by/handover_set_at`；`resolve_approver` 动态解析当前审批人。
- 文案键：`nav.accessRequests`、`envelopes.participating.*`、`envelopes.accessLimited`、`envelopes.request*`、`access.*`、`signing.doneRequestAccess`、`signing.doneGoConsole`、`email.access_request/access_approved/access_rejected.*`（缺键均有内置回退）。
- 迁移：`0010_envelope_access`（新增 3 列与 `envelope_access_requests` 表）。
- 详见 `docs/08-r3/R3-ITERATION7-v1.0.md`。


## 14. R4 治理与合规增强（2026-12-20）

- 新增配置段 `permissions`（`admin`/`sender`/`auditor` → 权限点数组；`owner` 恒拥有全部，不可配置；未知或重复权限点校验拒绝）。13 个权限点：`envelopes.send`、`templates.manage`、`members.manage`、`config.manage`、`integrations.manage`、`developer.manage`、`audit.view`、`audit.export`、`reports.view`、`reports.export`、`storage.view`、`storage.cleanup`、`retention.manage`。默认值与 R3 行为等价；`admin_payload.descriptors.permissions` 提供角色、权限点说明与默认值供配置中心「权限矩阵」页签渲染；`/auth/me.permissions` 由矩阵派生（保留旧布尔键并新增 `manage_templates/manage_integrations/manage_developer/export_audit/view_reports/export_reports/manage_retention/step_up`）。
- 功能开关：`permissionMatrix`、`stepUpAuth`、`identityPolicy`、`retentionPolicy`、`signingIntent`、`evidencePackage`、`reports`（均默认 true；`members` 生命周期与审计链完整性无开关，始终启用）。
- 参数：`stepUpMinutes`（1–60，默认 10）、`signerAuthMinLevel`（0 不限制 / 1 行动参与方禁用 `none` / 2 行动参与方仅允许 `email_otp`，默认 0）、`retentionDays`（0–3650，0 表示不清理，默认 0）。
- 配置中心 UI：保存配置、恢复默认、Logo 上传、消息服务保存/测试、成员邀请/角色/停用/恢复/移除/转让、API Key/Webhook 操作、法律保全、披露声明发布、留存执行、审计导出统一在 `stepUpAuth=true` 时经 `POST /api/v1/auth/step-up` 取得会话绑定短期令牌（`X-Step-Up-Token`，后台仅存 SHA-256）；前端 `StepUpProvider.withStepUp` 自动处理 `403 step_up_required` 弹窗并重试。
- 披露声明：`PUT /api/v1/workspace/disclosure` 追加新版本并切换 active（旧版本保留），新建信封锁定当时版本；已发出信封保持创建时版本，同意必须提交匹配的 `version_id`。
- 文案键：`stepup.*`、`members.suspend*/reactivate/transfer*`、`permissions.*`、`config.tabs.permissions`、`audit.verify/exportCsv/exportJson/chain*/exported`、`retention.*`、`reports.*`、`nav.reports`、`signing.intent.*`、`events.recipient.intent_recorded`（均为可选覆盖，缺键由内置回退）。
- 详见 `docs/09-r4/R4-SCOPE-AND-REQUIREMENTS-v1.0.md` 与 `docs/09-r4/R4-ITERATION1-v1.0.md`。


## 15. R4 迭代二：强再认证、自动留存、外部锚定与自建 CA（2026-12-20）

- `params.retentionDays` 默认值由 0 调整为 **3650**（0–3650；0 表示关闭自动清理）；存量显式 0 保留不覆盖；Worker 每 30 分钟自动清理超期终态信封（每批最多 100），设置页说明 `retention.autoNote`。`features.retentionPolicy` 仍默认 true。
- Step-up 令牌增加等级（`step_up_tokens.level`：`password` / `strong`）；高风险操作（所有权转让、留存执行含 dry-run、审计导出）要求 `strong`：`POST /api/v1/auth/step-up/webauthn/options`（无通行密钥 409 `passkey_not_registered`）+ `/auth/step-up/webauthn/verify`（通行密钥断言后签发 10 分钟强令牌）；密码令牌访问高风险操作返回 `403 step_up_strong_required`；`features.webauthn=false` 时 `403 step_up_strong_unavailable`。其余敏感操作仍接受密码或强令牌。
- 审计外部锚定：`AuditAnchor` 表 + 独立对象锁桶 `<S3_BUCKET>-audit-anchors`（Object Lock / GOVERNANCE，3650 天；不支持时降级并标记 `lock_mode=""`）；`POST /api/v1/audit-logs/anchor`（`audit.export` + 密码 step-up）、`GET /api/v1/audit-logs/anchors`（`audit.view`）、Worker 每 5 分钟自动补锚定；`GET /api/v1/audit-logs/verify` 返回 `anchor` 状态，锚定不一致时 `valid=false` 而 `chain_valid` 保持本地链结果。
- 自建 CA：`ca_keys` 表保存加密根 CA（RSA-3072，10 年）与签名证书（RSA-2048，5 年，到期前 30 天轮换）；证据包新增 `manifest.sig`（RSA-PKCS1v15-SHA256 分离签名）、`ca-root.pem`、`signer.pem`，导出响应头 `X-Package-Signature/X-CA-Root-Fingerprint/X-CA-Self-Built`；公开接口 `GET /api/v1/verify/ca` 与 `/verify/ca/root.pem`；离线脚本优先 cryptography、回退 openssl。均为自建 CA，不宣称公共信任/持牌 CA/QES。
- 历史回填（迁移 `0012_r4_followup`）：`declined_at` 取自 `envelope.declined` 事件；缺失披露版本的信封回填工作区最新披露版本；同意时兜底绑定并记录 `disclosure_backfilled=true`。
- 新增文案键：`stepup.strong*`、`stepup.level*`、`audit.anchor*`、`ca.*`、`retention.autoNote`（均有内置回退）。
- 详见 `docs/09-r4/R4-ITERATION2-v1.0.md`。


## 16. R4 菜单分组与文案（2026-12-20）

- 导航分组不引入新的后端配置段，继续由 `features`、`permissions`、`displayRules(nav)` 驱动可见性；分组标题/顺序在前端 `AppShell.tsx` 定义并按角色选择顺序（owner/admin、sender、auditor）。
- 新增文案键（均可选覆盖，缺省走前端兜底）：`nav.group.signing`=签署协作、`nav.group.enterprise`=企业用户管理、`nav.group.insights`=数据与审计、`nav.group.system`=系统与集成、`nav.group.account`=账户与设置、`nav.membersManage`=成员管理、`nav.rolePermissions`=角色与权限、`nav.messageServices`=消息服务、`nav.demoInbox`=演示收件箱。
- 新增深链：`/app/config?tab=permissions`（角色与权限）、`/app/config?tab=services`（消息服务）；配置中心页签集合与 `features.permissions` 等无新增约束，`displayRules(nav)` 可隐藏键扩展支持 `accessRequests/members/permissions/developers/config/services/settings/demoInbox`。
- 折叠状态存于 `localStorage` 键 `qiyin:nav:collapsed:<workspaceId>:<role>`；默认展开，当前路由所在分组自动展开。
- 详见 `docs/09-r4/R4-MENU-OPTIMIZATION-v1.0.md`。


## 17. R4 跟进：阅读附件、空标题与数字签名（2026-12-20）

- `features.readingAttachments` 默认 true：发起人可在草稿阶段添加仅供签署人阅读、无需字段/签字的信封级附件（PDF/DOCX/PNG/JPG/WEBP/TXT；同步 ClamAV 扫描）。
- `params.maxReadingAttachments`（默认 10，1–50）、`params.maxReadingAttachmentMb`（默认 10，1–50）：阅读附件数量与单附件大小上限。
- 新信封标题不再预设「未命名信封」：`POST /envelopes` 默认 `title=""`，标题为空时 `email_subject=""`；发送校验要求信封名称与邮件主题非空。构建器输入标题时若主题为空自动填充「请签署《标题》」。
- 新增文案键：`builder.reading.title/help/upload/empty/delete`、`signing.reading.title/open/help`、`detail.readingAttachments`。
- PDF 数字签名/证书合并由 Worker 固定执行（自建 CA `ca_keys`）；无新增配置开关；可用产物重试接口强制重生成旧格式合并 PDF。
- 详细范围与验收见 `docs/09-r4/R4-FOLLOWUP-FIXES-v1.0.md`。

## 18. 阶段一收尾配置总览（2026-12-20）

- 当前默认配置 `config/default-config.json` 规模：`features` **35** 项（含 `permissionMatrix`、`stepUpAuth`、`identityPolicy`、`signingIntent`、`evidencePackage`、`retentionPolicy`、`reports`、`readingAttachments`、`envelopeAccessControl`、`auditLog`、`storageManagement`、`templates`、`bulkSend`、`comments`、`certifiedDelivery`、`attachments`、`attachmentScanning`、`apiKeys`、`webhooks`、`embeddedSigning`、`documentConversion`、`webauthn`、`brandLogo`、`smsVerification`、`passwordReset`、`ipRules`、`trustedBrowser`、`humanVerification`、`demoInbox`、`evidenceVerify`、`accessCode`、`emailOtp`、`approverRole`、`autoReminders`、`pdfUpload` 等）；`params` **36** 项；`copy` **847** 键；`fieldDefinitions` **10** 种；`displayRules` **7** 条；`dataMappings`（信封/收件人状态、角色含 `reviewer`、验证方式、事件）；`permissions` 为 `admin`/`sender`/`auditor` 三个角色数组（与 `backend/app/permissions.py` 的 13 个权限点目录一致，`owner` 恒全部）。
- 关键参数默认：`retentionDays=3650`（0 关闭自动清理）、`stepUpMinutes=10`、`signerAuthMinLevel=0`、`accessRequestExpireHours=168`、`accessGrantHours=72`、`maxReadingAttachments=10`、`maxReadingAttachmentMb=10`、`maxAttachmentMb=10`、`maxUploadMb=25`、`maxDocuments=20`、`passwordResetMinutes=30`、`otpTtlMinutes=10`、`signingLockMinutes=30`、`embeddedSessionMinutes=15`、`publicApiRateLimitPerMinute=60`、`split page size/listPageSize` 等；字段定义含 `dateFormat`/`signatureStyle` 默认值与枚举约束。
- 新增配置中心标签「权限矩阵」（`roles × 13 permissions` 勾选，owner 固定全部、不可取消）与「消息服务」（SMTP/阿里云 PNVS，独立 `integration_settings`，AES-GCM 加密、脱敏、测试发送）；配置中心与导航深链：`/app/config?tab=permissions`、`/app/config?tab=services`。
- 文案新增（均可选覆盖，缺省有前端/邮件内置回退）：`nav.manual`（操作手册）、`manual.title`、`manual.subtitle`、`nav.group.*`、`stepup.*`、`permissions.*`、`retention.*`、`reports.*`、`audit.*`、`ca.*`、`access.*`、`readingAttachments` 相关、`builder.fields.fieldsRequired/signer|reviewer|approverFieldRequired`、`signing.reviewerHelp/optionalSign/optionalSignHelp`、`email.access_request.subject`（含申请人姓名模板）等。
- 三份默认配置副本（`config/default-config.json`、`frontend/default-config.json`、`frontend/public/default-config.json`）必须保持内容一致；`backend/tests/test_config.py::test_three_config_copies_stay_in_sync` 校验（容器内无 frontend 目录时跳过）。
- 运行时活动配置存于 `system_configs`（版本号 + `config_revisions` 修订记录 + 审计）；部署/验收时新增文案键已通过管理 API/脚本同步写入活动配置（阶段一收尾时版本约 v249）。配置变更无需改代码；SMTP/短信密钥与活动配置版本快照隔离。
- 配置约束补充：`features`/`params`/`permissions`/`fieldDefinitions` 未知键会被 Pydantic 拒绝；权限点必须来自 13 项目录且不得重复；`defaultFirstReminderDays < defaultExpireDays`；`retentionDays ∈ [0,3650]`；`signerAuthMinLevel ∈ {0,1,2}`；消息服务字段仅接受白名单键（敏感字段单独加密存储）。
