# R4 迭代二：按用户确认项完善（强再认证 / 自动留存 / 外部锚定 / 自建 CA / 历史回填）

版本：v1.0（2026-12-20）
依据：用户对 `R4-ITERATION1` §5 待确认事项的逐项回复：
1. 条目口径 OK；2. step-up 升级；3. 启用自动留存、默认 3650 天；4. 审计链头写入外部锚定；5. 先自建 CA（不申请免费/公共 CA）；6. 历史数据按推荐方案处理；7. 用户已实测真实终端成功。

## 1. 变更清单

### 1.1 强再认证（回复 2）
- 令牌分级：`step_up_tokens.level`（`password` / `strong`，迁移 `0012_r4_followup`）；`POST /api/v1/auth/step-up` 签发 `password`（10 分钟、会话绑定、仅存 SHA-256），返回 `level`。
- 新增通行密钥高强度再认证：
  - `POST /api/v1/auth/step-up/webauthn/options`：需登录 + CSRF；用户未注册通行密钥返回 409 `passkey_not_registered`（提示先到「设置 → 通行密钥」注册）；生成 `step_up` WebAuthn 挑战。
  - `POST /api/v1/auth/step-up/webauthn/verify`：仅接受当前用户已注册、未撤销的通行密钥断言，校验挑战/签名/计数器；成功签发 `level=strong` 令牌并审计 `auth.step_up_succeeded`（`level=strong, method=passkey`）；失败审计 `auth.step_up_webauthn_failed`。
- 高风险操作仅接受 strong 令牌（密码令牌返回 403 `step_up_strong_required`；通行密钥功能关闭时返回 403 `step_up_strong_unavailable`）：
  - 所有权转让 `POST /api/v1/members/{id}/transfer-owner`
  - 留存清理执行 `POST /api/v1/retention/run`（含 dry-run）
  - 审计日志导出 `GET /api/v1/audit-logs/export`
- 其余敏感操作（配置保存/重置、消息服务、成员角色/停用/恢复/移除、邀请、法律保全、披露声明、锚定写入、API Key/Webhook 等）保持密码 step-up（strong 令牌同样可用）。
- 前端 `StepUp.tsx` 区分密码与强模式：捕获 `step_up_strong_required` 弹出「高风险操作再认证」弹窗，点击「使用通行密钥确认」调用 `lib/webauthn.ts::stepUpWithPasskey`，自动重试原请求；未注册/被取消展示明确提示。`withStepUp` 不改调用方业务代码。

### 1.2 自动留存与默认 3650 天（回复 3）
- 默认 `params.retentionDays = 3650`（原 0）：`config_service.py`、三份 `default-config.json`、`ConfigProvider` 兜底同步；`0` 仍表示关闭自动清理（自定义为 0 的存量配置不会被覆盖）。
- Worker 新增 `process_retention_sweep`：每 30 分钟（首次启动即执行，`main_loop` 节流）按全局配置对 `retentionPolicy=true && retentionDays>0` 的终态信封执行自动清理；SQL 层先按各终态时间戳与截止时间筛选并 `FOR UPDATE SKIP LOCKED`，再以 `is_purge_eligible` 二次确认（法律保全/已清理/已删除排除）；复用 `purge_envelope_content`（保留信封原状态/关键时间、事件链、审计），按工作区写 `retention.purged` 审计（`actor_type=system`, `meta.auto=true`, `reason=retention_auto`，含条数/ID/汇总）。
- 设置页留存卡新增「Worker 会按留存天数周期性自动清理；0 表示关闭自动清理」说明；手动预览/执行保留，执行仍要求权限 `retention.manage` + strong step-up + `confirm=true`。

### 1.3 审计链外部锚定（回复 4）
- 新增独立对象存储桶 `<S3_BUCKET>-audit-anchors`，创建时启用 Object Lock（MinIO 支持；对象写入带 `ObjectLockMode=GOVERNANCE`、保留至 3650 天后；不支持时回退普通写入并记录 `lock_mode=""`）。
- 新表 `audit_anchors`：每工作区一条锚定序列（`anchor_seq` 唯一、`last_entry_id` 唯一、前缀条数、链头哈希、上一锚定对象哈希、对象桶/键/SHA-256/锁模式、操作者）。锚定对象内容 `qiyin-audit-anchor-v1` 含工作区、序号、最后审计行 ID、条数、链头、`prev_anchor_hash`、时间，写入 `audit-anchors/{workspace}/{last_id:020d}-{head[:16]}.json`。
- 写入与工作区审计链使用同一 `pg_advisory_xact_lock(hashtext(workspace_id))` 串行；对象先写、锚定行落库并追加 `audit.anchor_written` 审计。
- 触发方式：Worker 每 5 分钟（首次启动即执行）为所有工作区补锚定（`process_audit_anchor_sweep`，已覆盖当前链头时跳过）；手动接口 `POST /api/v1/audit-logs/anchor`（`audit.export` 权限 + 密码 step-up）；列表 `GET /api/v1/audit-logs/anchors`（`audit.view`）。
- 校验：`GET /api/v1/audit-logs/verify` 返回 `anchor {anchored, valid, anchors_checked, latest, first_invalid_anchor_id, reason}`；逐条锚定校验重算前缀哈希等于 `head_hash`、前缀条数一致、对象可读且 SHA-256/内容一致；任一不一致时 `chain_valid` 仍报告本地链结果，但 `valid=false`（`reason=anchor_*`）。即使攻击者重写数据库并重算本地链，锚定前缀仍会暴露不一致。
- 审计页新增「立即写入外部锚定」按钮与锚定状态横幅（已外部锚定/锚定序号/次数/对象键片段/锁模式/不一致原因）。

