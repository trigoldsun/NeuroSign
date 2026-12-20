# 契印（Qiyin）· R3 迭代七：信封查看权限控制、查看申请审批与发起人交接

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R3-ITER7-001 |
| 版本 | v1.0 |
| 日期 | 2026-12-19 |
| 上游基线 | R1、R2 迭代一/二、R3 迭代一~六（均已验收）；`CONFIG-DESIGN-v1.0` §12 |
| 用户要求 | 加强信封查看权限：非所有者/审计员不应看到其他人发起的信封，本人签字的信封文件也不能直接看到；查看本人签名的他人信封须提交申请，经该信封发起人（发起人离职后由交接受让人）同意后查看，通过邮件通知并提供同意/拒绝链接 |

## 1. 权限模型（功能开关 `features.envelopeAccessControl`，默认开启）

| 工作区角色 | 可查看范围 | 可管理范围 | 说明 |
| --- | --- | --- | --- |
| `owner` 所有者 | 工作区全部信封 | 全部 | 保持既有全量管理能力；可设置任意信封的交接受让人 |
| `auditor` 审计员 | 工作区全部信封 | 无（只读） | 可查看详情/文档/附件/产物，写操作仍 403 |
| `admin` 管理员 | 仅自己发起、自己是交接受让人、或获批临时查看授权的信封 | 仅自己发起或自己是交接受让人的信封 | 成员/配置管理权限不变，但不再默认可读他人信封文件 |
| `sender` 发件人 | 仅自己发起、自己是交接受让人、或获批临时查看授权的信封 | 仅自己发起或自己是交接受让人的信封 | 列表、搜索、工作台、详情、文件、附件、产物、评论、模板另存、公共 API 均按同一规则 |

生效范围：

- 列表 `GET /envelopes`、工作台 `/dashboard` 统计与最近信封、信封详情 `GET /envelopes/{id}`、原始文档/附件/完成产物下载、评论读取、模板另存（`/templates/from-envelope/{id}`）均校验查看权限；写操作（保存、上传、发送、重发、作废、更正、产物重试、评论写）校验管理权限，越权返回 `403 envelope_access_denied`。
- 修复历史缺陷：原 `sender` 可看/改全工作区信封；原仅靠界面隐藏不能阻止直接访问 ID；原评论/附件/产物下载缺少信封级校验。
- 公共 API（API Key）以 Key 创建者身份套用同一可见性过滤：创建者为 owner/auditor 可读写全部，其余仅创建者可见范围；不可见信封返回 404。
- 签署入口：进行中的签署仍可通过签署链接查看文档并完成签署；**签署完成后**（`completed` / `completed_waiting`）签署人/审阅人/审批人无法再从签署会话直接读取文档或下载合并 PDF/完成证书，页面提示「根据权限策略，已完成文件需在控制台提交查看申请……」。`certified_delivery`（需查看方，由发起人指定）保留直接查看/下载。
- 关闭 `envelopeAccessControl` 后恢复旧行为（工作区成员可见全部，管理仍按角色），不影响已有数据。

## 2. 查看申请与邮件审批

### 2.1 申请资格与校验

- 入口：信封列表底部「我参与签署的信封」（`GET /api/v1/me/participating-envelopes`，仅列出当前不可直接查看、且收件人邮箱与当前用户邮箱匹配的信封）；或直接访问他人信封详情 URL 时显示的权限申请页（`GET /api/v1/envelopes/{id}/access` 返回受限状态）。
- `POST /api/v1/envelopes/{id}/access-requests`（登录 + CSRF）：
  - 已可直接查看 → `409 already_has_access`；
  - 非收件人参与方（邮箱不匹配）→ `403 not_participant`；
  - 已有未过期待审批申请 → `409 request_pending`；
  - 审批人不可用 → `409 approver_unavailable`（见 §3）；
  - 申请理由 2–500 字；同一信封无重复待审批申请。
- 每个申请保存一次性随机令牌的 SHA-256 哈希（原始令牌只出现在审批邮件链接），默认有效期 `accessRequestExpireHours=168` 小时。

### 2.2 邮件通知与链接审批

- 邮件模板（配置键 `email.access_request.*` / `email.access_approved.*` / `email.access_rejected.*`，内置回退）：标题含信封标题，正文含申请人、理由、两个链接：
  - 同意：`/access-review?token=<token>&action=approve`
  - 拒绝：`/access-review?token=<token>&action=reject`
- 审批邮件 `workspace_id=""`，不进入工作区 `/notifications` 或演示收件箱，避免其他管理员读取令牌。
- `/access-review` 页面需登录；`GET /api/v1/access-requests/review?token=` 校验登录用户为当前审批人；`POST /api/v1/access-requests/review`（登录 + CSRF）提交审批决定；同一逻辑也支持 `POST /api/v1/access-requests/{id}/decision`（审批工作台页面使用）。
- 审批通过：写入 `granted_until = now + accessGrantHours`（默认 72 小时），申请人立即在列表/详情/下载处可见；发送 `access_approved` 邮件。
- 审批拒绝：不授予权限，发送 `access_rejected` 邮件（可带审批备注）；申请人可在权限页重新申请。
- 申请人可在审批前 `POST /api/v1/access-requests/{id}/cancel` 撤回。
- 审批人工作台 `/app/access-requests`（侧栏「查看申请」）提供「待我审批 / 我发起的」两个页签与同意/拒绝弹窗（可选备注）；未登录点击邮件链接会经 `/login?next=…` 登录后回到审批页。
- 审计：`access_request.created / approved / rejected / cancelled` 记录操作者、审批人、授权时长、备注（不含明文令牌）。

