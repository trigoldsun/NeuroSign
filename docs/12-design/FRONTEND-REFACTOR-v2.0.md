# 前端体验全面重构 · v2「Warm Editorial Studio」

| 项目 | 内容 |
| --- | --- |
| 日期 | 2026-12-20 |
| 基线版本 | v0.2.0（commit `06efc21`） |
| 回滚点 | 分支 `rollback/pre-ui-refactor`；附注标签 `rollback-v0.2.0`（均已推送 GitHub） |
| 趋势依据 | [`docs/12-design/TREND-REPORT-2026-12-20.md`](TREND-REPORT-2026-12-20.md)（Dribbble Popular Web Design / Awwwards 当季观察） |
| 范围 | 设计系统 token、全局 CSS 覆盖、应用壳层、登录注册、工作台、列表/表格、构建器/签署/详情、设置/配置/成员/报表、操作手册适配；不修改业务接口与数据模型 |

## 1. 回滚点

在开始重构前，已于 v0.2.0 提交 `06efc21` 上创建并推送：

- 分支：`rollback/pre-ui-refactor`
- 标签：`rollback-v0.2.0`（附注标签：`Rollback point before frontend UX refactor (v0.2.0 baseline, commit 06efc21)`）
- 同时保留版本标签 `v0.2.0`。

回滚方式（任选其一）：

```bash
# 查看差异（本地仓库）
git diff rollback-v0.2.0 -- frontend/src

# 仅前端回到重构前
git checkout rollback/pre-ui-refactor -- frontend/src

# 完全回到 v0.2.0
git reset --hard rollback-v0.2.0   # 注意：会丢弃之后提交
```

生产回滚：`docker compose build web && docker compose up -d web`（后端无需变更）。

## 2. 设计方向

调研结论：暖纸张/奶油底、编辑感大号衬线 + 现代无衬线、青柠/朱红/钴蓝点睛、Bento 圆角卡片、胶囊控件、深色品牌面板与局部玻璃质感、克制的触觉微动效。

落地为 **Warm Editorial Studio**：

- 品牌主色继续由运行时 `ConfigProvider` 注入（`--seal` / `--seal-deep` / `--indigo` / `--teal`），配置中心换色仍然生效；新增青柠 `--lime` 只做极小面积活力点缀。
- 暖纸 `#F2ECE0` 背景 + 多点径向柔光 + 细颗粒；卡片 `#FFFDF8` 暖白纸面 + 大圆角（16–28px）+ 细描边 + 大扩散柔影。
- 标题统一 Fraunces 可变衬线，正文 Noto Sans SC；KPI 数字用衬线大字 + 等宽数字。
- 按钮、Tabs、搜索框、状态徽标统一胶囊语言；输入框 12–13px 圆角 + 聚焦柔光环。
- 保留 `prefers-reduced-motion` 降级、`:focus-visible` 清晰焦点与打印样式。

## 3. 主要改动

### 3.1 设计系统（新增 `frontend/src/design-v2.css`，在 `main.tsx` 中紧随 `index.css` 引入）

- **Token**：重定义 `--paper / --surface / --ink / --line / --radius-* / --shadow-*`，新增 `--lime / --cobalt / --peach / --shadow-lift / --line-soft`；默认 `--sidebar-w: 250px`。
- **基础层**：背景柔光、选择色、细滚动条、页面进入动效、`focus-visible` 环。
- **组件层**：胶囊按钮（主/印章/描边/危险/幽灵）、输入/下拉/文本域、开关、状态徽标、Notice、Modal（24px 圆角 + 柔影 + 模糊遮罩）、Toast（玻璃深色卡 + 状态色）。
- **日志/报表/配置**：表格圆角容器 + 淡色表头 + 暖色行悬停、面板圆角与柔影、配置状态条、权限矩阵/卡片样式、代码块与提示块统一。
- **适配**：≤1240 / ≤1120 / ≤980 / ≤640 断点；≤980 侧栏改为抽屉（固定关闭按钮，滚动时仍可关闭）；打印规则保留并适配新 token。

### 3.2 应用壳层（`components/AppShell.tsx`）

- 侧栏深墨渐变 + 朱红/钴蓝氛围光；品牌、工作区卡片（建筑图标 + 玻璃卡）、分组标题全大写小字距、导航项胶囊化（活动项右侧青柠呼吸点 + 柔光描边）。
- 新增「**新建信封**」快捷 CTA（仅 `envelopes.send` 权限且 `pdfUpload` 开启时显示，链接 `/app/envelopes/new`）。
- 路由切换自动回到页面顶部；移动端顶栏/抽屉按新设计语言适配。

### 3.3 工作台（`pages/DashboardPage.tsx`）

