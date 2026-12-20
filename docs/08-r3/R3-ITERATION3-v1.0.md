# 契印（Qiyin）· R3 迭代三：消息服务（SMTP + 阿里云号码认证短信）配置化与验收

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER3-001 |
| 版本 | v1.0 |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一/二（均已验收）；`CONFIG-DESIGN-v1.0` §8 |
| 核心目标 | 将 SMTP 与阿里云**号码认证服务（PNVS）短信认证**参数全部收敛到前端「配置中心 → 消息服务」可管理；密钥加密存储、脱敏展示；不改写既有签署/路由/证据链/配置兜底语义 |

## 1. 范围与产品映射

| 能力 | 产品 | 实现要点 |
| --- | --- | --- |
| 系统邮件发送 | 阿里云企业邮箱 SMTP（`smtp.qiye.aliyun.com`，465/SSL 或 587/STARTTLS） | 配置中心可编辑并保存至数据库；Worker 每次投递读取生效配置；未配置或停用时回退部署环境变量 `SMTP_*`（兼容既有 Mailpit 开发链路） |
| 短信验证码认证 | 阿里云**号码认证服务 PNVS**（`Dypnsapi`，API Version `2017-05-25`，Endpoint `dypnsapi.aliyuncs.com`） | 只调用 `SendSmsVerifyCode` 与 `CheckSmsVerifyCode`，**不是**短信服务 `dysmsapi`；验证码由阿里云生成并通过 `##code##` 占位参数下发，核验结果以 `Model.VerifyResult == "PASS"` 为准 |
| 短信认证的落点 | 注册 / 密码登录的「真人验证」 | 登录/注册页真人验证可在「算术验证」与「短信验证」间切换；短信验证通过后返回一次性 `human_token`（复用既有 `HumanChallenge` 票据与 `_consume_human_ticket` 校验）；原算术验证、可信浏览器、Passkey 均保留 |
| 前端管理入口 | 控制台 → 配置中心 → **消息服务**（`/app/config`） | 独立面板 `ServicesConfigPanel`：SMTP 卡片 + 阿里云号码认证服务卡片；保存、字段级校验错误、密钥状态（已设置/未设置/清除）、测试邮件/测试短信 |

## 2. 前端可管理配置项清单

存储表 `integration_settings`（`key ∈ {smtp, sms}`），与公开配置 `system_configs` 分离，因此：**不会出现在 `/api/v1/config/public`、不会进入配置版本快照、恢复默认配置不会清空消息服务配置**。

### 2.1 SMTP（`key=smtp`）

| 字段 | 类型/校验 | 当前配置值（非敏感） | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 关闭时回退环境变量 `SMTP_*` |
| `host` | string ≤120，主机名/点/连字符 | `smtp.qiye.aliyun.com` | 必填（启用时） |
| `port` | int 1–65535 | `465`（可切 `587`） | 465/SSL、587/STARTTLS |
| `security` | `ssl` / `starttls` / `none` | `ssl` | 生产环境 `APP_ENV=production` 禁止 `none`（除非 `SMTP_ALLOW_INSECURE=true`） |
| `username` | string ≤200 | `smtp@neurongene.cn` | 启用且填写用户名时必须有密码 |
| `password` | 密码输入，仅提交新值 | 已设置（加密存储） | 留空保持原值；可勾选「清除已保存的密钥」 |
| `fromAddress` | 邮箱 ≤254 | 与发信账号一致 | 必填（启用时） |
| `fromName` | string ≤60 | `契印签署` | 可为空；From 头以 RFC 5322 显示名格式输出 |
| `timeoutSeconds` | int 5–60 | `15` | SMTP 连接/发送超时 |

存储形态：`{enabled, host, port, security, username, password_enc, fromAddress, fromName, timeoutSeconds}`；`password_enc` 为 AES-256-GCM 密文（AAD 用途隔离 `qiyin-smtp-secret-v1`），密钥来自 `APP_ENC_KEY`（开发环境回退由 `SECRET_KEY` 派生，生产启动守卫已有强制要求），支持 `APP_ENC_KEY_OLD` 轮换解密。

### 2.2 阿里云号码认证服务短信（`key=sms`）

