# R4 菜单优化：按用户类型分组与折叠（v1.0）

日期：2026-12-20
范围：前端导航菜单与文案配置；不改后端权限模型、不改任何业务接口与路由路径。

## 1. 背景与问题

- 已发布 R4 企业能力，但浏览器旧入口/旧哈希 JS 缓存导致个别已登录会话仍显示旧版菜单；Nginx 已补充 `/`、`/index.html` 的 `Cache-Control: no-cache`。
- 原菜单只有「主导航 + 管理」两段硬编码分组，缺少明确的「企业用户管理」入口，也未按角色使用场景组织；分组不可折叠。

## 2. 菜单分组与顺序

| 分组（key） | 默认顺序（owner/admin） | 发件人 sender | 审计员 auditor |
| --- | --- | --- | --- |
| 签署协作 `signing` | 1 | 1 | 2 |
| 企业用户管理 `enterprise` | 2 | 仅在获授权时出现 | 仅在获授权时出现 |
| 数据与审计 `insights` | 3 | 2 | 1 |
| 系统与集成 `system` | 4 | 仅在获授权时出现 | 仅在获授权时出现 |
| 账户与设置 `account` | 5 | 3 | 3 |

- 空分组自动隐藏；权限矩阵改动后 `/auth/me` 刷新即可实时调整可见项（`config.permissions` 不变）。
- 菜单项图标、文案键与可访问性保持：`aria-current="page"`、活动项高亮。

## 3. 分组与菜单项

| 分组 | 菜单项 | 路由 | 可见条件 |
| --- | --- | --- | --- |
| 签署协作 | 工作台 | `/app` | 始终 |
| 签署协作 | 信封 | `/app/envelopes` | 始终 |
| 签署协作 | 模板 | `/app/templates` | `features.templates` 且未被 `displayRules(nav)` 隐藏 |
| 签署协作 | 查看申请 | `/app/access-requests` | `features.envelopeAccessControl` 且未被隐藏 |
| 企业用户管理 | 成员管理 | `/app/members` | 权限 `members.manage` |
| 企业用户管理 | 角色与权限 | `/app/config?tab=permissions` | 权限 `config.manage` |
| 数据与审计 | 报表分析 | `/app/reports` | 权限 `reports.view` 且 `features.reports` |
| 数据与审计 | 审计日志 | `/app/audit` | 权限 `audit.view` 且 `features.auditLog` |
| 数据与审计 | 存储 | `/app/storage` | 权限 `storage.view` 且 `features.storageManagement` |
| 系统与集成 | 开发者 | `/app/developers` | 权限 `config.manage` 且 `apiKeys` 或 `webhooks` 开启 |
| 系统与集成 | 配置中心 | `/app/config` | 权限 `config.manage` |
| 系统与集成 | 消息服务 | `/app/config?tab=services` | 权限 `integrations.manage` |
| 账户与设置 | 设置 | `/app/settings` | 始终（个人安全设置不受角色限制） |
| 账户与设置 | 演示收件箱 | `/app/demo-inbox` | 运行时演示模式开启且具备 `config.manage` 或 `members.manage` |

### 角色实测结果

- 所有者（owner）：`签署协作 → 企业用户管理 → 数据与审计 → 系统与集成 → 账户与设置`；企业用户管理含「成员管理、角色与权限」，系统与集成含「开发者、配置中心、消息服务」。
- 发件人（sender，默认权限）：`签署协作 → 数据与审计（仅报表分析）→ 账户与设置（设置）`；无企业用户管理/系统与集成。
- 审计员（auditor）：`数据与审计（报表分析、审计日志、存储）→ 签署协作 → 账户与设置（设置）`；无企业用户管理/系统与集成。

## 4. 折叠/展开交互

- 每个分组标题为 `button.sidebar-group-head`，带 `aria-expanded` 与旋转箭头；点击折叠/展开分组内菜单项。
- 默认全部展开，兼容既有入口与 E2E；折叠状态按 `qiyin:nav:collapsed:<workspaceId>:<role>` 持久化到 `localStorage`，不同工作区/角色互不影响。
- 当前路由所在分组在进入/刷新时强制展开并同步修正本地存储，避免当前页面菜单被折叠隐藏；手动折叠当前分组仍可生效，直到路由切换。
- 移动端抽屉复用同一分组与折叠状态；动画遵循 `prefers-reduced-motion`。

## 5. 配置与深链

- 新增文案键（`config/default-config.json` 及两份前端副本，活跃配置已补齐）：`nav.group.signing / enterprise / insights / system / account`、`nav.membersManage`、`nav.rolePermissions`、`nav.messageServices`、`nav.demoInbox`，均有前端兜底。
- `/app/config` 支持 `?tab=permissions|services|…` 深链：标签由 URL 派生，切换标签同步写回 query（`features` 时移除 `tab`）；配置中心、角色与权限、消息服务三个入口的活动态按 `pathname + tab` 精确区分，互不双高亮。
- 原有路由、页面、接口、权限矩阵、`displayRules` 隐藏能力保持不变。

## 6. 变更文件

- `frontend/src/components/AppShell.tsx`：分组模型、角色顺序、权限/功能/展示规则过滤、折叠状态与持久化、活动分组自动展开、query 感知活动态。
- `frontend/src/pages/ConfigPage.tsx`：配置标签页 URL 深链。
- `frontend/src/index.css`：分组标题、箭头旋转、折叠/展开动画与 focus-visible 样式。
- `config/default-config.json`、`frontend/default-config.json`、`frontend/public/default-config.json`：新增导航文案键；活跃配置版本 196 已包含。
- `e2e/menu-navigation.mjs`：新增菜单分组/折叠/深链/多角色/移动端 E2E。

## 7. 验证结果

- `node e2e/menu-navigation.mjs` → `MENU_NAVIGATION_E2E_OK`：owner 五组顺序与项齐全、企业用户管理入口、折叠/展开、刷新持久化、活动分组自动展开、角色与权限深链与标签互斥、配置中心/消息服务深链、sender/auditor 菜单集合与顺序、移动端折叠（截图 140–144）。
- 既有 E2E 回归（flow、advanced、mobile-sign、pages、r2、r2-iter2、r3、r3-iter2、reviewer-signature、field-gate、account-recovery、access-control、r4-governance、integrations）全部通过。
- 后端 `pytest -q`：**70 passed**（本次未改后端逻辑）。
- 构建：前端 `index-DGb7mlxC.js` / `index-DmRovh5D.css`，Nginx 入口 `Cache-Control: no-cache`；API 健康检查 200，DB SMTP 已恢复 `enabled=true`。

## 8. 边界与待确认

- 角色仍为内置 `owner/admin/sender/auditor`，未引入自定义角色；若授予 sender/auditor 额外管理权限，对应分组会自动出现在其顺序尾部。
- 折叠状态保存在浏览器本地，不跨设备同步。
- 「演示收件箱」沿用原有 demoMode 条件；生产环境关闭演示模式后自动隐藏。
- 旧浏览器会话若仍缓存旧 JS，需要一次性强制刷新或使用带 `?v=` 的新 URL 进入。
