# DocuSign 电子签名签署逻辑调研

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-RESEARCH-001 |
| 版本 | v0.1（调研定稿，待评审） |
| 日期 | 2026-12-19 |
| 适用产品 | 契印（Qiyin，暂定名）电子签名系统 |
| 调研范围 | DocuSign eSignature 核心对象、路由、签署仪式、完成后证据、异常操作；不含 CLM、Notary、支付等扩展产品 |

> 说明：本文仅用于理解并复刻电子签名的业务逻辑，不复制 DocuSign 的商标、界面素材或源代码。所有官方来源见文末。

## 1. 结论摘要

1. **信封（Envelope）是事务聚合根**，不是单个 PDF。它同时承载文档、收件人、字段、路由顺序、消息、状态与证据链。
2. **Recipient（收件人）+ Tab（字段）构成待办**。每个收件人被分配角色和字段；当轮收件人完成全部必填字段后，才触发路由推进。
3. **路由由 `routingOrder` 决定**：相同序号为并行组；当前最小序号组中所有“需行动”收件人完成后，才进入下一序号组；不设顺序时所有人并行收到。
4. **发送即冻结**：草稿阶段可自由编辑；发送后文档与字段成为证据的一部分，只能通过受控的 Correct / Void 流程变更，且全部变更必须进入历史。
5. **完成不是“最后一个签名落笔”**，而是：所有必办收件人完成 → 生成最终文档与 Certificate of Completion（完成证书）→ 通知所有参与人。
6. **证据链是产品核心价值**：谁、以何种身份验证方式、在何时、从何 IP/设备、对哪个文档哈希、做了什么动作，均须可按时间线复现。

## 2. 核心对象模型（官方定义归纳）

```
Envelope
├── Documents (1..n)            # 原始文件 + 顺序 + 哈希 + 页数
├── Recipients (1..n)           # role + routingOrder + status + auth
│   └── Tabs / Fields (0..n)    # 类型 + 定位 + 必填/只读 + 归属收件人
├── Settings                    # 主题、消息、提醒、到期、签署选项
└── Evidence                    # 事件历史、完成证书、审计轨迹
```

| 对象 | DocuSign 语义 | 对复刻的启示 |
| --- | --- | --- |
| Envelope | 一次签署交易的整体容器，含文档、发送者、收件人及其 Tabs、状态 | 以 Envelope 为一致性边界与权限边界 |
| Document | 信封内的一份文件；上传后平台转为 PDF 保存；可有顺序 | 保存不可变原件、SHA-256、转换后的 PDF 与页数 |
| Recipient | 收件人；有类型（Signer、Carbon Copy、Certified Delivery、Editor、Agent 等） | R1 聚焦 Signer / Approver / CC，其他角色排期 |
| Tab | 收件人需要输入或系统计算的位置；有类型、定位、校验 | 采用归一化坐标，字段归属收件人，支持必填/只读/预填 |
| Routing Order | 收件人的顺序号；同号为并行；省略顺序时全部并行 | 路由引擎按“最小待办序号组”推进 |
| Status | 收件人状态与信封状态分离；收件人状态驱动信封状态 | 两层状态机，禁止只存一个总状态 |

### 2.1 收件人类型

官方列出的主要类型：Signers（Needs to Sign）、Carbon Copies（Receives a Copy）、Certified Deliveries（Needs to View）、Editors（Allow to Edit）、Agents（Specify Recipients）、Intermediaries（Update Recipients）、In Person Signers、Notaries、Electronic Seals、Witnesses。

本产品 R1 仅实现：

- **Signer（签署人）**：必须完成全部必填字段并完成签署动作。
- **Approver（审批人，扩展角色）**：必须明确选择“同意”或“拒绝”并填写审批意见；属本产品为常见业务增加的显式角色，DocuSign 中通常由 Signer + Approve tab 表达。
- **CC（抄送人）**：不阻塞流程；轮到自己所在的 routingOrder 时收到副本，完成后收到最终副本。

R1 不实现：Certified Delivery（需查看且阻塞完成）、Editor、Agent、Intermediary、In Person、Witness、Notary、Electronic Seal；在路线图中列为 P1/P2。

### 2.2 字段/Tab 类型

DocuSign 的 Tab 既表示输入位置，也表示输入类型，可通过固定坐标、AutoPlace 锚点、PDF 表单域转换三种方式定位。

R1 字段集合：

| 类型 | 输入方式 | 必填策略 | 备注 |
| --- | --- | --- | --- |
| Signature | 绘制 / 键入采用样式 / 上传图片 | 是（由发送者设为必填） | 首次使用需“采用签名” |
| Initial | 同上 | 可选必填 | 可与签名分别采用 |
| Date Signed | 系统自动填充 | 自动 | 以服务端时间与收件人时区展示 |
| Text | 单行文本 | 可配必填 | 支持最大长度、正则校验 |
| Email | 单行邮箱 | 可配必填 | 邮箱格式校验 |
| Number | 数字 | 可配必填 | 可选 min/max |
| Checkbox | 勾选 | 可配必填 | 勾选即 true |
| Radio | 单选组 | 可配必填 | 同组共享组名 |
| Dropdown | 下拉单选 | 可配必填 | 发送者配置选项 |
| Approve / Decline | 审批动作 | 审批人必办 | 本产品显式动作，不占文档坐标 |

