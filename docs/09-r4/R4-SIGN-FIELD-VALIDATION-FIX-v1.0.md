# R4 修订：签署方签名字段校验口径统一与签署确认去手写化（v1.0）

日期：2026-12-20
状态：已实施并通过回归

## 1. 需求口径（用户确认）

- **签署方**：签字人（signer）、审阅人（reviewer）、审批人（approver）三类角色的合集；抄送人（cc）、需查看方（certified_delivery）不属于签署方，不参与字段校验。
- **字段校验**：信封内**每一位签署方**都必须至少拥有 1 个归属自己的 `signature`（签名）类型字段，三类角色统一执行同一规则；仅放置文本/日期/审批意见等非签名字段不算满足。
- **校验时机**：只在发起人点击「检查并发送」时校验一次；不在拖拽、删除、切换参与方时实时校验；编辑后清除上次提示，下次点击重新校验。后端发送接口与更正提交接口保留同一标准的服务端兜底校验。
- **签署页**：审阅人只需「确认已审阅」确认项；审批人只需「同意/拒绝 + 审批意见」确认项；签字人同样不强制手写签名，可使用邮箱验证码（首选）/短信验证码/第三方 OTP 验证身份后完成签署确认。手写签名变为可选。

## 2. 实现变更

### 2.1 字段校验
- `backend/app/routers/envelopes.py`
  - `_validate_for_send`：删除按角色区分的「签署人需签名 / 审阅人需审阅字段 / 审批人需审批字段」规则，改为 `ACTION_ROLES` 逐人校验 `signature` 字段，提示 `请为{角色} {name} 至少放置一个签名字段`。
  - 更正保存路径同样改为统一规则，提示 `请为{角色} {name} 至少保留一个签名字段`。
- `backend/app/routing.py`：新增 `ROLE_LABELS`。
- `frontend/src/pages/BuilderPage.tsx`
  - `participantFieldIssues` 统一为每位签署方至少有 1 个 `signature` 字段。
  - 校验结果改为点击「检查并发送」时计算的快照状态 `fieldGateIssues`；渲染时不再实时计算。字段/参与方变化或切换步骤即清空旧快照，下次点击重新校验。
- 配置文案（`config/default-config.json` 及 frontend 两份副本）：审阅人/审批人提示改为「缺少签名字段，请至少放置一个签名字段。」；DB 活动配置升至 version 221 同步文案。

### 2.2 签署确认不强制手写签名
- `backend/app/routers/signing.py`
  - `POST /signing/complete`：`signature`/`initial` 字段不再因未采用手写签名而报错；完成时若对应 kind 无有效 `SignatureAsset`，自动生成电子签名记录（`render_typed_signature(recipient.name)` 生成 PNG → MinIO、`SignatureAsset(method="confirmed")`、记录 `ObjectReference`、写入 `recipient.signature_generated` 事件并在 `recipient.completed` 中标注 `auto_signatures`）。
- `backend/app/pdf_service.py`：`render_typed_signature` 对中文姓名优先使用容器内 `wqy-microhei.ttc`，避免中文显示为方框。
- `frontend/src/pages/SigningPage.tsx`：签名字段/首字母字段不再阻塞完成；未手写时显示「未手写签名（可选，确认时自动生成电子签名）」及说明；进度与确认摘要同步；审阅人提示改为「无需手写签名」。
- 配置文案新增 `signing.optionalSign`、`signing.optionalSignHelp`，更新 `signing.reviewerHelp`。

## 3. 验证

- 单测：`docker exec wkbd10-esign-api python -m pytest -q` → 72 passed（更新 `tests/test_reviewer_signing.py` 为统一规则用例）。
- API 验收：`tests/r4_api_check.py` → `R4_API_OK 16 groups verified`（`create_and_send` 为所有 `ACTION_ROLES` 分配签名字段）。
- E2E：
  - `e2e/field-gate.mjs`：审阅人/审批人/签字人三类角色缺签名字段均被拦截（含「仅文本字段仍被拦截」）、补充签名字段后通过；校验后编辑清除旧提示（非实时）；`FIELD_GATE_E2E_OK`。
  - `e2e/reviewer-signature.mjs`：审阅人仅文本字段被拦截、补 signature 字段后通过；审阅人未手写签名直接「确认已审阅」成功，合并 PDF 出现审阅人电子签名；`REVIEWER_SIGNATURE_E2E_OK`。
  - `e2e/r4-followup.mjs`：多人签署方校验、阅读附件、数字签名、审计、交接权限回归通过；`R4_FOLLOWUP_E2E_OK`。
  - 回归：`flow`、`r4-governance`、`mobile-sign`、`access-control` 全部通过。
- 运行环境：8 容器运行中；DB 配置 version 221；SMTP 集合设置已恢复 `enabled=true`。

## 4. 说明与边界

- 短信验证码与第三方 OTP 尚未接入签署访问验证选项（当前为无需验证 / 访问码 / 邮箱验证码）；本次将手写签名改为可选，邮箱验证码可作为首选签署确认方式，短信/第三方 OTP 需后续单独接入。
- 自动生成的电子签名按验证后的参与方姓名生成键入式签名图，并写入事件链；手写签名仍可通过原有「采用签名」流程覆盖。
