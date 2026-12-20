# R4 跟进修复：字段校验、合并证书与 PDF 数字签名、阅读附件、空标题、查看权限与全量查看/下载审计（v1.0）

日期：2026-12-20
范围：用户提出的 5 项问题/需求 + 所有查看/下载操作审计；迁移 `0013_reading_attachments`。

## 1. 逐项交付

### 1.1 每位签署人必须有签名字段的校验
- 复核：前端 `participantFieldIssues()` 与后端 `_validate_for_send()` 对多签署人逐人校验签名字段；新增 `r4-followup.mjs` 覆盖「两位签署人只放一个签名字段」：前端停留字段步骤并提示「签署人乙缺少签名字段」，直接调用 `POST /send` 返回 `422 validation_failed`。
- 补齐缺口：**更正保存** `PUT /correction` 此前未做参与方字段校验；现对更正后保留的签署人（需 signature）、审阅人/审批人（需自有字段）逐人校验，缺失时 `422` 并保留未提交状态。
- 原有单一签署人/内部审阅/内部审批校验保持（`field-gate.mjs` 回归通过）。

### 1.2 完成合并 PDF：合并完成证书 + 自建 CA PDF 数字签名
- **合并证书**：Worker `generate_artifacts()` 先构建签署正文合并 PDF（`signed_docs_sha256`），生成完成证书（引用正文哈希），用 `append_pdf_pages()` 将证书页追加到正文之后，再对整份文件生成数字签名；`combined_pdf` 现同时包含正文、证书与数字签名，`certificate_pdf` 仍单独保留。证书文案更新为「签署正文合并 PDF SHA-256（追加本证书及数字签名前）」。
- **PDF 数字签名**：新增 `backend/app/pdf_signing.py`：
  - 通过 pikepdf 写入不可见 AcroForm 签名字段（`/FT /Sig`、`/Filter /Adobe.PPKLite`、`/SubFilter /adbe.pkcs7.detached`、`/ByteRange`、8192 字节 `/Contents` 占位、`/SigFlags 3`）。
  - 以自建 CA 的签名证书 + 私钥生成分离式 CMS SignedData（RSA-PKCS1v15 + SHA-256，含签名证书与根证书），按 `ByteRange` 覆盖除 `/Contents` 十六进制串以外的全部字节；证书/密钥沿用 `ca_service`（AES-GCM 加密存储）。
  - 数字签名可被 Adobe Reader/Acrobat 识别为 PDF 数字签名并用公钥验证完整性；**证书链为自建 CA，不被公共信任库信任**，Acrobat 会提示“签名有效性未知/证书不受信任”，需导入根证书方可显示受信任；不构成持牌 CA/QES。
  - `generate_artifacts` 记录 `artifact.generated` 元数据（`pdf_signature.present/valid/subfilter/fingerprints/self_built_ca`）；签名失败时退回合并未签名版本并记录告警（不阻断证书生成）。
  - `POST /envelopes/{id}/artifacts/retry` 会自动识别旧版未签名合并 PDF 并入队强制重生成；已对用户工作区现有 5 个已完成信封重生成（含最新信封，合并 PDF 页数增加证书页，`openssl cms -verify` 通过）。
- 验证：单测 `test_r4_followup.py` 用 OpenSSL `cms -verify` 验证签名与证书链、篡改检测；E2E 下载合并 PDF 包含 `/adbe.pkcs7.detached` 与 `/ByteRange`，页面数 = 正文 + 证书，文件增大；OpenSSL 校验 `CMS Verification successful`。

### 1.3 发起人「阅读附件」（无需签字，供各签署人打开阅读）
- 数据：新增表 `envelope_reading_attachments`（迁移 `0013_reading_attachments`，空库 45 表）；配置新增 `features.readingAttachments`、`params.maxReadingAttachments=10`、`params.maxReadingAttachmentMb=10`，支持配置中心管理。
- 发起阶段：
  - `POST /api/v1/envelopes/{id}/reading-attachments`（草稿、发起人、CSRF；支持 PDF/DOCX/PNG/JPG/WEBP/TXT，上限数量/大小；魔数校验；开启 `attachmentScanning` 时同步 ClamAV 扫描，infected 拒绝、扫描不可用 503；写 `reading_attachment.uploaded` 审计）。
  - `DELETE /api/v1/envelopes/{id}/reading-attachments/{att_id}`（仅草稿；写 `reading_attachment.deleted` 审计）。
  - `GET /api/v1/envelopes/{id}/reading-attachments/{att_id}/file?download=1`（按信封查看权限；写 `viewed/downloaded` 审计）。
  - 构建器文档步骤新增「阅读附件（无需签字）」区块：上传/列表/删除、数量与大小提示；无字段也能添加。