## 3. 状态机

### 3.1 收件人状态（官方口径）

`created`（草稿）→ `sent`（已通知，待处理）→ `delivered`（已查看文档）→ `signed`（临时：必填项已完成）→ `completed`（动作完成）；旁路：`declined`、`autoresponded`、`faxpending`。本产品省略 `faxpending`，保留 `autoresponded` 作为邮件投递异常提示。

本产品扩展收件人状态：`pending`（尚未轮到）、`cancelled`（因作废/过期/他人拒绝而终止）、`expired`（链接过期但信封未终结时由系统标记，可重新发送）。

### 3.2 信封状态（官方口径）

DocuSign API 主要状态：`created`（草稿）、`sent`、`delivered`、`completed`、`declined`、`voided`、`correct`（更正暂停）；其中“过期”最终也变为 `voided`，以原因区分。UI 还展示 Expiring、Delivery Failure 等派生状态。

本产品状态映射：

```mermaid
stateDiagram-v2
    [*] --> draft: 创建草稿
    draft --> sent: 发送校验通过 / 冻结快照
    sent --> delivered: 全部当前及已完成必办收件人均已查看
    sent --> correcting: 发起更正
    delivered --> correcting: 发起更正
    correcting --> sent: 保存并恢复
    correcting --> delivered: 保存并恢复
    sent --> completed: 最后一组必办完成
    delivered --> completed: 最后一组必办完成
    sent --> declined: 收件人拒绝
    delivered --> declined: 收件人拒绝
    sent --> voided: 发送者作废
    delivered --> voided: 发送者作废
    correcting --> voided: 作废
    sent --> voided: 到期自动作废（原因=expired）
    delivered --> voided: 到期自动作废（原因=expired）
    completed --> [*]
    declined --> [*]
    voided --> [*]
```

约定：

- `correcting` 为**暂停覆层状态**，记录暂停前状态 `resume_status`；取消更正时原状恢复。
- 到期与主动作废都落入 `voided`，以 `void_reason_code` 区分 `sender_voided` / `expired`；UI 可对 `expired` 显示“已过期”。
- `completed`、`declined`、`voided` 为终态，不可更正或作废；如需重新签署，必须新建信封。

## 4. 路由规则

1. 收件人按正整数 `routingOrder` 分组；未设置顺序时默认全部为 `1`，即全并行。
2. 发送时激活最小 `routingOrder` 组；组内所有 `signer` / `approver` 同时收到邀请，可并行处理。
3. 组内仍有未完成的必办收件人时，不推进到下一组；`cc` 不阻塞。
4. 组内必办收件人全部 `completed` 后，激活下一最小 `routingOrder` 组；若只有 `cc`，发送副本后继续推进。
5. 全部组处理完毕且无待办，信封 `completed`。
6. 任一组内必办收件人拒绝，信封立即 `declined`；其余未完成收件人置为 `cancelled`，后续组不再通知。
7. 同一人可以出现在多个 routingOrder，但每次出现应为独立的收件人记录与独立凭证（DocuSign 支持）。
8. 发送后更正 routingOrder 时，以变更后的分组重新计算当前待办组，并记录 correction 事件与前后值。

## 5. 签署仪式（Signing Ceremony）

官方流程归纳：

1. 收件人收到通知邮件 → 打开链接。
2. 若配置了访问码/身份验证，先完成验证。
3. 阅读并同意 Electronic Record and Signature Disclosure（电子记录与签名披露声明）。
4. 查看文档；首次点击 Sign / Initial 时进入 Adopt Your Signature（采用签名）：默认姓名样式、绘制、上传，并分别采用签名与首字母缩写。
5. 填写全部字段；系统可按 tabOrder 自动定位下一个字段。
6. 点击 Finish；若仍有必填项，系统定位到缺失字段并阻止完成。
7. 完成后收件人收到完成副本；全部收件人完成后，所有参与人收到最终副本。
8. 收件人可 Decline to Sign（需确认并填写原因）；也可 Finish Later 保存已填内容。

对复刻的启示：

- 必须显式记录**披露声明的版本与哈希**、同意时间、IP、User-Agent。
- “采用签名”是独立证据事件，不只是 UI 选择；应记录采用方式与签名资产哈希。
- Finish 必须服务端二次校验，不信任前端已校验状态。
- 应提供 Finish Later 草稿保存与 Decline 明确路径。

## 6. 发送后的受控操作

