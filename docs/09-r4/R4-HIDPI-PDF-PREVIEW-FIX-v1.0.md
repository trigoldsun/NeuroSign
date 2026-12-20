# R4 缺陷修复：高清屏（Retina）PDF 预览缩放异常与右侧空白（v1.0）

日期：2026-12-20
范围：前端 `PdfCanvas` 高清屏渲染修复与回归测试；不改上传、规范化、Word 转换或后端接口。

## 1. 现象

- 发起人在构建器「文档 / 字段」步骤预览上传的 PDF 或 Word（转换后）时，页面内容只显示在左上角区域，右侧（及下方）出现大片空白；与直接打开原文件不一致。
- 该问题只在 `devicePixelRatio > 1` 的屏幕（如 MacBook Retina，DPR=2）出现；DPR=1 的桌面/无头测试环境无法复现。
- 字段覆盖层仍按整张纸宽定位，而 PDF 内容被缩到左上角一半，导致预览中放置字段的位置与最终扁平化 PDF 不一致。

## 2. 根因

`frontend/src/components/PdfCanvas.tsx` 为高清屏分配了 `dpr` 倍画布像素：
- `canvas.width = floor(viewport.width * dpr)`、`canvas.height = floor(viewport.height * dpr)`；
- CSS 显示尺寸仍为 `viewport.width/height` px；
- 但 `pdfPage.render({ canvasContext, viewport, canvas })` **未传入 `transform`**。

pdf.js 默认按视口逻辑像素（1x）绘制，因此只填充 2x backing store 的左上 1/4（宽高各一半）。以用户上传的 `sunxinID.docx` 转换 PDF 在 1440px 宽窗口实测：

| 指标 | DPR=1（正常） | DPR=2（修复前） |
| --- | --- | --- |
| 内容 bbox x 范围 | 0.151–0.647 | 0.075–0.323 |
| 内容 bbox y 范围 | 0.085–0.514 | 0.043–0.257 |

内容恰好缩为 1/2，右侧与下方留白，符合用户反馈。

已排除：PDF 规范化、Word→PDF 转换、页面尺寸解析、工具栏布局与上传接口。原 PDF/Word 页面为 A4/Letter 等正常尺寸；QuickLook 打开原文件与 DPR=1 下预览内容比例一致。

影响组件：所有 `<PdfCanvas>` 使用处——构建器文档与字段步骤、信封详情预览、签署页。

## 3. 修复

`PdfCanvas.tsx` 在保留 DPR 上限 2 的前提下，渲染时传入 HiDPI 变换矩阵：

```ts
const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
renderTask = pdfPage.render({
  canvasContext: ctx,
  viewport,
  canvas,
  ...(transform ? { transform } : {}),
});
```

- `ctx.setTransform(1,0,0,1,0,0)` + 白色铺底保持先清空整块 backing store；
- DPR=1 路径不传 transform，行为与原先完全一致；
- DPR=3 设备仍按上限 2 分配画布，节省移动端内存。

## 4. 验证

- 修复后对比同一文档：DPR=1 内容 bbox x 0.107–0.905 / y 0.090–0.749，DPR=2 为 0.107–0.908 / 0.090–0.750，DPR=3 亦一致（误差 ≤0.003）。
- 用户文件 `sunxinID.pdf`：DPR=2 修复后内容 bbox 0.152–0.648 / 0.085–0.514，与 DPR=1 及原 PDF QuickLook 渲染一致（截图 156）。
- 新增 `e2e/pdf-hidpi.mjs` → `PDF_HIDPI_E2E_OK`：DPR=1/2/3 三种上下文校验画布 backing 尺寸、内容归一化边界一致性及完整填充（截图 157、158）。
- 既有 16 个 E2E（含 flow、reviewer-signature、r4-governance、menu-navigation、integrations 等）全部通过；`pytest -q` 70 passed。
- 排查期间创建的临时草稿信封已删除；数据库 SMTP 最终仍为 `enabled=true`。

## 5. 文件

- 修改：`frontend/src/components/PdfCanvas.tsx`（新增 HiDPI `transform`）。
- 新增：`e2e/pdf-hidpi.mjs`。
- 文档：本文件、README、docs/README、IMPL-NOTES v1.9、项目记忆。
