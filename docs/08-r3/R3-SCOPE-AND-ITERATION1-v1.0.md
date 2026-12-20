# 契印（Qiyin）· R3 业务范围与迭代一规格（附件、API Key/Webhook、品牌增强）

> **2026-12-19 更新**：Q-R3-1~Q-R3-6 已由用户确认并统一按推荐方案落地（含品牌调色板增强），实施与验收结果见 [`R3-ITERATION2-v1.0.md`](R3-ITERATION2-v1.0.md)。


| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER1-001 |
| 版本 | v1.0（范围梳理 + 本轮实施验收） |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二（已验收）；BRD/PRD/ARCH/FD v0.1；CONFIG v1.0 |
| 本轮原则 | 业务功能优先；合规类事项本轮不做；选择**无外部运行时依赖、可独立回归、能补齐集成能力**的三项提前落地 |

## 1. R3 应包含的业务功能（范围梳理）

| 编号 | 业务功能 | 业务价值 | 主要依赖 |
| --- | --- | --- | --- |
| R3-A | 附件字段 | 签署时收集资质/证照/补充材料，附件哈希、下载与完成证书清单形成可追溯记录 | 字段类型扩展、对象存储、签署仪式 UI、证书记载 |
| R3-B | 嵌入式签署（Embedded Signing） | 让业务系统在自己的页面/流程内完成签署，无需跳转邮件链接 | 公共 API、嵌入会话凭证、iframe/CSP/Origin 白名单、第三方 Cookie 策略 |
| R3-C | API Key 与公共 API | 让外部系统以工作区身份查询信封、从模板创建并发送 | 密钥哈希存储、Scopes、审计、OpenAPI |
| R3-D | Webhook | 将 `envelope.sent/completed/declined/voided/expired/corrected` 等事件实时推送到业务系统 | HMAC 签名、投递表、Worker 重试/退避、投递日志与测试 |
| R3-E | DOCX / 图片转 PDF | 非 PDF 源文件可直接进入签署流程 | 独立转换服务（LibreOffice/Gotenberg 等）、沙箱、宏/外链清理、产物哈希 |
| R3-F | 自定义品牌增强 | 租户化品牌呈现：色彩、印章字、登录/邮件/签署页风格 | 配置参数、主题变量、前端视觉、可选 Logo 资产 |
| R3-G | WebAuthn Passkey 升级 | 用平台认证器（Touch ID/Windows Hello/设备 PIN）替代或增强现有设备凭证可信浏览器 | `py_webauthn`、挑战存储、凭证模型、浏览器注册/断言流程、设备迁移 |
| R3-H | 其他后续业务（非本轮） | 条件路由、Witness/Notary/Electronic Seal、多语言/更多字段类型等 | 需要产品规则与合规边界单独立项 |

> 说明：CA/TSA、eKYC、等保/密评、电子认证许可等属于合规与外部资质，仍按“本轮不做”处理；R3 的“可信签名与长期验证”不在本阶段范围。

## 2. 本轮落地与暂缓决策

| 功能 | 本轮决策 | 理由 |
| --- | --- | --- |
| 附件字段 | **本轮实现** | 不依赖第三方；字段/存储/签署/证书链路可闭环，且有明确数据与审计价值 |
| API Key + 公共 API | **本轮实现** | 业务集成入口；与现有模板、发送服务天然复用，可独立测试 |
| Webhook | **本轮实现** | 与 API Key 构成完整集成面；Worker 已有任务循环，适合加入签名投递与重试 |
| 自定义品牌增强 | **本轮实现（色彩 + 印章字）** | 配置驱动与前端主题变量即可生效，风险低；Logo 资产上传与自定义域名留待确认 |
| 嵌入式签署 | 暂缓 | 需专门设计 iframe 嵌入的会话/Origin 白名单/CSP 放宽与第三方 Cookie 兼容，安全影响面大，避免在本轮顺带放宽头部策略 |
| DOCX / 图片转 PDF | 暂缓 | 需要引入独立转换服务（LibreOffice/Gotenberg 等）与恶意文档隔离，涉及新容器、资源限制与安全基线，建议单独里程碑 |
| WebAuthn Passkey | 暂缓 | 涉及认证核心链路、凭证模型、浏览器兼容与迁移策略，需专门安全评审与跨浏览器验证；现有“设备凭证 + 指纹绑定”继续工作 |
| 条件路由、Witness/Notary/Seal 等 | 暂缓 | 属后续业务/合规事项，不影响本轮集成与附件能力 |

## 3. 本轮设计

### 3.1 附件字段