### 1.4 自建 CA 与证据包签名（回复 5）
- 新增 `ca_service.py` 与 `ca_keys` 表：首次导出/查询时惰性生成 RSA-3072 自建根 CA（`BasicConstraints CA=true path_length=1`，`keyCertSign/cRLSign`，10 年）与 RSA-2048 证据签名证书（由根 CA 签发，`digitalSignature/contentCommitment`，5 年；到期前 30 天自动轮换签名证书并保留根 CA）；私钥以 `APP_ENC_KEY`（AES-256-GCM，purpose AAD 区分 root/signer）加密存储，不落盘、不回显。
- 证据包签名：`build_package` 增加 `ca` 参数；包内新增 `manifest.sig`（对 `manifest.json` 原始字节的 RSA-PKCS1v15-SHA256 分离签名）、`ca-root.pem`、`signer.pem`（均登记在 `manifest.files` 中参与哈希校验）；`manifest.signature` 含算法、证书/根 PEM 哈希、DER 指纹、`self_built_ca=true` 与声明。导出响应新增 `X-Package-Signature`、`X-CA-Root-Fingerprint`、`X-CA-Self-Built` 头。
- 校验：API `POST /api/v1/verify/evidence-package` 与离线脚本均校验「签名证书由根 CA 直接签发 + 有效期内 + RSA 签名正确 + 证书 PEM 与 manifest.signature 一致 + 文件哈希/事件链」；离线脚本优先 `cryptography`，缺失时回退 `openssl verify` + `openssl dgst -sha256 -verify`。结果新增 `signature {present, valid, scheme, self_built_ca, ca_root_sha256, signer_cert_sha256, ca_note, verifier, reason}`。未签名的历史证据包仍按完整性校验（`signature.present=false`），新导出均签名。
- 公开信息：`GET /api/v1/verify/ca`（根/签名证书 PEM、指纹、有效期、算法、`trusted_by_public_roots=false`、提示自建 CA 非公共信任/非持牌/非 QES）；`GET /api/v1/verify/ca/root.pem` 下载根证书；设置页新增「证据签名 CA（自建）」卡片展示指纹与下载。
- 文档/响应均明确：自建 CA 仅用于离线验证签名由本系统签名密钥签发，**不是**公共信任 CA、持牌 CA、可信时间戳或合格电子签名；如后续需要公共信任/法定效力，可替换/另接持牌 CA 或时间戳（本轮未申请免费/公共 CA）。

### 1.5 历史数据回填（回复 6，按推荐方案）
- 迁移 `0012_r4_followup`：
  - `envelopes.declined_at`：从 `envelope_events` 中 `type='envelope.declined'` 的最早 `occurred_at` 回填 `status='declined' AND declined_at IS NULL` 的历史信封；
  - `disclosure_version_id/disclosure_sha256`：对缺失的信封回填其工作区最新生效（否则最新）披露声明版本；
- 运行时兜底：`signing.context` 对仍未绑定的历史信封返回工作区当前生效披露版本供同意；`post_consent` 在同意时将其绑定并落库，事件/审计载荷标记 `disclosure_backfilled=true`（`CSP` 仍要求版本一致，避免误同意）。
- 报表沿用终态时间：拒绝信封优先 `declined_at`，缺失时回退 `updated_at`（回填后历史数据命中前者）。

### 1.6 真实终端（回复 7）
- 用户确认真实终端（短信/真实通道）已实测成功；文档移除「真实短信登录待实测」待确认项，仅保留「本轮自动化回归仍在 Mailpit 回退下运行，未重复触发真实外发」。

## 2. 主要文件

- 后端新增：`app/ca_service.py`、迁移 `0012_r4_followup.py`；修改：`config_service.py`、`models.py`、`storage.py`、`audit_service.py`、`evidence_package.py`、`security.py`、`worker.py`、`routers/{auth,webauthn,misc,envelope,retention,signing}.py`、`schemas` 无新增、三份配置副本。
- 前端：`components/StepUp.tsx`（强模式通行密钥）、`lib/webauthn.ts::stepUpWithPasskey`、`pages/AuditPage.tsx`（锚定按钮/状态/去重）、`pages/SettingsPage.tsx`（CA 卡、自动清理说明）、`index.css`。
- 脚本/测试：`scripts/verify_evidence_package.py`（含签名校验与 openssl 回退，与包内脚本字节一致）；`backend/tests/test_r4_governance.py`（新增自签名包/篡改签名/换证书/离线脚本验签，共 10 项，pytest 70 passed）；`backend/tests/r4_api_check.py`（扩展至 16 组：强 step-up 合同、默认 3650、锚定+对象锁+坏锚定检测、自建 CA/CA 公钥接口、历史披露回填、Worker 自动留存清理）；`e2e/r4-governance.mjs`（CDP 虚拟通行密钥注册、强 step-up 导出、CA 卡、自动清理说明、手动锚定）。
- 文档：本文件；更新 `README.md`、`docs/README.md`、`CONFIG-DESIGN` §15、`IMPL-NOTES` v1.7、记忆文件。

