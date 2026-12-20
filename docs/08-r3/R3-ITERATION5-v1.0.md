# 契印（Qiyin）· R3 迭代五：审阅人角色、字段拖拽/日期格式、DocuSign 风格签章与前序签署预览

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER5-001 |
| 版本 | v1.0 |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一~四（均已验收）；`CONFIG-DESIGN-v1.0` §10 |
| 用户要求 | ①新增审阅人角色 `reviewer`；②字段步骤可删除可修改/全部可拖拽、日期多格式且默认完整 UTC 时间、下一步校验签名字段；③参考 DocuSign 两种样式优化签名，元素 1:1 复刻、首行改 `ElectronicSigned by:` 并新增邮箱行；④后续签署方预览前序签署效果；⑤修复下载 PDF 缺少电子签名，呈现为 PDF 软件可识别的电子签名形式 |

## 1. 需求落地对照

| # | 要求 | 实现结果 |
| --- | --- | --- |
| 1 | 新增审阅人 `reviewer`，其他角色/权限/流程不变 | 新增行动角色：`ACTION_ROLES={"signer","approver","reviewer"}`，审阅人参与路由轮次，需登录、同意披露并点击「确认已审阅」后完成（无需签名字段）；证书、模板、更正、通知、角色映射标签全部支持；`signer/approver/cc/certified_delivery` 行为未改 |
| 2 | 新字段可删可改；全部字段拖拽定位；日期多格式默认 UTC 完整时间；下一步校验签名字段 | 构建器：字段面板支持**拖拽到纸面**（HTML5 drag/drop）及点击放置；已放置字段可指针拖动定位、右下角缩放、属性面板改标签/格式/选项并删除；修复「放置后仍处于布点模式导致新字段无法拖动」问题（放置后自动退出布点模式，非布点模式点击/拖动已放置字段）。日期字段新增 `date_format` 属性（10 种格式，默认 `YYYY-MM-DD HH:mm:ss UTC`，含年/月/日/时/分/秒与 UTC），新字段默认取自 `fieldDefinitions.date.dateFormat`。点击「检查并发送/下一步」若存在未放置签名字段的签署人：前端拦截停留在字段步骤并显示缺少签名的签署人清单；后端发送校验同步强制每位 `signer` 至少 1 个 `signature` 字段 |
| 3 | DocuSign 两种签名样式 1:1 复刻 + `ElectronicSigned` + 邮箱行 | 新增两种签名外观 `signature_style`：`standard`（普通模块：蓝色圆角左括线 + `ElectronicSigned by:` + 手写签名 + 邮箱 + 底部 32 位参考 ID）与 `detailed`（详细/Part 11 风格：左括线 + 蓝色盾牌图标 + `ElectronicSigned by:` + 手写签名 + 签名者名称/邮箱/签名原因/签名时间 + 参考 ID）；构建器签名属性可选样式（选 detailed 自动加高字段），签署页预览与最终 PDF 使用同一版式（前端 SVG / 后端 ReportLab 矢量绘制） |
| 4 | 后续签署方预览前序签署效果 | 签署上下文新增 `prior_fields`：同一信封中**已完成**的其他参与方字段（数值、已填日期、签名/首字母图片与签名元数据）；后续签署人及抄送/需查看方在文档对应位置只读叠加显示前序签名章与已填值；新增 `GET /api/v1/signing/prior-signatures/{asset_id}` 仅对已登录签署会话提供同信封前序签名图片 |
| 5 | 修复下载 PDF 缺少电子签名 | **根因**：`pdf_service._make_overlay` 用 `canvas.drawImage(io.BytesIO(bytes), …)` 绘制签名图片，ReportLab 实际要求文件名或 `ImageReader`，抛出 `TypeError` 后被 `except Exception: pass` 吞掉，导致合并 PDF 只有文字/日期没有签名图片。已改用 `ImageReader(io.BytesIO(bytes))` 并记录告警不再静默；同时将签名升级为矢量签名章（图片+文字均写入页面内容流、可按文本提取、在系统/第三方 PDF 阅读器均可见），已用 Qt/PDF 渲染核验 |

## 2. 审阅人（reviewer）语义与接入点

