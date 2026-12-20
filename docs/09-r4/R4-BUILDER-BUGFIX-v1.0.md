# R4 缺陷修复：信封名称回退为空、字段校验实时复燃（v1.0）

日期：2026-12-20
状态：已修复并通过浏览器全流程复测

## 1. 问题现象

1. 发起人已填写信封名称，但到「检查并发送」确认步骤仍提示「信封名称不能为空，请先填写信封名称」。
2. 每位签署方至少 1 个签名字段的校验未通过并停留在字段步骤后，再添加签名字段时页面又出现实时校验，且结果不准确。
3. 另在校验期间发现自动生成的整签产物依赖“未手写签名”新逻辑，一并做了全流程验证。

## 2. 根因与修复

### 2.1 信封名称被覆盖（`frontend/src/pages/BuilderPage.tsx`）
- **根因**：新建信封流程存在双重加载：先 `POST /envelopes` → `applyLoaded(created)` 并把 URL 替换为 `/envelopes/{id}/build`，随后 `useEffect` 因 `routeId` 变化再次 `GET /envelopes/{id}` 并 `applyLoaded`。若发起人在第二次加载完成前已输入信封名，迟到的 GET 响应（旧快照，title 为空）会把 `meta.title` 重置为空，导致检查步骤与发送校验提示名称为空；同时 `versionRef` 也被回退。
- **修复**：新增 `loadedEnvIdRef`；新建后若 `routeId` 即刚加载的信封 ID，则跳过重复 GET，不再覆盖用户输入。
- **加固保存链路**：
  - `flushSave` 失败时把失败 patch 合并回 `pendingRef`（`{ ...patch, ...pendingRef.current }`），不再静默丢弃用户修改；成功才清理错误标记。
  - `flushNow` 先清定时器、等待在途保存，再循环 flush 直至无 pending 或出错。
  - `doSend` 在 `flushNow()` 后检查 `saveErrorRef`，保存失败时直接提示「草稿保存失败，请先处理保存错误后再发送」，避免带旧版本/空标题调用 `/send`。

### 2.2 字段校验又变实时（`frontend/src/pages/BuilderPage.tsx`）
- **根因**：上一版用 `useEffect([fields, recipients])` 清空 `fieldGateIssues`，存在“编辑后副作用清空”与“点击校验写入新快照”竞态；同时顶部「检查并发送」步骤的 `reviewErrors` 未随编辑失效，导致旧结果残留在页面上，看起来像实时校验且不准确。
- **修复**：
  - 删除该副作用；仅 `goReview()`（点击「检查并发送」）执行 `participantFieldIssues` 与 `buildReview`，计算基于 `fieldsRef/recipientsRef/metaRef/docsRef` 最新值。
  - 为校验结果绑定表单快照签名 `validationSignature(meta, docs, recipients, fields)`；渲染时只有签名仍与当前表单一致才展示错误列表/红色步骤标记。任何编辑都会自动隐藏旧结果，不重新校验；下次点击再生成新快照。
  - 校验未通过时清空 `reviewErrors/reviewWarnings`，只在字段步骤显示签名校验提示；再次点击时按最新字段重新计算。

## 3. 验证

- 新增浏览器 E2E `e2e/r4-validation-fix.mjs`（Chrome 真实浏览器）：
  - 场景一：新建信封后立即手输名称 → 上传文档 → 添加邮箱验证码签署人 → 添加签名字段 → 「检查并发送」→ 「确认发送」成功；API 校验服务端 title 与输入一致。
  - 场景二：双签署人仅甲有签名字段 → 点击检查被拦截（仅提示乙）；编辑（给乙加文本字段）后提示自动消失且不实时校验；再次点击仍准确提示仅乙缺少签名字段；给乙补 signature 后通过并发送。
  - 场景三：完整签署流程浏览器复测：甲通过邮箱验证码（Gate 先验证再同意披露）且不手写签名直接确认完成；乙（环境二双签）同样不手写签名确认完成；两份信封均 completed 并生成产物；详情页展示已完成，合并 PDF 下载成功（3 页：正文 + 签名页 + 完成证书，包含 ElectronicSigned by、签署人甲/乙与完成证书文字）。
  - 结果：`R4_VALIDATION_FIX_E2E_OK`。
- 回归：`field-gate`、`r4-followup`、`reviewer-signature`、`flow` 全部通过。
- 部署：前端镜像重建并重启，当前入口 `assets/index-vxAWKbsI.js`；8 容器健康；测试期间临时禁用 DB SMTP，结束后已恢复 `enabled=true`。

## 4. 说明

- 字段校验仍未在其他任何时机触发（输入、拖拽、删除、切换步骤均不校验）；服务端 `/send` 与更正接口仍保留统一规则兜底。