| 字段 | 类型/校验 | 当前配置值（非敏感） | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 启用且完整配置后才视为可用 |
| `accessKeyId` | string ≤128 | `LTAI5tAg…`（脱敏，已切换为具备号码认证权限的新 Key） | 必填（启用时）；RAM 用户需 `dypns:SendSmsVerifyCode`、`dypns:CheckSmsVerifyCode` |
| `accessKeySecret` | 密码输入，仅提交新值 | 已设置（加密存储） | 留空保持原值；可清除 |
| `signName` | string ≤40 | `恒创联众` | 号码认证控制台赠送签名 |
| `templateCode` | string ≤40 | `100001` | 赠送模板编号 |
| `templateParam` | JSON 对象字符串 ≤300 | `{"code":"##code##","min":"5"}` | 必须含 `code` 且值含 `##code##`，由阿里云动态生成并可核验；固定验证码无法被 `CheckSmsVerifyCode` 核验 |
| `schemeName` | string ≤20 | 空（默认方案） | 非空时发送与核验使用同一方案名 |
| `codeLength` | int 4–8 | `6` | `CodeType=1` 纯数字 |
| `validTimeSeconds` | int 60–900 | `300` | 阿里云 `ValidTime`，同时限制本地可核验窗口 |
| `intervalSeconds` | int 30–300 | `60` | 阿里云 `Interval` 与前端重发倒计时、服务端冷却 |
| `countryCode` | 数字 1–3 位 | `86` | 官方当前仅支持中国大陆 |
| `timeoutSeconds` | int 3–30 | `10` | 调用阿里云 HTTP 超时 |

存储形态：`{..., accessKeySecret_enc}`，AES-256-GCM（AAD `qiyin-sms-secret-v1`）。接口仅返回 `accessKeySecret: ""` 与 `accessKeySecretSet: true`；`password`/`accessKeySecret` 字段已由页面与 API 双重确认不回显。

### 2.3 功能开关与文案（`config/default-config.json`）

- `features.smsVerification`（默认 `true`）：关闭后 `/auth/sms/send|verify` 返回 404 `sms_verification_disabled`，登录页不显示短信验证方式；`features.humanVerification` 仍是真人验证总开关。
- 运行时可用性：`GET /api/v1/config/public` 的 `meta.runtime.smsVerification = humanVerification && smsVerification && sms.usable`，前端据此决定是否渲染「短信验证」页签；所有运行标志均在 `public_payload` 中单独计算，不携带任何密钥。
- 新增文案键（均可配置中心「文案」页覆盖，缺键有内置回退）：
  - `auth.human.tab.arithmetic`、`auth.human.tab.sms`、`auth.human.help.sms`、`auth.human.sms.phone/phonePlaceholder/code/codePlaceholder/send/resend/verify/verified/sent/phoneInvalid/codeInvalid`
  - `config.tabs.services`、`config.services.*`（标题、帮助、字段标签、排序/来源徽标、测试发送提示、密钥说明、保存提示等）

### 2.4 环境变量（保持兼容）

无新增必填环境变量；既有 `SMTP_*` 仍作为数据库未配置/停用时的回退。`APP_ENC_KEY` 现已同时用于 Webhook secret 与 SMTP 密码 / 阿里云 AccessKey Secret 加密（生产必填，`APP_ENC_KEY_OLD` 轮换兼容）。

## 3. 数据模型、API 与安全

### 3.1 迁移 `0007_r3_iter3`（幂等）

- 新建 `integration_settings(key varchar(32) PK, settings jsonb, updated_by varchar(36), updated_at timestamptz)`。
- 新建 `sms_verifications(id varchar(36) PK, phone varchar(20) idx, purpose, status, attempts, provider_request_id, provider_biz_id, ip, user_agent, created_at idx, verified_at, human_challenge_id)`：记录发送/核验、冷却与防暴力尝试；失败发送回滚记录并写审计。
- 验证：现有库升级成功（head `0007_r3_iter3`）；空库 `alembic upgrade head` 建 39 张表。

### 3.2 配置中心 API（Owner/Admin + CSRF）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/config/admin/services` | 返回脱敏后的 `smtp`/`sms` 当前配置、来源与生效状态；无记录时 SMTP 回显环境变量默认值，SMS 为未配置默认值 |
| PUT | `/api/v1/config/admin/services` | 校验并保存（`extra="forbid"`）；必填与跨字段校验返回 422 `config_invalid` + `errors[{path, message}]`（如 `smtp.host`、`smtp.password`、`smtp.security`、`sms.accessKeySecret`）；空白密钥表示保持原值，`clearPassword`/`clearAccessKeySecret` 显式清除；审计 `config.services_updated`（仅记录主机/端口/开关/签名/模板，不记录密钥） |
| POST | `/api/v1/config/admin/services/smtp/test` | 以**已保存生效**的 SMTP 向指定邮箱发送测试邮件；成功返回 `{ok, host, port, security, source}`；失败 502 `smtp_test_failed` 并审计 `config.smtp_tested` |
| POST | `/api/v1/config/admin/services/sms/test` | 以已保存生效配置向指定大陆手机号发送测试验证码（真实调用阿里云 `SendSmsVerifyCode`）；未完整配置返回 409 `sms_not_configured`；供应商错误 502/429 `sms_test_failed`（错误码中文映射）；审计 `config.sms_tested` |