- 签署阶段：
  - 签署上下文（active 阶段且已通过验证/同意）返回 `reading_attachments`；签署页右侧新增「阅读附件」卡片，点击在顶层新页打开（`GET /api/v1/signing/reading-attachments/{att_id}`），不要求放置/填写字段。
  - 该接口按签署阶段/验证/同意/披露限制访问；completed 后遵循查看权限控制（需查看授权），并写 `reading_attachment.viewed/downloaded` 审计（actor_type=recipient，含姓名/邮箱/角色与附件/信封信息）。
  - 详情页「阅读附件」面板展示打开/下载入口（按权限），同样记录审计。
  - 留存清理删除阅读附件行/引用/独占对象；证据包/证书不强制纳入阅读附件。
- E2E：发起人上传 `clean-attachment.txt`，签署页显示并可打开；审计记录 `reading_attachment.uploaded` 与 `reading_attachment.viewed`（可识别发起人与签署人邮箱/姓名、文件名与信封名）。

### 1.4 新建信封不预设信封名
- 后端 `POST /envelopes` 默认 `title=""`（不再填充「未命名信封」）；空标题时 `email_subject=""`。
- 模型默认值改为 `""`；新建后前端标题输入为空并显示占位符「请输入信封名称」，不再自动回填「未命名信封」；输入标题时若邮件主题为空自动生成「请签署《标题》」。
- 发送校验新增：信封名称为空返回 `422`（`path=title`，提示「信封名称不能为空，请先填写信封名称」）；构建器检查步骤同样提示。
- 已有历史信封标题不变；模板/批量流程保留其原有标题来源。

### 1.5 查看权限回归修复 + 全量查看/下载审计
- **权限根因**：`access_mode` / `can_manage_envelope` / `visibility_clause` 此前把 `handover_user_id == 当前用户` 直接视为可查看/可管理；用户最新信封的签署人同时是交接受让人，因此即使发起人仍在职也能直接查看/下载。按原设计交接人只是发起人离职/停用后的兜底审批人，现调整为：
  - `sender_is_active()` 存在活跃且未停用的发起人成员身份时，交接受让人**不**获得直接查看/管理权限，也不出现在列表；必须按查看申请流程由发起人审批（或其他已批准授权）。
  - 发起人离职/被停用（无有效成员关系或 suspended）后交接人自动生效查看/管理与申请审批。
  - E2E 验证：同时是签署人与交接人的工作区成员在发起人在职时访问详情显示权限申请页，`GET /envelopes/{id}`、下载产物均返回 `403`；既有查看申请同意/拒绝/交接流程回归通过。
  - 单测更新 `test_access_control.py`（`manage_allowed(..., sender_active=True/False)` 矩阵）并新增可见性 SQL 编译校验。
- **全量查看/下载审计**：
  - 信封详情 `GET /envelopes/{id}`、公共 API `GET /public/envelopes/{id}` → `envelope.viewed`；签署页进入 `signing.link_opened`、`POST /signing/viewed` → `envelope.viewed`（recipient）。
  - 文档文件 `GET /envelopes/{id}/documents/{doc_id}/file` → `document.viewed`/`document.downloaded`（按 `download`），签署文件 `/signing/documents/{doc_id}/file` → `document.viewed`。
  - 附件字段下载、产物下载（工作区/公共 API/签署会话）、证据包导出、阅读附件上传/删除/查看/下载、签署字段附件下载：均在原 action 上补充元数据或新增动作。
  - 每条记录含 `workspace_id`、`actor_type/actor_id`、`resource_type/resource_id`、`request/ip/ua` 及 `meta`（信封 ID/标题、文件名/文档名/附件 ID/产物 kind、MIME/大小/SHA-256、下载方式、阶段、actor_name/actor_email/recipient 信息）。
  - 审计列表 API 补全：`actor_name/actor_email` 对 user/recipient/api_key 均解析；新增 `object_label`（文件名 · 信封标题/标题/kind）；审计页「操作者」列显示姓名 + 邮箱，「资源」列显示资源类型/ID + 对象标题；导出 CSV/JSON 自动包含这些字段。
  - 审计链触发器/哈希链保持不变；新增写入全部走 `add_audit` 并同步链计算。

