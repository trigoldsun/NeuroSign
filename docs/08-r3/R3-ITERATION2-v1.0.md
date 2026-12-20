# 契印（Qiyin）· R3 迭代二规格、配置变更与验收记录

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER2-001 |
| 版本 | v1.0（推荐方案已由用户确认并实施） |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一（均已验收）；`docs/08-r3/R3-SCOPE-AND-ITERATION1-v1.0.md` Q-R3-1~Q-R3-6 |
| 范围原则 | 仅实施已确认的 6 项推荐方案及品牌调色板增强；不新增 CA/TSA、eKYC、等保、密评等合规采购项；不改变既有签署、路由、证据链与配置驱动兼容性 |

## 1. 已确认的 6 项推荐方案与本轮落地

| 编号 | 确认方案 | 本轮实现结果 |
| --- | --- | --- |
| Q-R3-1 嵌入式签署 | 顶层窗口/弹窗的一次性嵌入会话，不做 iframe | 公共 API 创建一次性嵌入链接；`GET /api/v1/signing/embed/{token}` 首次消费后建立既有 `/sign` 会话；重复使用跳转 `/sign?error=invalid`；不改 Cookie `SameSite=Lax`、不改 nginx CSP/`X-Frame-Options: DENY` |
| Q-R3-2 DOCX/图片转 PDF | 图片本地 Pillow 转换；DOCX 走独立 Gotenberg 容器 | 上传支持 PDF/DOCX/PNG/JPG/WEBP；图片同步转换，DOCX 入队 `convert_document` 由 Gotenberg `POST /forms/libreoffice/convert` 转换；超时/失败可重试；源文件保留内容寻址哈希并写入审计/参考 |
| Q-R3-3 WebAuthn Passkey | 双轨渐进：保留密码与可信浏览器，Passkey 作为可选登录升级 | 新增 `webauthn_credentials`/`webauthn_challenges`；支持注册、登录、列表、撤销；不替代签署访问码/OTP 与披露同意；RP ID/Origin 取 `APP_BASE_URL` 并支持 `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN` 覆盖；拒绝跨源 iframe 响应 |
| Q-R3-4 品牌增强 | 色彩 + 印章字 + Logo 上传（PNG/WebP ≤256KB）+ 文本字标；不做 SVG、自定义域名、发信域 | 新增 4+1 个调色板参数与 2 个标识参数；PNG/WebP 魔数 + Pillow 校验，禁用 SVG；Logo 存对象存储并以 ETag 公开读取；前端运行时映射 CSS 变量与品牌位 |
| Q-R3-5 生产加固 | API 限流 + Webhook secret 加密存储（上线门槛） | 公共 API 按 Key 每分钟计数，超限 429 + `Retry-After` + 审计 `api_key.rate_limited`；Webhook secret 以 AES-GCM 加密存 `secret_enc`，历史明文启动时自动迁移；支持 `APP_ENC_KEY_OLD` 轮换；生产启动强制校验 `APP_ENC_KEY` |
| Q-R3-6 附件策略 | 保持白名单+魔数+大小限制；对外开放前增加 ClamAV 异步扫描 | 新增 ClamAV 容器；上传先入隔离状态 `pending`，Worker 扫描通过后才出现在签署上下文、可下载、可完成；感染或扫描失败拒绝并写 `recipient.attachment_rejected`；完成时拦截未扫描/未通过附件；证书仅列 clean 附件 |

## 2. 需要修改的配置项（明确清单）

### 2.1 功能开关（`features`，全部默认 `true`）

| 配置键 | 类型 | 默认 | 作用范围 | 最终效果 |
| --- | --- | --- | --- | --- |
| `embeddedSigning` | bool | `true` | 公共 API 嵌入会话创建、`/api/v1/signing/embed/*` 入口 | 关闭后创建接口返回 404、嵌入入口跳转失效；不影响邮件签署链接 |
| `documentConversion` | bool | `true` | 文档上传（DOCX/PNG/JPG/WEBP）、转换任务、重试接口、设计器上传 Accept 与提示文案 | 关闭后仅允许 PDF；已有转换任务不再受理 |
| `webauthn` | bool | `true` | 通行密钥 API、设置页通行密钥卡片、登录页通行密钥按钮 | 关闭后 API 404、入口隐藏；密码与可信浏览器不受影响 |
| `attachmentScanning` | bool | `true` | 附件上传 → 队列 → Worker 扫描链路 | 关闭后上传直接标记 `clean` 并按原流程写事件（兼容旧行为，供内部调试；对外发布应保持开启） |
| `brandLogo` | bool | `true` | 配置中心 Logo 上传接口与字段 | 关闭后上传 404；已存在 Logo 仍按配置展示，移除后回退印章 SVG |