- Hero 升级为 28px 圆角深墨渐变卡片：径向朱红/青柠光晕、点阵纹理、超大衬线标题、3 个信任卖点胶囊（证据链自动留痕 / 完成证书与数字签名 / 离线可验证产物）、右侧巨型「契」印记装饰；操作按钮在深色底上反白。
- 4 张 KPI 卡改为浮起 Bento 卡（蓝/绿/朱红/琥珀浅渐变底 + 图标块 + 同色装饰圆），与 Hero 通过负边距叠层。
- 新增 4 个快捷入口（新建信封 / 模板 / 查看申请 / 操作手册，按权限与功能开关显示）。
- 最近信封行改为圆角悬停列表（衬线标题 + 图标色块）；存储卡加入去重率进度条与数值。
- 保留 `hero / stat-card / env-row / recent-panel / storage-mini` 等既有类名与交互，不破坏 E2E。

### 3.4 登录 / 注册（`pages/AuthPage.tsx` 通过样式重构）

- 全屏暖纸留白 + 左右分栏：左侧深色圆角品牌面板（渐变光晕、超大衬线标题、平衡换行、要点玻璃卡）；右侧表单放入 26px 圆角半透明纸卡（柔影 + 内高光）。
- 真人验证、可信浏览器卡、通行密钥、忘记密码行、切换链接统一新视觉；移动端单列卡片布局（已截图验证 390px 无横向溢出）。

### 3.5 页面级视觉与布局修复

- **信封列表 / 模板 / 配置**：Tabs 升级为胶囊轨道 + 深色选中态；搜索框胶囊化；表格/面板圆角柔影。
- **构建器**：顶栏毛玻璃 + 胶囊步骤条；面板/文档项/拖拽区圆角与色块升级；保留字段配色（party colors）、PDF 高频缩放、字段坐标等全部功能。
- **签署页 / 门禁 / 披露同意 / 查看页**：顶栏玻璃、侧栏暖白纸卡、字段卡圆角柔影、主操作胶囊化；签署流程结构与所有选择器保持不变。
- **报表分析**：修复原有 KPI 5 卡落单与负边距遮挡筛选栏的问题；筛选栏改为圆角工具条、日期输入固定合理宽度、KPI 改为 5 列 Bento 卡（≤1120 三列、≤980 两列）。
- **成员管理**：修复邀请表单被通用 `.invite-form` 居中规则压缩成窄列的问题；成员页邀请表单使用三列网格（邮箱 / 角色 / 创建邀请），移动端单列。
- **操作手册**：页头改为渐变圆角横幅 + 章节编号胶囊 + 目录活动态胶囊 + 卡片/表格/FAQ 全面适配新设计；打印/另存 PDF 样式继续可用。
- **设置 / 配置中心 / 审计 / 存储 / 开发者 / 查看申请**：统一标题层级、图标色块、卡片圆角与表单细节。

### 3.6 配置驱动补充

新增文案键（三份默认配置与数据库活动配置 version 250 已同步，缺省仍有前端回退）：

- `nav.newEnvelope`
- `dashboard.chip.trace / cert / verify`
- `dashboard.quick.new / newDesc / templatesDesc / accessDesc / manualDesc`

### 3.7 安全清理

- 前端 E2E `e2e/integrations.mjs` 移除硬编码的真实 SMTP 密码与 AccessKey Secret 字面量，改为断言“密码输入框为空 + 页面 HTML 不含密文/密钥字段”通用检查。
- **注意**：这两个凭据仍出现在更早的公开提交历史中，建议立即在 SMTP/阿里云控制台轮换对应密码与 AccessKey Secret（并视需要重写历史）。代号与新值不得再写入仓库。

## 4. 验证结果

- 前端构建：`npm run build`（tsc + vite）通过；部署入口 `assets/index-Xl6iO5OF.js`。
- 后端单测：`pytest` **72 passed / 1 skipped**（skip 为容器内无 frontend 目录的配置同步测试）；三份默认配置 md5 一致。
- 真实浏览器 E2E：**23 个断言脚本全部通过**（含本轮视觉涉及的全部页面）：
  `flow`、`advanced`、`mobile-sign`、`pages`、`r2`、`r2-iter2`、`r3`、`r3-iter2`、`integrations`、`account-recovery`、`reviewer-signature`、`field-gate`、`access-control`、`r4-governance`、`r4-followup`、`menu-navigation`、`pdf-hidpi`、`r4-validation-fix`、`r4-draft-save-fix`、`r4-review-fixes`、`access-request-emails`、`settings-stepup-fix`、`manual`。
- 视觉自查：桌面 1440×1000 与移动 390×844 截图检查登录/注册/工作台/信封/模板/成员/设置/配置/开发者/报表/审计/存储/手册/构建器/详情/签署页；移动端手册与详情无横向溢出。
- 部署与数据：8 容器健康；HMAC/数字签名/证据链校验（`flow` 公开校验返回通过）；测试期间临时关闭的 SMTP 已恢复 `enabled=true`。

## 5. 已知限制与后续

- 未引入暗色模式（当前为单一暖纸亮色主题）；`prefers-color-scheme: dark` 需下一轮专门设计 token 后再开放。
- 图表（报表趋势）仍使用现有 SVG 配色，后续可升级为渐变柱/面积图与交互 tooltip。
- 构建器/签署页内大量细粒度视觉仍依赖原结构类名，后续若继续重构可逐步抽取为组件级样式变量。
- 公开仓库历史中遗留的旧凭据（见 §3.7）需在外部控制台轮换后失效。