- 归类：行动角色（`backend/app/routing.py`），与签署人/审批人同轮次并行或按 `routing_order` 顺序阻塞；不分配字段也可完成，若分配字段则同样受字段校验。
- 签署流程：`/sign` 进入 → 访问验证（如配置）→ 同意披露（与签署人一致）→ 只读查看文档并可预览前序签署 → 点击「确认已审阅」→ 确认弹窗 → 完成；拒绝时沿用拒绝流程并终止信封。
- 界面：`SigningPage` 识别 `reviewer`，右侧显示「审阅确认」说明卡，主按钮/确认按钮显示「确认已审阅」，完成后状态页显示「已完成审阅」。
- 其他：`schemas.RecipientIn` 支持 `reviewer`；模板快照与 `/templates/.../use` 校验支持 `reviewer`；更正页可新增审阅人；证书角色标签「审阅人」；`config/default-config.json` 的 `dataMappings.roles.reviewer="审阅人"`，前端内置兜底同步。

## 3. 字段、日期格式与签名样式配置

### 3.1 数据模型与迁移

迁移 `0009_fields_signing`（幂等，现有库升级与空库 40 表均验证）：

| 表 | 新列 | 默认 |
| --- | --- | --- |
| `envelope_fields` | `date_format varchar(40)` | `YYYY-MM-DD HH:mm:ss UTC` |
| `envelope_fields` | `signature_style varchar(16)` | `standard` |

`FieldIn` 新增可选 `date_format` / `signature_style`；`serializers.field_dict`、模板快照、签署上下文、模板实例化均透传并做白名单校验（非法值返回 422 字段路径错误）。

### 3.2 日期格式选项（`backend/app/field_formats.py` / `frontend/src/lib/fieldOptions.ts` 同一清单）

`YYYY-MM-DD HH:mm:ss UTC`（默认）、`YYYY年MM月DD日 HH:mm:ss`、`YYYY年MM月DD日`、`YYYY-MM-DD HH:mm:ss`、`YYYY-MM-DD HH:mm`、`YYYY-MM-DD`、`YYYY/MM/DD HH:mm:ss`、`YYYY/MM/DD`、`MM/DD/YYYY`、`DD/MM/YYYY`。

- 含 `UTC` 的格式固定按 UTC 渲染；其余按签署人浏览器时区（`SigningSession.timezone`，默认 `Asia/Shanghai`）。
- 签署页上下文为每个日期字段提供 `date_preview`；完成签署时由 `format_date_value` 逐字段生成值并写入 `field_values`；PDF 合并直接绘制存储值。
- 配置中心「字段定义 → date」可配置新字段默认格式（`fieldDefinitions.date.dateFormat`）；构建器属性面板可为单个日期字段切换格式。

### 3.3 签名样式与参考 ID

- `fieldDefinitions.signature.signatureStyle` 可配默认 `standard`/`detailed`；构建器签名字段属性可切换，切换为 `detailed` 时自动加高字段以容纳 5 行信息。
- 参考 ID：`SHA-256("qiyin-signature:{envelope_id}:{recipient_id}")` 前 32 位大写十六进制（形如 DocuSign ID），签署上下文 `recipient.signature_id` 与 PDF 同源计算。
- 签名原因：签署人/审批人「我批准此文档」，审阅人「我已审阅此文档」；签名时间：UTC `YYYY/MM/DD | HH:mm UTC`。
- 前端 `components/SignatureStamp.tsx`（SVG，`data-style` 便于测试）用于签署页叠加层与签名预览；后端 `pdf_service.draw_signature_stamp` 以矢量路径 + `CJK_FONT` 文本 + 签名图片绘制到合并 PDF 页面内容流并裁剪到字段框内。

## 4. 前序签署预览

- `GET /api/v1/signing/context` 新增：
  - `prior_fields`：已完成其他参与方的字段与签名元数据（`signature.url/asset_id/recipient_name/recipient_email/recipient_role/reason/time_text/signature_id`）；
  - `recipient.signature_id/signing_reason`、`timezone`、日期 `date_preview`、字段 `date_format/signature_style`。
- `GET /api/v1/signing/prior-signatures/{asset_id}`：校验签署会话、阶段（`active/completed_waiting/completed/cc_current`）、资产属于同信封且为其他参与方的有效签名/首字母，返回 `image/png`（`private, no-store`）。
- 前端 `PriorFieldBox` 在活动签署页与抄送/需查看副本页的 PDF 叠加层只读显示前序签名章、首字母、日期与文本；不拦截当前参与方字段交互；字段来自前序已完成参与者，未完成者不显示。