| 操作 | DocuSign 行为 | 本产品 R1 取舍 |
| --- | --- | --- |
| Resend | 向当前待办收件人重发通知，旧链接仍可用 | 实现；限频并写审计 |
| Correct | 在 `created/sent/delivered` 可发起；可改收件人信息、routingOrder、增加收件人，也可增改文档/字段；暂停签署；记录 Corrected 事件 | R1 仅支持：修改未完成收件人的姓名/邮箱/routingOrder/验证方式、删除未完成收件人、新增 **CC 或无需字段的 Approver**；**不支持**新增 Signer、改文档或字段；更正期间暂停访问；需要改正文或新增签署人时走“作废并新建”。差异在 BRD 中标注。 |
| Void | 发送者可在未完成前作废，须填原因；双方收到通知；文档不可再访问或签署，DocuSign 保留带 VOID 水印的只读副本 | 实现；终态保留只读证据，签署链接失效；`voided` 后不可恢复 |
| Decline | 任一签署人拒绝即导致信封 `declined`，阻止所有其他收件人继续；原因进入历史和证书 | 实现；原因必填且进入证据链 |
| Reminders | 管理员配置首次提醒天数、间隔、最大次数；默认最大 3 次 | 实现；信封级可覆盖工作区默认值 |
| Expiration | 默认 120 天；到期后变为 Voided，不能再查看或签署 | 实现；默认 120 天可配置；到期前可配置预警 |
| Finish Later | 保存已填内容，继续使用原链接完成 | 实现；按收件人保存草稿值并记录事件 |

## 7. 完成证书与审计轨迹

官方说明：Envelope History 与 Certificate of Completion 共同构成完整审计轨迹；证书包含信封识别信息与全部事件（General Envelope Details、Recipient Events、Envelope Summary Events），可帮助处理签名抵赖或交易争议。收件人事件包含 Opened、Viewed、Signed、Declined、AccessCode Passed/Failed 等；发送方事件包含 Registered、Sent Invitations、Resent、Correction Initiated、Corrected、Voided 等。

本产品完成证据包：

1. **最终合并 PDF**：文档按顺序合并，字段值/签名/首字母/日期已压平；页面页眉或水印包含 Envelope ID 与证书页码。
2. **Certificate of Completion PDF**：信封摘要、文档哈希、收件人表（角色、顺序、验证方式、IP、UA、关键时间）、完整事件时间线、披露声明版本与哈希、签名采用方式、哈希链头。
3. **证据哈希链**：每个信封事件含 `seq`、`prev_hash`、`payload_hash`，`hash = SHA-256(prev_hash || canonical_json)`；终态封存 `evidence_head_hash` 并写入信封记录。每日/每信封可导出校验清单。
4. **只读保全**：终态产物写入独立对象键，应用层不提供覆盖/删除；清理仅按保留策略执行并先记录 purge 事件。

**法律边界**：完成证书与哈希链证明的是“系统记录了什么、何时记录、记录后是否被改动”，不自动等同于《电子签名法》意义上的“可靠的电子签名”或 eIDAS QES。面向生产的可靠电子签名需接入持牌 CA、可信时间戳（TSA）及相应合规评估。R1 不宣称 QES/AES 资质。

## 8. 对复刻范围的建议

- **R1 必须做到**：信封/文档/收件人/字段模型、顺序/并行/混合路由、签署仪式、同意披露、采用签名、拒绝/作废/重发/受限更正、提醒与到期、完成 PDF + 证书 + 哈希链、通知、RBAC/审计/安全基线。
- **R1 明确不做**：模板、批量发送、嵌入式签署/API、Webhook、DOCX 转换、评论、附件、Witness/Notary/Seal、SSO/SCIM、条件路由。
- **可接受的差异**：Approver 显式角色；Correct 不改正文与已发字段；到期落为 `voided` + reason；无云端 CA/TSA。

## 9. 官方来源

1. Envelopes：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/envelopes/
2. Recipients：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/recipients/
3. Tabs：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/tabs/
4. Envelope and Template Documents：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/documents/
5. Envelope status codes：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/envelopes/status-codes
6. Recipient status codes：https://developers.docusign.com/docs/esign-rest-api/esign101/concepts/recipients/status-codes/
7. Set a Signing Order：https://support.docusign.com/s/document-item?bundleId=ulp1643236876813&topicId=kcb1578456479440.html
8. History and Certificate of Completion：https://support.docusign.com/s/document-item?bundleId=oeq1643226594604&topicId=hha1578456343641.html
9. How Correct Works：https://support.docusign.com/s/document-item?bundleId=oeq1643226594604&topicId=xsv1578456332922.html
10. Decline To Sign an Envelope：https://support.docusign.com/s/document-item?bundleId=yca1573855023892&topicId=fqo1573855017663.html
11. Adopt Your Signature：https://support.docusign.com/s/document-item?bundleId=yca1573855023892&topicId=dga1573854990297.html
12. Envelope Expiration：https://support.docusign.com/s/document-item?bundleId=pik1583277475390&topicId=onc1583277380729.html
13. Reminders：https://support.docusign.com/s/document-item?bundleId=pik1583277475390&topicId=acx1583277379820.html
14. Envelope History：https://support.docusign.com/s/document-item?bundleId=oeq1643226594604&topicId=dpr1578456338693.html

---

变更记录：v0.1（2026-12-19）首版，基于官方公开文档调研。
