# 契印（Qiyin）· R3 迭代六：按参与方校验字段配置（外部签署 / 内部审阅 / 内部审批）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER6-001 |
| 版本 | v1.0 |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一~五（均已验收）；`CONFIG-DESIGN-v1.0` §11 |
| 用户要求 | 修改字段设置页点击「下一步」时的校验：按参与方检查字段配置（签署场景检查签字字段，内部文件场景检查审阅或审批字段），确保每个参与方都有对应字段；不再把「签署方必须配置签署人」作为校验条件；内部文件可只做审阅、审批，不因未指定签署人或未配置签署动作阻止进入下一步；同时调整错误提示，并覆盖外部签署、内部审阅、内部审批及缺少字段配置的情况 |

## 1. 背景与问题

此前构建器在字段步骤点击「检查并发送 / 下一步」时仅对 `signer` 校验「至少一个必填字段 + 至少一个签名字段」，同时在构建器（`BuilderPage.buildReview`）与后端发送校验（`envelopes._validate_for_send`）中硬性要求收件人里至少有一位 `signer`。这导致：

1. 纯审阅（`reviewer`）或纯审批（`approver`）的内部文件无法作为合法信封准备/发送；
2. 审阅人、审批人即使没有任何字段，也不会在字段步骤被拦截；
3. 错误提示只围绕「每位签署人至少放置一个签名字段」，无法区分签署、审阅、审批角色。

## 2. 校验规则（最终）

场景由参与方角色自然区分，不新增单独的场景开关/字段：

| 场景 | 参与方角色 | 下一步校验（字段步骤点击「检查并发送」） | 错误提示（可配置文案键） |
| --- | --- | --- | --- |
| 外部签署 | `signer`（签署人） | 该参与方至少拥有 1 个 `signature` 字段 | `builder.fields.signerFieldRequired`：「签署人「{name}」缺少签名字段，请至少放置一个签名字段。」 |
| 内部审阅 | `reviewer`（审阅人） | 该参与方至少拥有 1 个归属于自己的字段（审阅字段） | `builder.fields.reviewerFieldRequired`：「审阅人「{name}」缺少审阅字段，请至少放置一个字段。」 |
| 内部审批 | `approver`（审批人） | 该参与方至少拥有 1 个归属于自己的字段（审批字段） | `builder.fields.approverFieldRequired`：「审批人「{name}」缺少审批字段，请至少放置一个字段。」 |
| 非行动角色 | `cc` / `certified_delivery` | 不要求字段，且后端继续禁止其拥有字段 | — |
| 至少一位行动参与方 | `signer / reviewer / approver` 任一 | 不再要求必须是 `signer`；允许仅审阅或仅审批 | `至少添加一位参与方（签署人、审阅人或审批人）` |
| 缺少字段配置 | 上述角色 | 停留在字段步骤，不进入检查页；错误面板实时列出所有缺失项 | `builder.fields.fieldsRequired`：「请先完成每位参与方的字段配置后再继续。」 |

要点：

- 删除「至少需要一位签署人」「至少保留一位签署人」等签署人强制条件（构建器、后端发送、后端更正、前端更正页）。
- 点击「下一步」时按参与方逐一检查；任一人缺少对应字段则停留在字段步骤，顶部错误面板列出全部缺失参与方；当缺失项被补齐后面板自动消失，再点击即可进入检查页。
- 后端 `_validate_for_send` 同步执行按角色的字段校验（签署人须有签名字段、审阅人/审批人须有归属字段），保证公共 API、模板发送与界面一致；更正接口改为「至少保留一位参与方（签署人、审阅人或审批人）」。
- 无数据库结构变更（沿用迁移 `0009_fields_signing`）；新增/更新文案键已在 `config/default-config.json` 与前端 `frontend/default-config.json`、`frontend/public/default-config.json` 同步，旧数据库配置缺键时前端以内置回退文案兜底。

## 3. 涉及文件

- 后端：`backend/app/routers/envelopes.py`（`_validate_for_send` 按角色字段校验与移除签署人强制、更正校验）。
- 前端：`frontend/src/pages/BuilderPage.tsx`（新增 `participantFieldIssues` 统一校验、下一步拦截与错误面板、移除签署人强制校验）、`frontend/src/pages/CorrectPage.tsx`（更正页不再要求必须有签署人）。
- 配置：`config/default-config.json` 及前端两份副本：`builder.fields.fieldsRequired`、`builder.fields.signerFieldRequired`、`builder.fields.reviewerFieldRequired`、`builder.fields.approverFieldRequired`，更新 `builder.recipients.emptyDesc`、`builder.fields.noRecipientHelp`、`builder.fields.signatureRequired`。
- 测试：`backend/tests/test_reviewer_signing.py`（更新夹具并新增外部签署、内部审阅、内部审批、缺少字段/无行动参与方用例）；`e2e/reviewer-signature.mjs`（审阅人放入一个字段以符合新规则）；新增 `e2e/field-gate.mjs`（三种场景界面拦截→补字段→发送）。

## 4. 验收结果（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 `docker compose exec -T api pytest -q` | **55 passed**（新增 4 项：外部签署签名字段必填与人通过、仅审阅无签署人、仅审批无签署人、至少一位行动参与方及混合缺失） |
| 新 E2E `node e2e/field-gate.mjs` | `FIELD_GATE_E2E_OK`：内部审阅缺审阅字段被拦截并提示「审阅人「审阅人甲」缺少审阅字段」→ 放置字段 → 进入检查并成功发送（无签署人）；内部审批缺审批字段被拦截并提示「审批人「审批人乙」缺少审批字段」→ 放置字段 → 发送成功；外部签署缺签名字段被拦截并提示「签署人「签署人丙」缺少签名字段」→ 放置签名 → 发送成功；截图 108–110 |
| 回归 E2E | `reviewer-signature`（审阅人补字段后通过）、`flow`、`advanced`、`mobile-sign`、`pages`、`r2`、`r2-iter2`、`r3`、`r3-iter2`、`account-recovery`、`integrations` 全部通过（邮件相关回归期间临时停用数据库 SMTP 回退 Mailpit，完成后已恢复启用） |
| 迁移 | 无新迁移；head 保持 `0009_fields_signing` |

## 5. 说明与限制

1. 审阅人/审批人字段指归属该参与方的任意字段类型（当前模型无独立「审阅/审批字段类型」）；审阅/审批动作仍由既有确认界面完成，字段为必填时该参与方完成前需填写。
2. 内部文件仅审阅或仅审批时仍至少需要一位行动参与方（签署人/审阅人/审批人）；仅抄送或仅需查看的空操作信封仍被拒绝。
3. 权限、路由、证据链、配置驱动结构与既有角色行为不变；未新增合规声明。