## 5. PDF 电子签名修复说明

- 修复点：`backend/app/pdf_service.py` `_make_overlay` 原错误使用 `io.BytesIO` 作为 `drawImage` 入参 → `ImageReader`；`initial` 与 `signature` 均已修复；异常仅记录日志。
- 最终合并 PDF 中：每份签名作为可见电子签名章写入页面内容流（非可移除注释、非空白），文本（`ElectronicSigned by:`、邮箱、姓名/原因/时间、参考 ID）可由 PDF 文本提取读取，签名图片为嵌入 Image XObject；`qpdf/pdf.js/QuickLook(macOS)` 渲染验证可见。
- 已有完工信封的合并 PDF 属不可变证据产物（哈希记录于证书与证据链），不回写历史产物；修复对后续完成的信封生效。

## 6. 验收结果（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 `docker compose exec -T api pytest -q` | **51 passed**（新增 `test_reviewer_signing.py`：审阅人路由阻塞、日期格式与默认 UTC、参考 ID/原因/时间、PDF 两种签名样式与 initial 图片均嵌入、缺少签名发送校验） |
| API 集成 | `SIGNING_PDF_INTEGRATION_OK`：缺少签名发送 422（含「签名字段」）；审阅人完成前不激活下一顺序签人；审阅人完成无需签名；后续签人 `prior_fields` 含前序签名+UTC 日期、`prior-signatures` 返回 PNG；下载合并 PDF 文本含 2×`ElectronicSigned by:` 与双方邮箱、2 张签名图片、`签名时间：2026/12/19 \| 11:51 UTC` |
| 新 E2E `node e2e/reviewer-signature.mjs` | `REVIEWER_SIGNATURE_E2E_OK`：构建器出现「审阅人」角色；无签名点击检查被拦截（截图 99）；从字段面板拖日期到纸面、默认格式 UTC、切换格式；新增文本字段改标签并删除；签名字段放置后可拖动；切换到 detailed 自动加高；审阅通过后发送；签署人 1 标准签名章含 `ElectronicSigned by:`+邮箱；审阅人无签名确认审阅；签署人 2 预览前序签名章+UTC 日期（截图 106）并采用 detailed 签名章；下载合并 PDF 47,970 字节（`%PDF-`）；截图 99–107 |
| 回归 E2E | `flow / advanced / mobile-sign / pages / r2 / r2-iter2 / r3 / r3-iter2 / account-recovery / integrations` 全部通过（邮件相关回归期间临时停用数据库 SMTP 回退 Mailpit，结束后恢复启用） |
| 迁移 | 现有库升级到 `0009_fields_signing`；空库 `alembic upgrade head` 40 表成功，`envelope_fields` 含 `date_format`、`signature_style` |
| 渲染走查 | `/tmp/qiyin_e2e_combined.pdf` 经 QuickLook 渲染：标准与详细签名章均可见，蓝括线/盾牌/`ElectronicSigned by:`/签名/邮箱/ID/名称/原因/时间完整；`qlmanage` 预览图与截图 99–107 已检查 |

## 7. 已知限制与后续

1. 签名章为可见电子签名形式（矢量文本 + 嵌入图片写入页面内容流），**不是**持牌 CA/TSA 签发的密码学数字签名（不宣称 PAdES/QES/Adobe 签名面板“已验证签名”状态）；若需 PDF 软件签名面板显示有效数字签名，需引入 CA 证书与 PDF 数字签名库并纳入合规采购评审。
2. 历史已完成信封的合并 PDF 不可变，不自动重绘；仅新完成的信封使用新签章版式。
3. `detailed` 样式信息较多，需较高/较宽的字段框（选择样式时自动加高，仍建议设计器适当调整）；过小尺寸下文字按比例缩小。
4. 前序预览仅展示已完成的其他参与方；同轮次未完成参与方的空字段不显示；附件文件名不在前序叠加层显示（最终 PDF 证书列出附件）。
5. 审阅人无独立功能开关（作为基础角色始终可用）；如后续需要权限级控制可在配置中心新增开关并门禁。