## 2. 变更文件

- 后端：`models.py`、`schemas.py`（未新增 schema 类）、`config_service.py`、`access_service.py`、`serializers.py`、`retention_service.py`、`worker.py`、`pdf_service.py`、`pdf_signing.py`（新）、`routers/envelopes.py`、`routers/signing.py`、`routers/misc.py`、`routers/developer.py`、`routers/comments.py`、`routers/templates.py`、`routers/access.py`（未改，依赖 access_service）。
- 迁移：`backend/migrations/versions/0013_reading_attachments.py`。
- 前端：`components/PdfCanvas.tsx`（前次已修复，本次保留）、`pages/BuilderPage.tsx`、`pages/SigningPage.tsx`、`pages/EnvelopeDetailPage.tsx`、`pages/AuditPage.tsx`、`lib/types.ts`、`config/ConfigProvider.tsx`、`index.css`、`config/default-config.json` 及两份前端副本（`src/config` 副本通过构建）。
- 测试：`backend/tests/test_access_control.py`、`backend/tests/test_r4_followup.py`（新）、`e2e/r4-followup.mjs`（新）。
- 文档：本文件、README、docs/README、CONFIG-DESIGN §17、IMPL-NOTES v2.0、项目记忆。

## 3. 验证结果

- 后端单测：**74 passed**（新增 4 项：阅读附件配置默认、合并+PDF 签名/OpenSSL 验签/篡改、非法输入拒绝、交接可见性 SQL）。
- `tests/r4_api_check.py`：`R4_API_OK`（16 组）通过。
- E2E：新增 `R4_FOLLOWUP_E2E_OK`（标题空值/手输、阅读附件上传与签署页打开、多签署人签名校验 UI+后端、合并 PDF 含证书+数字签名标记、审计操作者/对象识别、在职发起人下交接签署人 403）；既有 16 个 E2E 全部回归通过（含 access-control、reviewer-signature、flow、r4-governance、menu-navigation、pdf-hidpi、integrations）。
- 空库迁移：升级至 `0013_reading_attachments`，**45 张表**；当前库升级成功；配置版本 220（含新开关/参数/文案）。
- PDF 校验：E2E 与既有信封重生成产物 `openssl cms -verify` 成功（`CMS Verification successful`），`/ByteRange`、`/SubFilter /adbe.pkcs7.detached`、证书页合并（3/4 页）；最新用户信封产物已更新。
- 运行态：8 容器运行，SMTP `enabled=true`，前端 `index-BTbfOJYa.js`（随后如需再构建以最终 dist 为准）。

## 4. 边界与说明

- PDF 数字签名使用自建 CA；Adobe Reader/Acrobat 可识别为数字签名并验证文档未被篡改，但因根证书不在公共信任库会提示证书不受信任/签名有效性未知；导入设置页可下载的根证书为受信任身份后可消除警告。**不宣称** 公共 CA、时间戳或 QES。
- 旧已完成信封若未自动重生成，可调用产物重试接口（`POST /envelopes/{id}/artifacts/retry`）自动识别旧版并强制重生成；已为用户工作区现有 5 个完成信封重生成，其余历史测试信封未批量重写（保持历史产物不可变原则）。
- 阅读附件不进入完成证书清单/证据包强制项；仅在草稿阶段上传/删除，发送后冻结为只读；completed 后签署人访问遵循查看权限控制。
- `GET /envelopes/{id}`、签署上下文等详情的查看审计会随每次详情加载写入；列表浏览未逐条记录，避免高频噪音。
- 多签署人字段校验已在 UI 与后端回归；更正路径新增同样校验，但未单独编写 UI 用例（由后端路径校验覆盖）。