### 2.2 参数（`params`）

| 配置键 | 类型/校验 | 默认 | 与旧版关系 | 最终效果 |
| --- | --- | --- | --- | --- |
| `brandAccentColor` | hex `#RRGGBB` | `#B53A2D` | 原键，语义明确为「主色调」 | 写入 `--seal`；`--seal-soft` 自动由主色与纸张底色混合派生 |
| `brandAccentDeep` | hex `#RRGGBB` | `#8A2A20` | 原键，语义为「主色调深色」 | 写入 `--seal-deep`；按钮 hover、印章深色态 |
| `brandSecondaryColor` | hex `#RRGGBB` | `#1F3A4D` | **新增** | 写入 `--indigo`、`--focus`；`--indigo-soft` 自动派生；影响链接按钮、选中态、焦点环、部分状态色 |
| `brandAuxColor` | hex `#RRGGBB` | `#2F6B5E` | **新增** | 写入 `--teal`；`--teal-soft` 自动派生；影响辅助状态、已解决/通用水印色 |
| `brandMark` | string 1–2 | `契` | 原键 | 未上传 Logo 时作为印章 SVG 字符 |
| `brandWordmark` | string 0–24，可为空 | `""` | **新增** | 为空回退 `brandName`；非空时替换侧栏/登录/签署页/校验页品牌字标 |
| `brandLogoBlobSha256` | `^(?:[0-9a-f]{64})?$` | `""` | **新增** | 指向 `blobs` 中 Logo；保存时校验文件存在；为空回退印章 SVG；公开读取带 ETag |
| `embeddedSessionMinutes` | int 1–60 | `15` | **新增** | 嵌入签署一次性链接有效期；请求可传更短 `expires_minutes` 覆盖 |
| `publicApiRateLimitPerMinute` | int 1–600 | `60` | **新增** | 每个 API Key 固定分钟窗口最大请求数；超限 429 + `Retry-After` + 审计 |
| `conversionTimeoutSeconds` | int 5–300 | `60` | **新增** | Worker 调用 Gotenberg 的请求超时；超时进入任务重试/失败重试流程 |

### 2.3 配置描述器与文案（配置中心可用）

- 参数描述器新增渲染类型：`color`（原生调色板色块 + `#RRGGBB` 文本框）与 `logo`（上传/更换/移除 + 预览）；`品牌调色板` 分组顶部展示 4 色实时预览芯片。
- 新增描述器键：`brandSecondaryColor`、`brandAuxColor`、`brandWordmark`、`brandLogoBlobSha256`、`embeddedSessionMinutes`、`publicApiRateLimitPerMinute`、`conversionTimeoutSeconds`，以及 5 个功能开关描述器。
- 新增文案键（缺键均回退内置文案）：`settings.passkeysTitle/passkeysHelp/passkeyRegister/passkeyEmpty/passkeyRegistered/passkeyRevoked/passkeyUnsupported`、`auth.passkey.button/auth.passkey.or/auth.passkey.failed`、`signing.attachmentScanning/attachmentRejected/attachmentScanFailed`、`builder.conversionPending/conversionFailed/conversionRetry/conversionFormats`、`config.logo.upload/replace/remove/hint`、`config.palette.preview/primary/secondary/auxiliary`。
- 同步更新文案默认值：`builder.docs.drop`、`builder.docs.help` 支持新格式说明。
- 兼容性：旧配置 JSON 不做迁移即可加载（`deep_merge` 注入新键默认值）；已有调色板旧键 `brandAccentColor/brandAccentDeep` 保持原名与原默认。

### 2.4 环境变量（部署配置）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `GOTENBERG_URL` | `http://convert:3000` | 内部转换服务地址（不暴露宿主机端口） |
| `GOTENBERG_TIMEOUT` | `60` | 兜底超时（Worker 优先用 `conversionTimeoutSeconds`） |
| `CLAMAV_HOST` / `CLAMAV_PORT` / `CLAMAV_TIMEOUT` | `antivirus` / `3310` / `30` | 内部 clamd 地址与超时 |
| `APP_ENC_KEY` | 空（开发派生） | **生产必填**，base64 编码 32 字节密钥；用于 Webhook secret AES-GCM 加密 |
| `APP_ENC_KEY_OLD` | 空 | 密钥轮换过渡期旧密钥；API 启动时使用新密钥重加密全部 Webhook secret 后回写 |
| `WEBAUTHN_RP_ID` / `WEBAUTHN_ORIGIN` | 取 `APP_BASE_URL` 主机/Origin | 反向代理或独立域名时显式指定；RP ID 必须是稳定域名 |