## 3. 发起人交接（离职兜底）

- 审批人解析规则（`access_service.resolve_approver`）：
  1. 信封发起人仍是当前工作区成员 → 发起人审批（`approver_role=sender`）；
  2. 发起人已不是工作区成员（如离职/被移除）→ 信封的**交接受让人**审批（`approver_role=successor`）；
  3. 两者均不可用 → 申请返回 `409 approver_unavailable`，提示联系工作区所有者设置交接受让人。
- 信封新增 `handover_user_id / handover_set_by / handover_set_at`；`PUT /api/v1/envelopes/{id}/handover`（登录 + CSRF，工作区所有者或信封发起人）可设置或清空交接受让人，目标必须是当前工作区成员且不能是发起人本人；审计 `envelope.handover_set / cleared`。
- 信封详情页右侧「发起人交接」面板（所有者/发起人可见）可选择成员并保存；信封详情响应新增 `handover` 字段。
- 审批邮件发送给申请创建时的当前审批人；若期间发起人离职，审批列表与审批校验会动态解析为交接受让人，审批人字段同步更新；审批通过/拒绝按最终审批人记录。

## 4. 数据与配置变更

- 迁移 `0010_envelope_access`：
  - `envelopes` 新增 `handover_user_id`（索引）、`handover_set_by`、`handover_set_at`；
  - 新表 `envelope_access_requests`（申请人/审批人快照、理由、状态、token_hash、expires_at、decided_*、granted_until、revoked_at、时间戳及索引）。
- 配置：
  - 功能开关 `envelopeAccessControl: true`（配置中心「功能开关」可关闭恢复旧行为）；
  - 参数 `accessRequestExpireHours: 168`（1–720 小时）、`accessGrantHours: 72`（1–720 小时），配置中心「参数」可按组调整；
  - 文案键：`nav.accessRequests`、`envelopes.participating.*`、`envelopes.accessLimited`、`envelopes.request*`、`access.*`、`signing.doneRequestAccess/doneGoConsole`、三组邮件主题/正文；已同步 `config/default-config.json` 与前端两份副本，旧库配置缺键时使用前端/后端内置回退。

## 5. 验收结果（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 `pytest -q` | **60 passed**（新增 `tests/test_access_control.py`：配置默认值、可见性过滤、管理与交接权限矩阵、申请过期状态、审批邮件模板） |
| API 集成脚本 `ACCESS_API_FLOW_OK` | 注册邀请新用户；签署后无授权访问详情/产物 403；签署完成会话产物与文档访问 403 且 `artifacts_restricted=true`；非参与方申请 403；申请→重复申请 409→审批列表→越权审批 403→发起人同意→列表可见/详情 200/合并 PDF 下载 `%PDF-`；拒绝后仍 403 且状态 rejected；发起人设置交接受让人后被移出工作区，申请人再申请由交接受让人审批通过；审计员可见全部但不能修改 |
| 新 E2E `node e2e/access-control.mjs` | `ACCESS_CONTROL_E2E_OK`：受限签署人主列表不显示他人信封、已完成签署页无直接下载仅提示前往控制台、参与列表提交申请→邮件同意链接审批→主列表/详情/合并 PDF 下载成功；直接访问他人信封显示权限申请页并提交→邮件拒绝链接→显示未通过与重新申请；查看申请页历史与 390px 响应式；详情页保存交接受让人；截图 111–119 |
| 回归 E2E | `flow / mobile-sign / advanced / pages / field-gate / r2 / r2-iter2 / r3 / r3-iter2 / reviewer-signature / account-recovery / integrations` 全部通过（`flow`、`mobile-sign` 已适配完成签署页不再直接下载；邮件相关测试期间临时关闭数据库 SMTP 回退 Mailpit，完成后恢复启用） |
| 迁移 | 现有库升级到 `0010_envelope_access` 成功；空库升级 41 张表，`envelopes.handover_*` 与 `envelope_access_requests` 存在 |

## 6. 已知限制与后续

1. 授权为固定时长（默认 72 小时），当前未提供提前撤销已批准授权的界面；可通过缩短 `accessGrantHours` 控制窗口，后续可增加撤销接口/审批人主动收回。
2. 审批链接令牌持有者仍需登录对应审批人账号（按当前审批人身份校验），降低转发链接风险；令牌不自动在审批后物理失效但仍因状态非 pending 不可再次使用。
3. 申请资格按收件人邮箱与账号邮箱匹配判断；同一邮箱重复邀请以收件人记录为准。未使用独立身份核验。
4. 公共 API 以 Key 创建者身份限制可见范围；若创建者离职且 Key 未撤销，仍按创建者可见范围（通常仅其发起的信封）执行，建议离职时同步撤销其创建的 API Key。
5. 历史已完成的签署会话若尚未过期，完成阶段已被限制文档/产物访问；进行中签署链接不受影响。