### 3.3 登录/注册短信验证 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/auth/sms/send` | 入参 `{phone}`（中国大陆 11 位，自动归一化 `+86`/空格/连字符）；校验功能开关与配置可用；同手机号 `intervalSeconds` 冷却 + 每手机号/小时 10 次 + 每 IP/小时 30 次（超限 429 `sms_rate_limited` + `Retry-After`）；调用阿里云后写入 `sms_verifications`，审计 `auth.sms_code_sent`（手机号脱敏）；返回 `{ok, expiresIn, intervalSeconds, codeLength, requestId}`；不返回验证码 |
| POST | `/api/v1/auth/sms/verify` | 入参 `{phone, code}`；必须存在有效期内的 `sent` 记录，最多 5 次尝试（429 `sms_too_many_attempts`）；调用 `CheckSmsVerifyCode`，仅 `Model.VerifyResult == "PASS"` 才通过；通过后写一条 `purpose="sms"` 的一次性 `HumanChallenge` 并返回既有格式 `{token}`（5 分钟内有效，登录/注册消费后 `ticket_used_at` 置位，无法复用） |

供应商错误映射：`MOBILE_NUMBER_ILLEGAL`、`BUSINESS_LIMIT_CONTROL`、`FREQUENCY_FAIL`、`INVALID_PARAMETERS`、`FUNCTION_NOT_OPENED`、`InvalidAccessKeyId*`、`SignatureDoesNotMatch`、`Forbidden.NoPermission` 等均转中文提示；响应体与日志不包含 `AccessKeySecret`。前端短信验证通过后提交的仍是既有 `human_token`，注册/登录后端校验逻辑未改动。

### 3.4 阿里云调用实现与版本核验（2026-12-19）

- 产品：号码认证服务 Phone Number Verification Service（`Dypnsapi`），API Version `2017-05-25`，Endpoint `https://dypnsapi.aliyuncs.com/`（官方服务接入点文档：所有地域公网地址一致）。
- 接口：`SendSmsVerifyCode`（`CodeLength/ValidTime/DuplicatePolicy/Interval/CodeType/ReturnVerifyCode/AutoRetry/TemplateParam` 等）与 `CheckSmsVerifyCode`（`Model.VerifyResult`）；官方文档：`https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-sendsmsverifycode`、`...-checksmsverifycode`。
- 官方 Python SDK `alibabacloud-dypnsapi20170525` 最新稳定版为 **3.0.0**（PyPI，2026-12-03），其依赖要求 `cryptography<51.0.0`，与项目已锁定的 `cryptography==51.0.1`（最新稳定版）冲突；因此不引入该 SDK 及降级密码库，改为使用项目既有 `httpx==0.29.0` 直接调用官方 API，签名采用官方 RPC `SignatureVersion 1.0`（HMAC-SHA1 + Base64，RFC3986 percent-encode 规则），并已用官方示例向量验证：`test_aliyun_rpc_signature_matches_official_vector` 得到 `9NaGiOspFP5UPcwX8Iwt2YJXXuk=`。
- 请求参数按官方要求以 `application/x-www-form-urlencoded` 表单 POST；`Signature` 不参与规范化串；`Timestamp` 使用 UTC ISO8601。

## 4. 运行时链路变更

- `mail.send_email_sync(to, subject, body, smtp=None)`：可接收 `EffectiveSmtp`；`None` 时沿用环境变量（既有单测兼容）。支持 `ssl` / `starttls` / `none`，用户名存在时 `login`，返回 `smtp:{host}:{port}` 轨迹。
- `worker.deliver_notifications`：每批通知投递前 `load_smtp_effective(db)`，通过数据库配置（启用时）或环境变量回退发送；读取失败仅告警并回退环境配置，不阻塞队列。
- 前端 `HumanVerify`：模式切换使用 `role="tablist"/"tab"` 页签（不改变算术模式下输入框与「验证」按钮的既有可访问角色，既有 E2E 选择器保持兼容）；切回算术模式会清空旧题目避免竞态；短信模式 60 秒倒计时、错误提示、已验证状态；切换方式会清空 `human_token`。
- 配置中心 `ConfigPage`：新增「消息服务」页签，进入该页签时隐藏公共配置的全局保存/恢复按钮与版本条，由 `ServicesConfigPanel` 独立加载/保存/测试；布局在 1440 与 390 视口均无横向溢出。