## 3. 数据模型、API 与界面变更

- 迁移 `0006_r3_iter2`（幂等）：`envelope_documents` 新增 `source_blob_sha256/source_filename/source_mime/conversion_status/conversion_error`；`envelope_attachments` 新增 `scan_status/scan_detail/scanned_at`（旧附件回填 `clean` 保持可用）；`webhook_endpoints` 新增 `secret_enc`；新建 `webauthn_credentials`、`webauthn_challenges`、`embedded_sessions`。已验收现有库升级与空库建表（37 张表）。
- 新增/变更接口：
  - 文档：`POST /api/v1/envelopes/{id}/documents` 支持 PDF/DOCX/PNG/JPG/WEBP；新增 `POST /api/v1/envelopes/{id}/documents/{doc_id}/retry-conversion`。
  - 嵌入：`POST /api/v1/public/envelopes/{env_id}/recipients/{recipient_id}/embedded-signing`；`GET /api/v1/signing/embed/{token}`。
  - Passkey：`GET /api/v1/me/webauthn/credentials`、`DELETE /api/v1/me/webauthn/credentials/{id}`、`POST /api/v1/auth/webauthn/register/options|verify`、`POST /api/v1/auth/webauthn/login/options|verify`。
  - 品牌：`POST /api/v1/config/admin/brand-logo`、`GET /api/v1/config/public/brand-logo`。
  - 附件/扫描：`POST /api/v1/signing/fields/{field_id}/attachment` 返回 `scan_status`，扫描通过前 `/context` 放入 `pending_attachments`、拒绝放入 `rejected_attachments`；下载接口未通过时返回 409/403。
- 前端页面：配置中心参数页（调色板预览、颜色输入、Logo 上传）、登录页（通行密钥登录）、设置页（通行密钥注册/撤销）、设计器（DOCX/图片上传与转换状态轮询/失败重试）、签署页（扫描中轮询、拒绝提示与重新上传）、详情页（附件扫描状态与下载门槛）。
- 证据链：`recipient.attachment_uploaded` 仅在扫描通过后追加；感染写 `recipient.attachment_rejected`（`reason=malware_detected`），引擎不可用最终写 `reason=scan_unavailable`；不将文件字节写入事件链。嵌入会话创建/消费写审计日志，不污染证据链。

## 4. 组件版本核验（2026-12-19）

| 组件 | 选型版本 | 官方确认来源 | 用途 |
| --- | --- | --- | --- |
| Gotenberg | **9.16.0**（`gotenberg/gotenberg:9.16.0-libreoffice`） | 官方安装文档 <https://gotenberg.dev/docs/getting-started/installation>（9.x 与 Compose 服务名示例）；官方 GitHub Release `v9.16.0`（2026-12-17）；Docker Hub 官方标签与 manifest 均已核验 | DOCX → PDF 独立转换服务，仅启用 LibreOffice 变体，无宿主机端口 |
| ClamAV | **1.5.5**（`clamav/clamav:1.5.5-debian13-slim`） | 官方下载页 <https://www.clamav.net/downloads> 标示 `1.5.5 Latest`；官方安装文档/Docker Hub 标签命名规则；`1.5.5` 标签仅 amd64，故选用同版本官方多架构 `debian13-slim` 变体适配本机 arm64 | 附件病毒扫描（clamd 3310 仅容器网络） |
| python-fido2 | **2.3.0** | PyPI 官方元数据（最新稳定版，要求 Python ≥3.11） | WebAuthn 服务端注册/断言校验 |
| clamd (Python) | **1.0.2** | PyPI 官方元数据（最新稳定版） | clamd INSTREAM 扫描客户端 |
| cryptography | **51.0.1** | PyPI 官方元数据（最新稳定版） | Webhook secret AES-GCM 加密；fido2 依赖 |
| Pillow | **13.0.0**（已存在固定版本，PyPI 最新稳定） | PyPI 官方元数据 | 图片转 PDF、样式/Logo 校验 |

> 其余依赖保持 R1~R3 迭代一已锁定版本，未做额外升级；新依赖均要求 Python ≥3.11，与 `python:3.14-slim` 基础镜像兼容。