- **字段类型**：`ALLOWED_FIELD_TYPES` 新增 `attachment`；`fieldDefinitions.attachment`（标签“附件”、默认宽 0.3/高 0.08、order 95）；`features.attachments` 控制开关，`params.maxAttachmentMb`（默认 10MB，1–50）。
- **数据模型**：`envelope_attachments`（id、workspace_id、envelope_id、field_id 唯一、recipient_id、original_name、mime、blob_sha256、size_bytes、created_at、updated_at）。附件内容复用内容寻址 `blobs`；`ObjectReference` 记录 `envelope_attachment` 引用。
- **上传**：`POST /api/v1/signing/fields/{field_id}/attachment`（签署会话 + `X-Sign-CSRF`）。要求处于 active 编辑阶段、已验证访问码/OTP（若配置）、已同意披露；字段属于当前收件人且类型为 `attachment`。允许 PDF/PNG/JPG/JPEG/WEBP/TXT/DOCX，校验扩展名白名单 + 文件魔数；超过上限返回 413；同名覆盖更新并保留历史事件。
- **事件**：每次上传/替换追加 `recipient.attachment_uploaded`（filename、mime、size_bytes、sha256、field_id），不把文件字节写入证据链。
- **签署**：`/signing/context` 返回 `attachments[field_id]` 元数据与下载路径；Required 附件未上传时 `complete` 返回 422；`/values` 不保存附件字段值；PDF 覆盖层跳过 attachment 字段，不把文件名印到正文。
- **下载**：签署页 `GET /api/v1/signing/fields/{field_id}/attachment`（仅归属收件人，需通过访问验证）；控制台 `GET /api/v1/envelopes/{env_id}/attachments/{id}`（工作区成员，下载写审计）。
- **证书**：完成证书 PDF 增加“附件 / ATTACHMENTS”清单（参与方、字段、文件名、大小、SHA-256）；详情页展示附件面板与下载；模板/批量创建保留 attachment 字段定义，附件内容按信封独立。

### 3.2 API Key 与公共 API

- **模型**：`api_keys`（id、workspace_id、name、prefix、key_hash、scopes、created_by、created_at、last_used_at、revoked_at）。Key 格式 `qk_<rand>`，仅存 SHA-256 哈希；默认 scopes `["read","send"]`；明文仅在创建响应返回一次。
- **管理接口**（Owner/Admin + CSRF）：`GET/POST /api/v1/api-keys`、`DELETE /api/v1/api-keys/{id}`；全部写审计（`api_key.created/revoked`）。
- **鉴权**：`X-API-Key` 或 `Authorization: Bearer <key>`；支持 scope 检查（`read`/`send`）；每次成功调用更新 `last_used_at`。
- **公共接口**：
  - `GET /api/v1/public/me`
  - `GET /api/v1/public/envelopes?status=&page=&page_size=`
  - `GET /api/v1/public/envelopes/{env_id}`（不返回校验码明文）
  - `GET /api/v1/public/envelopes/{env_id}/artifacts/{combined_pdf|certificate_pdf}`
  - `POST /api/v1/public/envelopes/from-template/{template_id}`（`{title, recipients, send=true}`：复用模板实例化 + 发送前校验 + `dispatch_envelope`；`send=false` 创建草稿）

### 3.3 Webhook

- **模型**：`webhook_endpoints`（id、workspace_id、name、url、secret、events、active、last_event_id、created_by、created_at、updated_at、revoked_at）；`webhook_deliveries`（id、workspace_id、endpoint_id、envelope_id、event_id、event_type、payload、status、attempts、next_attempt_at、last_status_code、last_error、created_at、delivered_at；`unique(endpoint_id,event_id)`）。
- **订阅事件**：`envelope.sent`、`envelope.completed`、`envelope.declined`、`envelope.voided`、`envelope.expired`、`envelope.corrected`、`recipient.completed`；管理接口 `GET/POST /api/v1/webhooks`、`DELETE /api/v1/webhooks/{id}`、`POST /api/v1/webhooks/{id}/test`、`GET /api/v1/webhooks/{id}/deliveries`。
- **URL 校验**：必须 http/https 且无内嵌凭据；生产环境强制 HTTPS、拒绝回环/内网/保留地址并做 DNS 解析校验。
- **投递**：Worker 每轮把新事件（`EnvelopeEvent.id > endpoint.last_event_id`）按订阅生成投递；请求体为 RFC 8785 规范化 JSON；请求头：
  - `X-Qiyin-Endpoint`、`X-Qiyin-Event`、`X-Qiyin-Delivery`、`X-Qiyin-Timestamp`
  - `X-Qiyin-Signature: sha256=<hex(HMAC-SHA256(secret, "{timestamp}.{body}"))>`
- **重试**：2xx 成功；其他 4xx（除 408/429）直接失败；超时/网络/5xx 指数退避（15s、30s、60s、120s，最多 5 次）；日志保留最近错误与 HTTP 状态。
- **演示接收端**：`POST /api/v1/dev/webhook-sink`，仅 `DEMO_MODE=true` 且非生产启用；按 `X-Qiyin-Endpoint` 查 secret 并验签，验签失败 401；用于本地验收与联调，不参与生产路径。