## 5. 验收结果（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 `docker compose exec -T api pytest -q` | **44 passed**（原 37 + 新增 `test_integrations.py` 7 项：RPC 签名官方向量、PNVS 请求参数与 PASS/UNKNOWN、错误与网络异常、配置校验与必填路径、SMTP 生效配置 SSL/STARTTLS 发送、脱敏辅助） |
| 迁移 | 现有库升级 `0007_r3_iter3` 成功；空库从头升级成功（39 表，head `0007_r3_iter3`） |
| 真实参数写入 | 经前端同款管理 API 保存 SMTP（`smtp.qiye.aliyun.com:465/ssl`，用户 `smtp@neurongene.cn`）与短信（签名 `恒创联众`、模板 `100001`）；数据库 `password_enc`/`accessKeySecret_enc` 均以 `v1:` 密文存储，无明文；管理员接口与公开接口均不回显密钥（页面 HTML 检查通过） |
| SMTP 真实发送 | `POST /api/v1/config/admin/services/smtp/test` 向 `smtp@neurongene.cn` 发送返回 200 `{ok:true, host:smtp.qiye.aliyun.com, port:465, security:ssl, source:database}`；Worker 生效链路已切换为数据库配置 |
| 阿里云 PNVS 连通性 | 首把 Key 返回 HTTP 403 `Forbidden.NoPermission`（RAM 无号码认证权限）；**已通过配置中心管理 API 切换为用户提供的第二把 AccessKey**（仍以 AES-GCM 加密入库、接口不回显）。复测：以非法手机号 `12345` 调用 `SendSmsVerifyCode` 返回 `Code=ILLEGAL_MOBILE` / `手机格式不正确`；对照实验显示错误密钥返回 `SignatureDoesNotMatch`、不存在的 AK 返回 `InvalidAccessKeyId.NotFound`，说明新 Key 的签名鉴权与号码认证权限均已通过，错误仅来自手机号格式校验（未触发短信发送/计费）。**待办：在配置中心「发送测试短信」用真实手机号验证短信送达，再在登录/注册页完成一次短信验证码登录实测** |
| 新 E2E `node e2e/integrations.mjs` | `INTEGRATIONS_E2E_OK`：登录/注册出现算术/短信方式页签且旧算术链路可用；消息服务页显示已保存的 SMTP/短信配置（密钥脱敏、来源徽标、PNVS 说明）；清空主机保存触发 422 路径错误且未写入、刷新恢复；390 宽无横向溢出；登录页短信页签校验非法手机号、切回算术完成登录；截图 `88`–`91` |
| 回归 E2E | 先在数据库 SMTP 临时停用（回退 Mailpit，避免向 E2E 假地址真实外发）情况下重跑：`flow/advanced/mobile-sign/pages/r2/r2-iter2/r3/r3-iter2` 全部通过；随后恢复启用，复跑 `integrations.mjs` 通过 |
| 审计 | `config.services_updated`、`config.smtp_tested`、`config.sms_tested`、`auth.sms_code_sent/failed`、`auth.sms_verified/verify_failed` 均不含密钥原文；手机号脱敏记录 |

## 6. 已知限制与后续

1. **真实短信送达待用真实手机号验证**：当前 AccessKey 已通过阿里云签名鉴权与号码认证权限校验（非法手机号返回 `ILLEGAL_MOBILE`）；尚未向真实手机号发送短信，请在配置中心「发送测试短信」输入本人手机号确认送达与模板渲染（模板 `100001`、签名 `恒创联众`）。
2. 真实短信验证码的浏览器端到端（输入真实手机收到的验证码并登录）尚未执行：需要可接收短信的手机号；后端单测已覆盖发送、校验、一次性票据与限流逻辑。
3. 短信配置为全局单份（与现有全局配置模型一致），不支持按工作区隔离多套短信账号。
4. 仅支持中国大陆手机号（阿里云号码认证服务当前限制）；短信模板变量必须使用 `##code##` 动态验证码；`TemplateParam` 中 `min` 等静态文案需与模板实际内容匹配。
5. 消息服务配置未纳入 `system_configs` 的版本历史与「恢复默认配置」；如需回滚到历史配置需人工记录（审计日志保留每次变更的主体与摘要）。密钥依赖 `APP_ENC_KEY`，数据库备份须与密钥分离保管。
6. 部署/容器重建不会丢失数据库中的配置；若重建数据库卷，需重新在配置中心录入（密钥不回显，建议妥善保管）。