## 3. 验证结果（2026-12-20）

| 验证 | 结果 |
| --- | --- |
| pytest | **70 passed**（含自建 CA 签名轮转包校验、篡改签名/证书失败、离线脚本验签） |
| 空库迁移 | 新库升级到 `0012_r4_followup`，**44 张表** |
| API 集成 `r4_api_check.py` | **`R4_API_OK` 16 组**：默认 `retentionDays=3650`；强 step-up 拒绝密码令牌、未注册通行密钥 409；转让/留存执行/审计导出需 strong；锚定对象落 `qiyin-audit-anchors` 桶且 `lock_mode=GOVERNANCE`，对象内容与链头一致，Worker 追加第二锚定并携带 `prev_anchor_hash`，伪造错误锚定使 `valid=false` 而 `chain_valid=true`，移除后恢复；证据包含 `manifest.sig/ca-root.pem/signer.pem`，`signature.valid=true`、`files_verified=5`，篡改 `manifest.sig` 验签失败，`/verify/ca` 与 `/verify/ca/root.pem` 可用；历史信封无披露版本时同意绑定当前版本并标记 `disclosure_backfilled=true`；Worker 自动留存清理 `auto=true` 审计并保留原状态/事件 |
| 离线验证 | 主机 `python3 scripts/verify_evidence_package.py`（cryptography）与 `python3 -S ...`（openssl 回退）均 `valid=true, signature.valid=true, files_verified=5`；与包内脚本字节一致 |
| R4 UI E2E | `R4_GOVERNANCE_E2E_OK`：注册虚拟通行密钥→设置页展示自建 CA 卡与自动清理说明→审计页手动锚定→校验显示「已外部锚定」→点击导出 CSV 触发强模式弹窗→通行密钥确认→下载成功；截图 120–127 |
| 既有 E2E 回归（13 个） | flow/advanced/mobile-sign/pages/r2/r2-iter2/r3/r3-iter2/reviewer-signature/field-gate/account-recovery/access-control/integrations 全部通过（邮件类回归临时关闭 DB SMTP 回退 Mailpit，integrations 使用真实配置且无邮件产生，结束后恢复启用） |
| 当前运行态 | DB SMTP `enabled=true`；`params.retentionDays=3650`；配置为默认值（E2E 复位） |

## 4. 残余边界与说明

1. **自建 CA 效力**：根 CA 自签、私钥由 `APP_ENC_KEY` 加密保护并可由系统管理员导出/重建；不进入公共信任库，不具备持牌 CA/可信时间戳/QES 效力。根 CA 轮换/吊销/OCSP/CRL 未实现（签名证书支持到期前自动轮换；旧包以包内证书链+根指纹离线验证）。后续如申请公共 CA 或接入 TSA，可在现有 `manifest.signature` 框架上替换颁发者并保留双签名。
2. **强再认证范围**：当前高风险集合为所有权转让、留存执行（含 dry-run）、审计导出；其余敏感操作仍需密码 step-up。强因子仅通行密钥（Passkey）；短信作为强因子需要先做用户手机号绑定与验证，未在本轮实现（短信目前用于真人验证，而非账号因子）。
3. **外部锚定**：锚定周期为 Worker 每 5 分钟/手动；两次锚定之间的新审计行尚未被外部覆盖（可随时手动锚定）。锚定对象使用 `GOVERNANCE` 保留 3650 天（拥有 bypass 权限的管理员可绕过），非 `COMPLIANCE` 模式；对象锁桶需 MinIO 支持 Object Lock（已实测 `GOVERNANCE` 成功；不支持时自动降级为普通写入并在锚定记录标明 `lock_mode=""`）。本地测试/演示数据产生的锚定对象不可删除（保留期内），属预期。
4. **自动留存**：Worker 每 30 分钟扫描一次且单批最多 100 个信封，清理不可逆；默认 3650 天；如需对客户历史数据立即生效需主动调低 `retentionDays` 或手动执行。存量配置若曾显式设为 0 则保持关闭。
5. **历史回填**：`declined_at` 取自事件 `occurred_at` 文本解析（若历史事件缺失则仍回退 `updated_at`）；披露回填使用工作区最新生效版本，事件/审计标注 `disclosure_backfilled=true`。无法恢复历史上从未记录过的时间信息。
6. **真实终端**：用户已确认真实通道测试成功；本轮 CI/E2E 未重复触发真实短信/外发邮件。