### 3.4 自定义品牌增强

- 新增 `params`：`brandAccentColor`（默认 `#B53A2D`）、`brandAccentDeep`（默认 `#8A2A20`）——限定 `^#[0-9A-Fa-f]{6}$`；`brandMark`（默认“契”，1–2 字符）。
- 前端 `ConfigProvider` 将合法主色/深色写入 `:root` 的 `--seal` / `--seal-deep`，非法值回退默认；`SealLogo` 使用 `var(--seal)` 与配置的印章字（1 字 23px、2 字 15px）；配置中心“品牌”分组可编辑，非法颜色 422；重置配置恢复默认。
- 现有品牌名、拉丁副标、标语、页脚、登录/注册/签署/邮件文案配置保持兼容。

### 3.5 配置与迁移

- `features` 新增 `attachments / apiKeys / webhooks`；`params` 新增 `maxAttachmentMb / brandAccentColor / brandAccentDeep / brandMark`；默认配置与前端内置兜底同步。
- 迁移 `0005_r3_iter1`：新建 `envelope_attachments`、`api_keys`、`webhook_endpoints`、`webhook_deliveries` 及索引/唯一约束；已有库升级成功，空库由基线+增量一次建全。
- 前端新增 `/app/developers` 开发者页（API Key / Webhook 双页签），导航按权限与功能开关显示；详情页新增附件面板；签署页新增附件字段卡片与上传；配置中心新增参数与“附件”字段定义。

## 4. 验收记录（2026-12-19）

| 项目 | 结果 |
| --- | --- |
| 后端单测 | `docker compose exec -T api pytest -q` → **33 passed**（新增附件魔数、品牌配置校验、Webhook 签名/URL 校验） |
| 数据库迁移 | 现有库升级至 `0005_r3_iter1`，4 张新表创建成功 |
| API 冒烟 | `R3_SMOKE_OK`：附件上传（缺附件 422→上传→替换/下载→完成→证书含附件清单）；API Key 创建/鉴权/撤销；公共 API 查询/产物下载/从模板创建并发送；Webhook 投递 200 且 attempts=1；品牌配置更新 200、非法颜色 422、重置恢复 |
| 浏览器 E2E | 新增 `e2e/r3.mjs` → `R3_E2E_OK`：品牌色/印章字即时生效并复位；设计器放置签名+附件字段→发送→签署页上传附件→完成签署；详情页附件面板；开发者页创建 API Key 并调用公共接口；创建 Webhook→发送测试→投递记录显示 `webhook.test / delivered / 200` |
| 全量回归 | `flow.mjs` `FLOW_OK`、`advanced.mjs` `ADVANCED_OK`、`mobile-sign.mjs` `MOBILE_SIGN_OK`、`pages.mjs` `PAGES_OK`、`r2.mjs` `R2_E2E_OK`、`r2-iter2.mjs` `R2_ITER2_E2E_OK`、`r3.mjs` `R3_E2E_OK` |
| 截图走查 | 品牌主题（青绿主色+“印”印章字）、附件上传页、完成详情附件面板、开发者页 API Key/Webhook 投递表布局正常，无横向溢出与页面错误 |

## 5. 仍需确认与后续事项

| 编号 | 事项 | 建议 |
| --- | --- | --- |
| Q-R3-1 | 嵌入式签署的嵌入方式与安全策略 | 需确认 iframe vs 弹窗/新窗口、允许 Origin 列表、第三方 Cookie 兼容方案；建议下一里程碑单独立项 |
| Q-R3-2 | DOCX/图片转换引擎部署方式 | 选用 Gotenberg 或 LibreOffice 独立转换容器；明确资源限制、宏/外链剥离、扫描与失败回退后再接入 |
| Q-R3-3 | WebAuthn Passkey 推进节奏 | 先做双轨（保留现有设备凭证），增加注册/登录/撤销与设备迁移；需安全评审和浏览器兼容测试 |
| Q-R3-4 | 品牌增强范围 | 当前为色彩 + 印章字；若需 Logo 上传、登录域名/自定义发信域，需补充资产存储与域名/DNS 配置（涉及部署/合规） |
| Q-R3-5 | Webhook 密钥存储与公共 API 限流 | 当前 Webhook secret 存库明文（仅管理端不可回读）、API Key 无速率限制；生产前建议加密存储、租户级限流与 IP 白名单 |
| Q-R3-6 | 附件上限/类型策略 | 当前默认 10MB、6 类扩展名 + 魔数校验；如需病毒扫描或更多类型，建议接入独立扫描服务 |