# R4 缺陷修复：设置页敏感操作未弹出再认证密码对话框（v1.0）

日期：2026-12-20

## 问题
修改工作区名称时，页面只提示“该操作需要重新验证身份，请输入当前账号密码确认。”，没有弹出密码输入对话框。同类问题也存在于设置页的 IP 规则新增/删除与存储清理操作。

## 根因
- 后端 `PATCH /api/v1/workspace`、`POST/DELETE /api/v1/ip-rules`、`POST /api/v1/storage/cleanup` 均调用 `require_step_up(...)`，未携带有效再认证令牌时返回 `403 step_up_required`。
- 前端 `StepUpProvider.withStepUp()` 负责在收到 `step_up_required` 时弹出密码对话框、完成 `/auth/step-up` 后自动重试原请求；但 `SettingsPage.tsx` 的 `saveWorkspace`、`addIpRule`、`deleteRule` 与 `StoragePage.tsx` 的 `cleanup` 直接调用 `api(...)`，未包裹 `withStepUp`，因此只把 403 错误文案当 toast/错误提示显示，既有再认证弹窗逻辑未被触发。

## 修复
- `frontend/src/pages/SettingsPage.tsx`
  - `saveWorkspace` 改用 `withStepUp(() => api("/workspace", PATCH))`，再认证后自动重试并刷新工作区名称；取消弹窗时静默放弃，不再显示误导性的“需要重新验证身份”错误 toast。
  - `addIpRule`、`deleteRule` 同样包裹 `withStepUp`，并保留 `ip_would_block_self` 二次确认逻辑；取消再认证不写入 `ipError`。
- `frontend/src/pages/StoragePage.tsx`
  - `cleanup` 改用 `withStepUp(() => api("/storage/cleanup", POST))`，取消再认证不写入 `cleanError`。
- 说明：再认证令牌在内存中保留 `stepUpMinutes`（默认 10 分钟），有效期内后续敏感操作不会重复弹窗；刷新页面后令牌清空，重新触发弹窗属预期行为。

## 验证
- 新增浏览器回归 `e2e/settings-stepup-fix.mjs`（`SETTINGS_STEPUP_FIX_E2E_OK`）：
  - 修改工作区名称 → 出现“敏感操作再确认”密码弹窗 → 点击取消：名称不变、无额外 PATCH、无错误 toast、输入保留；
  - 再次保存 → 弹窗输入当前密码 → `PATCH /workspace` 由 403 自动重试为 200 → 工作区名称持久化并提示“已保存”；
  - 刷新清除令牌后新增 IP 规则 → 弹窗 → `POST /ip-rules` 403→200；刷新后删除规则 → 弹窗 → `DELETE /ip-rules/{id}` 403→200，列表同步更新。
- 回归：`r4-governance`、`r4-followup`、`menu-navigation` 全部通过。
- 前端已重建部署（入口 `assets/index-DNBmAxpZ.js`），8 容器健康；测试期间临时关闭的真实 SMTP 已恢复 `enabled=true`。