## 5. 验收记录（2026-12-19）

| 项目 | 结果 |
| --- | --- |
| 后端单测 | `docker compose exec -T api pytest -q` → **37 passed**（新增调色板/Logo/速率/新增参数校验、图片转换与魔数、AES-GCM 往返/篡改/轮换、WebAuthn 选项序列化与 Origin 绑定） |
| 数据库迁移 | 现有库升级至 `0006_r3_iter2`；临时空库从 `0001` 迁移至 `0006` 成功（37 张表） |
| API 冒烟 | `R3_ITER2_SMOKE_OK`：调色板与 Logo（非法颜色 422、SVG 422、超限 413、公开 ETag 读取）；PNG 同步转换与 DOCX 异步转换及下载；附件 EICAR 拒绝/替换 clean/完成/证书仅列 clean 附件；嵌入链接一次性消费；限流 429 + `Retry-After` + 审计；Webhook 密文投递 200 |
| 密文存储核验 | `webhook_endpoints`：6/6 条 `secret=''` 且 `secret_enc` 以 `v1:` 开头，明文 0 条 |
| 真实 Chrome E2E | 新增 `e2e/r3-iter2.mjs` → `R3_ITER2_E2E_OK`：CDP 虚拟认证器注册/登录通行密钥；调色板编辑 + Logo 上传即时生效；DOCX 上传并转换为可预览 PDF；EICAR 上传被拒绝 → 替换 clean 通过并完成签署；API Key 创建一次性嵌入链接，首次跳转 `/sign`、重复使用被拒 |
| 全量回归 | `flow.mjs` `FLOW_OK`、`advanced.mjs` `ADVANCED_OK`、`mobile-sign.mjs` `MOBILE_SIGN_OK`、`pages.mjs` `PAGES_OK`、`r2.mjs` `R2_E2E_OK`、`r2-iter2.mjs` `R2_ITER2_E2E_OK`、`r3.mjs` `R3_E2E_OK`、`r3-iter2.mjs` `R3_ITER2_E2E_OK` |
| 截图走查 | 通行密钥设置卡、配置调色板/Logo 上传、品牌主题生效后的控制台、DOCX 转换后设计器、附件拒绝/通过状态、嵌入签署披露页均布局正常；同时修复披露声明正文在同意前未加载的旧缺陷 |

## 6. 已知边界与后续事项

| 编号 | 事项 | 当前实现/建议 |
| --- | --- | --- |
| L-1 | 公共 API 限流为单进程内存计数 | 当前 API 单实例有效，重启清零；多实例/多副本前应迁移到 Redis 或数据库计数。按 Key 固定分钟窗口，超限返回 429 |
| L-2 | 嵌入式签署仅顶层窗口 | 未启用 iframe；若未来确需 iframe，需单独立项设计工作区 Origin 白名单、`CSP frame-ancestors`、一次性令牌传输与第三方 Cookie 兼容 |
| L-3 | WebAuthn 依赖稳定域名与 HTTPS | 本机 localhost 可调试；生产需配置正式域名与 `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN`；当前通行密钥用于控制台登录，签署页仍独立执行访问验证/披露同意 |
| L-4 | 图片转换与 DOCX 转换异构 | 图片由 Pillow 同步转 PDF（RGBA 以白底合成）；DOCX 经内部 Gotenberg 转换，转换期间禁止放置字段与发送；失败可手动重试；不处理宏/加密文档（`docm` 不接受） |
| L-5 | 附件扫描资源与超时 | ClamAV 官方建议 4GB 内存；镜像含预置病毒库并通过 `wkbd10-esign-clamdb` 卷持久化；扫描不可用时任务重试 5 次后标记 `error` 并按失败拒绝（不放行）；旧版已接收附件迁移为 `clean` |
| L-6 | Logo 与品牌范围 | 仅 PNG/WebP ≤256KB，禁止 SVG；不支持自定义域名/发信域；配置目前为全局单份（工作区级租户品牌需另立配置模型变更） |
| L-7 | Webhook 密钥轮换 | 轮换步骤：保留 `APP_ENC_KEY_OLD=旧值`，设置 `APP_ENC_KEY=新值`，重启 API 自动重加密全部端点；确认后删除旧密钥。生产启动强制要求 `APP_ENC_KEY` 为 base64 32 字节 |
| L-8 | 合规事项 | CA/TSA、eKYC、等保/密评、电子认证许可等仍不在本轮范围，未采购或接入 |
