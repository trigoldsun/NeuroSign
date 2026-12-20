# R4 缺陷修复：同一信封多次查看申请邮件缺失感与审批链接闭环（v1.0）

日期：2026-12-20
状态：已修复并验证

## 1. 现场核查

- 数据库查看申请（同一信封 `a0a6e327…`《阿斯顿》）：
  - `b59211d4` 07:44:58Z 孙鑫1 申请 → 通知 `access_request` 07:44:58Z to `sunxin@neurongene.cn`，`status=sent, attempts=1, error=null`；
  - `681565ab` 07:46:21Z 孙鑫2 申请 → 通知 `access_request` 07:46:21Z to 同邮箱，`status=sent, attempts=1, error=null`。
- 结论：后端两次都创建并成功提交 SMTP（状态均为 sent），审批链接与系统内审批均已存在；但两封邮件 **主题完全相同**（`【契印】《阿斯顿》查看申请待你审批`），且旧实现未设置 `Message-ID` / `Date` / 防会话归并头，邮件客户端容易把第二封合并进第一封会话或按重复消息折叠，造成“第二个人申请没收到邮件”的观感。
- 系统内 `/app/access-requests` 与邮件 `/access-review?token=…&action=approve|reject` 均可进入审批页操作同意/拒绝（已用 E2E 实测）。未登录点击邮件链接时，受保护路由会带 `next` 跳转登录，登录后回到原审批链接。

## 2. 修复内容

- `backend/app/mail.py`
  - 每封邮件写入 `Date`、基于 Notification ID 的唯一 `Message-ID`（`<id@发件域>`）与 `X-Entity-Ref-ID`，禁止邮件客户端把不同通知合并/去重为同一会话。
  - `access_request` 邮件主题包含申请人姓名：`【{brandName}】{requesterName} 申请查看《{title}》待你审批`（fallback 与配置副本同步）。
  - `send_email_sync` 支持传入 `message_id`（默认随机 UUID），不破坏既有调用与测试。
- `backend/app/worker.py`：投递通知时传入 `notification.id` 作为 message_id，保证重试同一条通知标识稳定、不同通知互不相同。
- 配置：`config/default-config.json`、`frontend/default-config.json`、`frontend/public/default-config.json` 三份同步；DB 活动配置升至 version 246 同步主题文案。
- 审批入口确认：邮件内同时提供同意与拒绝链接（`/access-review?token=…&action=approve|reject`），系统内「查看申请」页可直接同意/拒绝（带备注弹窗），审批后向申请人发送结果邮件。

## 3. 验证

- 新增 `e2e/access-request-emails.mjs`：
  - 同一信封邀请两位成员甲/乙 → 两人先后提交查看申请；
  - 发起人系统内 `/access-requests` 同时看到两条 `can_decide=true` 的待审批申请；
  - Mailpit 收到两封给发起人的申请邮件，`Message-ID` 互不相同、主题分别包含「申请人甲」「申请人乙」、均含 approve/reject 链接；
  - 通过第一封邮件链接进入审批页同意成功；通过系统内查看申请页对第二条申请拒绝成功；最终状态分别 `approved` / `rejected`。
  - 结果：`ACCESS_REQUEST_EMAILS_E2E_OK`。
- 回归：`e2e/access-control.mjs`（邮件链接审批、拒绝、授权查看下载、交接人等）`ACCESS_CONTROL_E2E_OK`；`e2e/flow.mjs` `FLOW_OK`。
- 部署：后端镜像重建并重启（8 容器健康）；测试期间临时关闭的 DB 真实 SMTP 已恢复 `enabled=true`。
