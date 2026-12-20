import React, { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileCheck2,
  FileText,
  Fingerprint,
  MousePointerClick,
  PenLine,
  Printer,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button } from "../components/ui";

const TOC = [
  { id: "manual-overview", label: "流程总览" },
  { id: "manual-start", label: "快速开始与账号" },
  { id: "manual-builder", label: "发起信封" },
  { id: "manual-signing", label: "签署、审阅与审批" },
  { id: "manual-access", label: "查看权限与申请" },
  { id: "manual-manage", label: "发送后管理" },
  { id: "manual-evidence", label: "产物、校验与证据" },
  { id: "manual-templates", label: "模板与批量发送" },
  { id: "manual-members", label: "成员、角色与权限" },
  { id: "manual-governance", label: "审计、报表与留存" },
  { id: "manual-config", label: "配置中心与消息服务" },
  { id: "manual-developer", label: "开发者与集成" },
  { id: "manual-faq", label: "常见问题 FAQ" },
];

const ROLE_ROWS = [
  ["签署人 signer", "是", "至少 1 个归属本人的签名字段", "验证 → 同意披露 → 确认签署意图 → 签署/填写 → 完成或拒绝"],
  ["审阅人 reviewer", "是", "至少 1 个归属本人的签名字段", "验证 → 同意披露 → 点击「确认已审阅」即可完成"],
  ["审批人 approver", "是", "至少 1 个归属本人的签名字段", "验证 → 同意披露 → 同意（可填意见）或拒绝（必填原因）"],
  ["抄送人 cc", "否", "无需字段", "轮次到达时收到当前副本，完成后收到最终副本"],
  ["需查看方 certified_delivery", "否", "无需字段", "打开即记录送达查看，完成后可下载最终副本"],
];

const FIELD_ROWS = [
  ["text / email / number", "文本、邮箱、数字", "必填、只读、占位、默认值、最大长度/正则/数值范围；即时校验"],
  ["date", "日期", "10 种日期格式（默认完整 UTC `YYYY-MM-DD HH:mm:ss UTC`）；签署时按 UTC 或签署人时区自动生成"],
  ["dropdown / radio / checkbox", "下拉、单选、复选", "单选/下拉至少 1 个选项；复选按勾选记录"],
  ["signature / initial", "签名、首字母", "可选 standard / detailed 两种 DocuSign 风格签章；可手写、键入或上传图片；也可跳过，在确认时自动生成电子签名"],
  ["attachment", "附件", "PDF/DOCX/PNG/JPG/WEBP/TXT，默认 ≤10MB；上传后由 ClamAV 扫描，通过后才可用"],
];

const FAQS: { q: string; a: React.ReactNode }[] = [
  {
    q: "为什么新建信封时提示「信封名称不能为空」？",
    a: (
      <>
        新信封不再预设标题。很多用户以为只有草稿保存时才需要标题，但实际发送时必须有标题；为避免「未命名信封」流出，系统要求发送前手动填写信封名称。标题为空时邮件主题可为空，填写标题后会自动建议主题为「请签署《标题》」。在「检查并发送」步骤点击顶部或步骤条按钮时会统一校验，不会在输入过程中实时校验。
      </>
    ),
  },
  {
    q: "字段步骤为什么提示「缺少签名字段」？我没有放签名不也可以确认吗？",
    a: (
      <>
        这是两个层面的规则：<strong>发起时必须为每一位签署方（签字人、审阅人、审批人）在文档中至少放置 1 个归属本人的 signature 字段</strong>，否则在点击「检查并发送」时会被拦截并停留在字段步骤，提示缺失的参与方；抄送人、需查看方不参与校验。进入签署页后，<strong>不强制手写签名</strong>：签字、审阅、审批都可以按提示完成确认，系统会按已验证身份自动生成电子签名记录。校验只在点击「检查并发送」时触发一次，编辑字段后会隐藏旧提示，不会实时反复校验；后端发送与更正接口仍按同一标准兜底。
      </>
    ),
  },
  {
    q: "如何区分画布上的控件属于哪一方？",
    a: (
      <>
        字段步骤会为每位签署方分配一个专属颜色。字段面板顶部有颜色图例（彩色圆点 + 姓名 + 角色），点击图例可切换当前放置对象；画布上的控件边框、浅色底、选中描边、标签底色和缩放手柄都会使用归属方颜色，并显示「归属人姓名 · 字段类型」。
      </>
    ),
  },
  {
    q: "邮箱验证码收不到、验证码过期或提示尝试次数过多怎么办？",
    a: (
      <>
        验证码默认 10 分钟有效，每收到一次新验证码会重新计时，但失败尝试次数在同一次验证流程中跨重发累计，达到上限会临时锁定并返回剩余等待时间。请检查垃圾邮件与发件域配置；管理员可在「消息服务 → 邮件发送（SMTP）」查看状态并发送测试邮件。开发/演示模式下可在「演示收件箱」查看捕获的邮件。若多次失败被锁定，请等待冷却结束后再试，或让发起人重发邀请。
      </>
    ),
  },
  {
    q: "为什么签署完成后我无法直接下载最终文件？",
    a: (
      <>
        开启信封查看权限控制后，签署人/审阅人/审批人完成签署后不再直接获得文档与下载链接，以避免完成后继续传播敏感文件；需查看方（certified_delivery）除外。可在完成页或「我参与签署的信封」进入该信封申请查看，填写理由提交后由发起人（或交接人，见下）审批；通过后获得默认 72 小时的查看/下载权限并在邮件中收到通知。抄送人收到副本时亦按查看权限控制范围执行。
      </>
    ),
  },
  {
    q: "查看申请邮件为什么没有收到？",
    a: (
      <>
        系统会为每次查看申请给发起人发送一封独立邮件，邮件主题包含申请人姓名，且每封邮件具有唯一的 Message-ID，避免同一信封多次申请被邮件客户端合并。系统内「查看申请」页会同步显示待我审批/我发起的申请，可直接同意或拒绝并填写备注。若仍未收到，请检查垃圾邮件、发件域配置与发起人邮箱是否正确。
      </>
    ),
  },
  {
    q: "发起人离职或不再使用系统时，谁审批查看申请？",
    a: (
      <>
        发起人可在信封详情页「发起人交接」中指定一位当前工作区在职成员为交接受让人。只有当原发起人已不再是工作区在职成员（被移除或停用）时，交接受让人才会生效并接管审批；发起人在职期间仍由发起人审批，避免交接人越权。离职交接后，原发起人与在职期间一样仍需按申请流程获得授权。
      </>
    ),
  },
  {
    q: "为什么修改工作区、成员、IP 规则或导出审计时提示需要输入密码？",
    a: (
      <>
        这些属于敏感操作，需要再认证（step-up）：系统会弹出「敏感操作再确认」密码对话框，输入当前账号密码通过后发放 10 分钟有效的短期令牌并自动重试原操作，期间同类操作无需重复输入。所有权转让、留存清理执行、审计导出属于高风险操作，要求使用已注册的<strong>通行密钥（Passkey）</strong>完成强再认证；请先在「设置 → 通行密钥」注册。取消对话框不会保存修改，也不会反复弹错。
      </>
    ),
  },
  {
    q: "已完成的合并 PDF 为什么多了证书页？数字签名在 Adobe Reader 里显示「签名有效性未知」？",
    a: (
      <>
        完成后的合并 PDF = 原始文档 + 签名/字段覆盖层 + 追加的完成证书页，并以自建 CA 写入标准的 `/adbe.pkcs7.detached` 分离式数字签名，对除签名值之外的整个文件字节范围签名。自建根 CA 不是公共受信 CA，因此 Adobe Reader 默认会提示发布者不受信任；可在「设置 → 自建 CA」下载根证书并导入系统/Adobe 受信任根列表，之后即可显示签名有效。该签名可被密码学验证，但不代表公共信任、持牌 CA 或 QES 资质。历史旧信封的产物可通过详情页「重试生成产物」重新生成（需再认证；已按留存策略清理的信封除外）。
      </>
    ),
  },
  {
    q: "怎么验证文件与证据链是否被篡改？",
    a: (
      <>
        每个信封的完成产物包含证书记录的文档哈希、事件哈希链头与校验码；可将信封 ID 与校验码输入公开校验页 `/verify` 查看链校验结果（不暴露姓名、邮箱与文件内容）。还可下载独立证据包 ZIP（含 manifest、events.json、certificate.pdf、combined.pdf、离线校验脚本、CA 证书与 manifest 签名），在离线环境运行包内 `verify_evidence_package.py` 或 `scripts/verify_evidence_package.py` 验签与核验哈希。管理员可在「审计日志」执行链完整性校验、写入外部锚定并导出 CSV/JSON。
      </>
    ),
  },
  {
    q: "上传 DOCX 或图片后一直显示转换中/失败怎么办？",
    a: (
      <>
        上传 PDF 以外格式会交由后台转换服务处理（DOCX 由 LibreOffice 转换，图片由本地引擎转换），期间文档显示转换中；转换完成前无法发送或另存模板。若失败，可按页面提示重试转换或重新上传。后台转换不会改变草稿的版本号，不会导致保存冲突；若页面提示「草稿已在其他页面更新」，请点击刷新加载最新草稿后再编辑。
      </>
    ),
  },
  {
    q: "附件字段为什么无法完成？",
    a: (
      <>
        附件字段为必填时需先上传附件；文件会进入隔离状态等待 ClamAV 病毒扫描，扫描通过前不会出现在签署上下文或证书中，扫描失败或发现威胁会被拒绝并记录原因，请更换文件重新上传。发起人也可以添加「阅读附件」：无需签名字段，签署人可在签署页打开阅读，同样会经过类型/大小限制与病毒扫描。
      </>
    ),
  },
  {
    q: "更正、作废和留存清理分别会做什么？",
    a: (
      <>
        更正仅用于修改/删除尚未完成的参与方（姓名、邮箱、顺序、验证方式），或新增抄送人/无字段审批人/需查看方；不能改文档与字段、不能改已完成参与方、不能新增签署人，更正期间信封暂停且旧链接失效，保存后重新发送受影响参与方。作废仅适用于已发送/投递中/更正中的信封，需填写原因，作废后链接失效且不可撤销。留存清理按 `retentionDays`（默认 3650 天，0 表示关闭）由后台每 30 分钟自动清理超期终态信封，法律保全中的信封永不清理；清理保留信封占位记录、原状态、事件链和审计日志，删除文档/签名/附件内容，清理后无法再重建产物。
      </>
    ),
  },
  {
    q: "收件人提示链接失效、被锁定或无法进入签署页？",
    a: (
      <>
        常见原因包括：信封已作废/已拒绝/已过期/已完成、链接不属于该收件人、轮次尚未轮到、访问码或验证码多次失败导致临时锁定、同一收件人在其他标签页开启了编辑锁、或者参与方被更正移除。请以最新一封邮件中的链接为准；被锁定时页面会显示剩余等待时间；可联系发起人确认信封状态或重发邀请。
      </>
    ),
  },
  {
    q: "为什么同一个邮箱可以有多个参与方？会不会冲突？",
    a: (
      <>
        系统允许同一邮箱以不同角色或不同路由顺序参与，以便同一个人完成多步审阅/签署；同一轮次、同一角色的完全重复行会被阻止并给出警告。请确保各参与方的角色与顺序明确，并仅由该邮箱本人完成对应的签署步骤。
      </>
    ),
  },
  {
    q: "为什么我看不到某个信封或模板？哪些角色能看全部？",
    a: (
      <>
        开启 `envelopeAccessControl` 后，所有者（owner）与审计员（auditor）可查看工作区全部信封；管理员（admin）与发件人（sender）仅能看到自己发起的、作为交接受让人的、或本人获批临时授权的信封。列表、工作台、详情、文档下载、评论、另存模板、公共 API 调用都按同一范围执行；无权限时接口返回 404/403，且不会泄露数据是否存在。需要访问时可提交查看申请或请所有者调整权限。
      </>
    ),
  },
  {
    q: "如何关闭某个功能或修改文案、参数、字段、权限？配置何时生效？",
    a: (
      <>
        拥有 `config.manage` 权限的所有者/管理员可进入「配置中心」，在功能开关、权限矩阵、参数、消息服务、文案、字段定义、展示规则、数据映射标签页修改并保存；保存即版本 +1、写修订记录与审计，前端重新读取后生效，部分界面即时生效。非法配置会返回 422 且不覆盖当前生效版本。可随时恢复默认配置。注意：SMTP 与短信密钥在「消息服务」中独立加密保存，不出现在公开配置、版本快照或恢复默认中。
      </>
    ),
  },
  {
    q: "开发/演示收件箱在哪里？生产者如何对接 API 或接收 Webhook？",
    a: (
      <>
        仅当 `DEMO_MODE=true` 且开启 `demoInbox` 时，侧栏账户组会出现「演示收件箱」，用于查看本地捕获的邮件与验证码。生产环境请配置真实 SMTP，并关闭演示模式。开发者可在「开发者」页创建 API Key（仅创建时展示一次明文，存哈希），用于 `X-API-Key` 或 `Bearer` 调用公共 API；也可创建 Webhook 端点订阅事件，投递使用 HMAC-SHA256 签名（`X-Qiyin-Signature`），失败按指数退避重试最多 5 次，并可在页面查看投递记录。
      </>
    ),
  },
  {
    q: "界面改了配置或刚升级后仍看到旧内容？",
    a: (
      <>
        页面会在新版本发布后自动探测入口脚本并刷新旧标签页，但为避免丢失未保存输入，存在待保存草稿、错误提示、签署/披露/弹窗流程时不会自动刷新；此时请先保存/处理当前操作后手动刷新。若修改了配置文案未生效，请刷新页面以重新读取最新配置版本。
      </>
    ),
  },
];

function SectionTitle({ no, title }: { no: string; title: string }) {
  return (
    <div className="manual-section-head">
      <span className="manual-no">{no}</span>
      <h2>{title}</h2>
    </div>
  );
}

function Callout({ tone = "info", children }: { tone?: "info" | "warn" | "ok"; children: React.ReactNode }) {
  const Icon = tone === "warn" ? AlertTriangle : tone === "ok" ? CheckCircle2 : ShieldCheck;
  return (
    <div className={`manual-callout ${tone}`}>
      <Icon size={17} />
      <div>{children}</div>
    </div>
  );
}

export function ManualPage() {
  const { t } = useConfig();
  const [active, setActive] = useState("manual-overview");

  const printManual = () => {
    const items = Array.from(document.querySelectorAll<HTMLDetailsElement>(".manual-faq-item"));
    const previous = items.map((d) => d.open);
    items.forEach((d) => {
      d.open = true;
    });
    const restore = () => {
      items.forEach((d, i) => {
        d.open = previous[i];
      });
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    window.print();
  };

  const jump = (id: string) => {
    setActive(id);
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="page manual-page">
      <div className="page-head manual-head">
        <div>
          <div className="eyebrow">USER MANUAL · v1.0</div>
          <h1 className="display page-title">{t("manual.title", {}, "操作手册")}</h1>
          <p className="page-sub">{t("manual.subtitle", {}, "从发起信封到签署完成、证据校验与日常管理，一册看懂契印电子签署的完整流程。")}</p>
        </div>
        <div className="manual-head-actions">
          <Button variant="outline" icon={<Printer size={15} />} onClick={printManual}>
            打印 / 另存 PDF
          </Button>
          <Link className="btn btn-outline btn-sm" to="/app/envelopes/new">
            <FileText size={15} />
            <span>新建信封</span>
          </Link>
          <Link className="btn btn-outline btn-sm" to="/verify">
            <FileCheck2 size={15} />
            <span>公开校验</span>
          </Link>
        </div>
      </div>

      <div className="manual-layout">
        <aside className="manual-toc panel" aria-label="手册目录">
          <div className="manual-toc-title">
            <BookOpen size={15} />
            <span>目录</span>
          </div>
          <nav>
            {TOC.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`manual-toc-item ${active === item.id ? "is-active" : ""}`}
                onClick={() => jump(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <div className="manual-toc-foot">
            <strong>提示</strong>
            <span>手册随功能迭代更新。配置文件为 `config/default-config.json`，文案与参数可在配置中心调整。</span>
          </div>
        </aside>

        <div className="manual-content">
          <section id="manual-overview" className="panel manual-section">
            <SectionTitle no="01" title="签署工作流程图" />
            <p className="manual-lead">
              一封信封从草稿到归档会经过：发起人准备与发送 → 路由引擎按顺序/并行激活当前轮次 → 参与方验证并完成 → 完成时生成合并 PDF、证书、数字签名与可验证证据。下方为端到端主流程（虚线表示跳过/异常分支见后续章节）。
            </p>
            <div className="manual-flow" role="img" aria-label="签署工作流程图：准备信封、配置参与方、放置字段、检查并发送、路由激活签署人/审阅人/审批人、完成产物与证据、校验归档">
              <svg viewBox="0 0 760 430" xmlns="http://www.w3.org/2000/svg" role="presentation">
                <defs>
                  <marker id="man-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 1 L9 5 L0 9 Z" fill="var(--ink-3)" />
                  </marker>
                  <marker id="man-arrow-seal" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 1 L9 5 L0 9 Z" fill="var(--seal)" />
                  </marker>
                </defs>
                <text x="18" y="18" className="flow-lane">发起人 / 发件人（控制台）</text>
                <g>
                  <rect x="14" y="28" width="166" height="74" rx="6" className="flow-box" />
                  <text x="28" y="50" className="flow-num">1</text>
                  <text x="46" y="50" className="flow-title">准备信封</text>
                  <text x="28" y="70" className="flow-sub">上传 PDF/DOCX/图片</text>
                  <text x="28" y="86" className="flow-sub">可按需添加「阅读附件」</text>
                  <line x1="180" y1="65" x2="205" y2="65" className="flow-arrow" markerEnd="url(#man-arrow)" />
                  <rect x="205" y="28" width="166" height="74" rx="6" className="flow-box" />
                  <text x="219" y="50" className="flow-num">2</text>
                  <text x="237" y="50" className="flow-title">配置参与方</text>
                  <text x="219" y="70" className="flow-sub">签署人/审阅人/审批人</text>
                  <text x="219" y="86" className="flow-sub">抄送 / 需查看 · 路由顺序</text>
                  <line x1="371" y1="65" x2="396" y2="65" className="flow-arrow" markerEnd="url(#man-arrow)" />
                  <rect x="396" y="28" width="166" height="74" rx="6" className="flow-box" />
                  <text x="410" y="50" className="flow-num">3</text>
                  <text x="428" y="50" className="flow-title">放置字段</text>
                  <text x="410" y="70" className="flow-sub">每位签署方至少 1 个</text>
                  <text x="410" y="86" className="flow-sub">signature 字段 · 分色显示</text>
                  <line x1="562" y1="65" x2="587" y2="65" className="flow-arrow" markerEnd="url(#man-arrow)" />
                  <rect x="587" y="28" width="160" height="74" rx="6" className="flow-box flow-box-seal" />
                  <text x="601" y="50" className="flow-num">4</text>
                  <text x="619" y="50" className="flow-title">检查并发送</text>
                  <text x="601" y="70" className="flow-sub">点击时校验 · 冻结快照</text>
                  <text x="601" y="86" className="flow-sub">发送通知 · 到期与提醒</text>
                </g>

                <line x1="667" y1="102" x2="667" y2="128" className="flow-arrow" markerEnd="url(#man-arrow)" />
                <line x1="667" y1="128" x2="380" y2="128" className="flow-arrow-plain" />
                <line x1="380" y1="128" x2="380" y2="148" className="flow-arrow" markerEnd="url(#man-arrow)" />
                <rect x="220" y="148" width="320" height="46" rx="23" className="flow-router" />
                <text x="380" y="168" textAnchor="middle" className="flow-router-title">路由引擎：按顺序 / 并行 / 混合激活当前轮次</text>
                <text x="380" y="184" textAnchor="middle" className="flow-router-sub">同序号并行组全部必办完成后推进；抄送不阻塞</text>

                <text x="18" y="222" className="flow-lane">参与方（签署页，按当前轮次）</text>
                <line x1="380" y1="194" x2="380" y2="210" className="flow-arrow-plain" />
                <line x1="122" y1="210" x2="638" y2="210" className="flow-arrow-plain" />
                <line x1="122" y1="210" x2="122" y2="228" className="flow-arrow" markerEnd="url(#man-arrow)" />
                <line x1="380" y1="210" x2="380" y2="228" className="flow-arrow" markerEnd="url(#man-arrow)" />
                <line x1="638" y1="210" x2="638" y2="228" className="flow-arrow" markerEnd="url(#man-arrow)" />

                <rect x="20" y="228" width="204" height="78" rx="6" className="flow-box" />
                <text x="34" y="250" className="flow-title">签署人</text>
                <text x="34" y="270" className="flow-sub">访问验证 → 同意披露</text>
                <text x="34" y="286" className="flow-sub">确认签署意图 → 填写/签名</text>
                <text x="34" y="300" className="flow-sub">手写可选，自动电子签名</text>

                <rect x="278" y="228" width="204" height="78" rx="6" className="flow-box" />
                <text x="292" y="250" className="flow-title">审阅人</text>
                <text x="292" y="270" className="flow-sub">访问验证 → 同意披露</text>
                <text x="292" y="286" className="flow-sub">点击「确认已审阅」</text>
                <text x="292" y="300" className="flow-sub">无需手写签名</text>

                <rect x="536" y="228" width="204" height="78" rx="6" className="flow-box" />
                <text x="550" y="250" className="flow-title">审批人</text>
                <text x="550" y="270" className="flow-sub">访问验证 → 同意披露</text>
                <text x="550" y="286" className="flow-sub">同意（可填意见）</text>
                <text x="550" y="300" className="flow-sub">或拒绝（必填原因）</text>

                <line x1="122" y1="306" x2="122" y2="324" className="flow-arrow-plain" />
                <line x1="380" y1="306" x2="380" y2="324" className="flow-arrow-plain" />
                <line x1="638" y1="306" x2="638" y2="324" className="flow-arrow-plain" />
                <line x1="122" y1="324" x2="638" y2="324" className="flow-arrow-plain" />
                <line x1="380" y1="324" x2="380" y2="342" className="flow-arrow" markerEnd="url(#man-arrow)" />

                <text x="18" y="356" className="flow-lane">完成、证据与归档</text>
                <rect x="58" y="362" width="380" height="58" rx="6" className="flow-box flow-box-seal" />
                <text x="72" y="382" className="flow-num">5</text>
                <text x="90" y="382" className="flow-title">完成产物与证据</text>
                <text x="72" y="400" className="flow-sub">合并 PDF + 完成证书 + 自建 CA 数字签名 + 证据包 + 事件哈希链</text>
                <line x1="438" y1="391" x2="472" y2="391" className="flow-arrow" markerEnd="url(#man-arrow-seal)" />
                <rect x="472" y="362" width="270" height="58" rx="6" className="flow-box" />
                <text x="486" y="382" className="flow-title">校验与归档</text>
                <text x="486" y="400" className="flow-sub">/verify 公开校验 · 审计链/锚定 · 报表 · 留存清理</text>
              </svg>
            </div>
            <Callout tone="info">
              <strong>责任边界：</strong>参与方完成全部必办动作后信封才进入「已完成」。任一签署人或审批人拒绝会终止整个信封；抄送人、需查看方不阻塞流程。拒绝、作废、到期、更正、查看申请等分支步骤见第 6、7 节。
            </Callout>
          </section>

          <section id="manual-start" className="panel manual-section">
            <SectionTitle no="02" title="快速开始与账号安全" />
            <div className="manual-grid two">
              <div className="manual-card">
                <h3><Users size={16} /> 注册、登录与工作区</h3>
                <ol className="manual-steps">
                  <li>打开系统首页，选择<strong>注册</strong>，填写姓名、组织（将成为首个工作区名称）、邮箱与密码（至少 10 位且含字母与数字），完成真人验证（算术题或短信验证码，视功能开关）后即创建工作区并成为所有者。</li>
                  <li>已有账号在<strong>登录</strong>页输入邮箱与密码；记住设备时可选择可信浏览器或稍后在设置中绑定，后续同浏览器可免密登录（签署页仍要求访问码/OTP 验证）。</li>
                  <li>登录后侧边栏顶部可切换工作区；每个工作区数据完全隔离。</li>
                </ol>
              </div>
              <div className="manual-card">
                <h3><Fingerprint size={16} /> 通行密钥、忘记密码与邀请加入</h3>
                <ol className="manual-steps">
                  <li><strong>通行密钥（Passkey）</strong>：设置 → 通行密钥 → 注册（Touch ID/Windows Hello/安全密钥）。可用于登录，也用于所有权转让、留存执行、审计导出等高风险操作的强再认证。</li>
                  <li><strong>忘记密码</strong>：登录页点击「忘记密码？」→ 输入注册邮箱 → 通过邮件中的一次性链接设置新密码；重置后旧会话与可信浏览器全部失效。</li>
                  <li><strong>受邀加入</strong>：打开邀请邮件中的链接，新用户设置姓名与密码即可直接加入邀请方工作区；已有账号登录后接受即可。</li>
                  <li>个人资料、修改密码、可信浏览器撤销、语言时区均在「设置」页完成。</li>
                </ol>
              </div>
            </div>
          </section>

          <section id="manual-builder" className="panel manual-section">
            <SectionTitle no="03" title="发起信封：上传文档、配置参与方与字段" />
            <p className="manual-lead">入口：工作台点击「新建信封」，或侧栏「信封 → 新建」。编辑过程自动保存，顶部会显示保存状态。</p>

            <h3 className="manual-h3"><MousePointerClick size={16} /> 第 1 步 · 文档</h3>
            <ol className="manual-steps">
              <li>上传 PDF、DOCX 或 PNG/JPG/WEBP 图片（单文件默认 ≤25MB，最多 20 份，具体受配置限制）。DOCX/图片会在后台上传并转换为 PDF，状态显示「转换中 / 就绪 / 失败」，失败可重试或删除。</li>
              <li>可调整文档顺序、移除文档；至少保留 1 份文档才可发送。</li>
              <li><strong>阅读附件</strong>：在「阅读附件」区块上传仅供参与方打开阅读的文件（PDF/DOCX/PNG/JPG/WEBP/TXT，默认最多 10 个、单个 ≤10MB）。阅读附件不需要签名字段，不会阻塞签署，同样会经过病毒扫描；签署人可在签署页打开阅读。</li>
            </ol>

            <h3 className="manual-h3"><Users size={16} /> 第 2 步 · 参与方与路由</h3>
            <div className="manual-table-wrap">
              <table className="manual-table">
                <thead>
                  <tr><th>角色</th><th>是否阻塞</th><th>字段要求</th><th>签署页动作</th></tr>
                </thead>
                <tbody>
                  {ROLE_ROWS.map((row) => (
                    <tr key={row[0]}>{row.map((cell, i) => <td key={i}>{i === 0 ? <strong>{cell}</strong> : cell}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ol className="manual-steps">
              <li>点击「+ 签署人 / + 审阅人 / + 审批人 / + 抄送人 / + 需查看方」添加参与方，填写姓名、邮箱、路由顺序（1–999）与访问验证方式（无验证 / 访问码 / 邮箱验证码，按功能开关提供）。</li>
              <li><strong>路由顺序</strong>：数字小的轮次先进行；同一顺序号的行动参与方为并行组，组内全部完成后才推进下一组；抄送人及需查看方不阻塞流程。同一邮箱可承担多角色/多轮次，但同一轮次同一角色重复会被阻止。</li>
              <li><strong>访问验证</strong>：可由配置 `signerAuthMinLevel` 设定最低核验等级；若要求至少邮箱验证码，发送前会校验每位行动参与方的验证方式是否符合要求。</li>
              <li>参与方校验（姓名、邮箱格式、重复行）实时提示；保存参与方不再依赖信封标题是否已填。</li>
            </ol>

            <h3 className="manual-h3"><PenLine size={16} /> 第 3 步 · 放置字段</h3>
            <div className="manual-table-wrap">
              <table className="manual-table">
                <thead>
                  <tr><th>字段类型</th><th>用途</th><th>属性与说明</th></tr>
                </thead>
                <tbody>
                  {FIELD_ROWS.map((row) => (
                    <tr key={row[0]}>{row.map((cell, i) => <td key={i}>{i === 0 ? <code className="mono">{cell}</code> : cell}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ol className="manual-steps">
              <li>选择「正在为谁放置」（或点击颜色图例切换参与方），从字段面板点击/拖拽字段到文档页面；选中字段后拖动、缩放，右侧属性面板可改标签、必填/只读、日期格式、签名样式、校验规则或删除。</li>
              <li>每位签署方有专属颜色：控件边框、底色、标签与手柄同色，标签显示「归属人 · 类型 *」，避免放错人。</li>
              <li><strong>统一校验规则</strong>：每位签署方（签字、审阅、审批）至少要有 1 个归属本人的 signature 字段；只放文本/日期/审批意见不算满足。抄送人、需查看方不需要字段也不参与校验。</li>
            </ol>

            <h3 className="manual-h3"><CheckCircle2 size={16} /> 第 4 步 · 检查并发送</h3>
            <ol className="manual-steps">
              <li>填写<strong>信封名称</strong>（必填，新信封不会预设标题）与邮件主题（留空时会自动建议「请签署《标题》」），确认到期天数与提醒设置、消息内容。</li>
              <li>点击<strong>「检查并发送」</strong>（顶部按钮或步骤条均同）：系统一次性校验文档就绪、参与方、字段门槛、标题/主题、有效期与提醒合法性。本节校验只在点击时执行一次，修改内容会隐藏旧结果，不实时反复校验。</li>
              <li>若有问题会停留在对应步骤并列出缺失项（例如某位签署方缺少签名字段），补齐后再次点击即可；服务端发送与更正接口按同一标准兜底。</li>
              <li>通过后点击「确认发送」。发送成功会冻结快照、生成参与方凭证并通知当前轮次参与方；如开启访问码，请通过安全方式告知收件人。</li>
            </ol>
            <Callout tone="warn">
              <strong>发送后不可直接修改文档与字段。</strong>需要变更请使用「更正」（仅限未完成参与方与新增非签署角色）或作废后新建。
            </Callout>
          </section>

          <section id="manual-signing" className="panel manual-section">
            <SectionTitle no="04" title="签署、审阅与审批" />
            <p className="manual-lead">参与方无需安装软件，打开邮件或链接进入签署页；每一步只有一个主行动。移动端与桌面端均可使用。</p>

            <h3 className="manual-h3"><PenLine size={16} /> 签署人操作步骤</h3>
            <ol className="manual-steps">
              <li><strong>打开链接</strong>：以最新邮件中的链接为准。链接无效、已过期、已完成、非当前轮次或已被移除时会显示对应说明。</li>
              <li><strong>访问验证</strong>：按发起人设置，无需验证 / 输入访问码 / 邮箱验证码（首选）。邮箱验证码默认 10 分钟有效，连续失败会临时锁定；重发不会重置已累计失败次数。</li>
              <li><strong>同意电子记录与签名披露声明</strong>：阅读当前信封锁定的披露版本，勾选同意并继续；系统记录版本、哈希、时间、IP 与浏览器 UA。不同意则无法继续。</li>
              <li><strong>确认签署意图</strong>：勾选确认由本人签署并为内容负责后进入填写。</li>
              <li><strong>阅读与填写</strong>：左侧/顶部为文档阅读器，右侧/底部为字段清单；点击字段定位并填写。日期字段自动生成，签名/首字母字段可点击选择「手写绘制 / 键入 / 上传图片」并采用。</li>
              <li><strong>签名可以跳过</strong>：不强制手写，直接点击完成确认时系统会按已验证身份与姓名生成电子签名记录（依据您已完成的身份验证与确认）；之后仍可更改。</li>
              <li><strong>附件字段</strong>：按提示上传附件（PDF/DOCX/PNG/JPG/WEBP/TXT），扫描通过后状态变为可用，必填附件未通过前不能完成。</li>
              <li><strong>完成 / 暂存 / 拒绝</strong>：点击完成并二次确认后提交；可随时「暂存并退出」保留已填值稍后继续；拒绝需填写原因并二次确认，拒绝会终止整个信封。</li>
            </ol>

            <div className="manual-grid two">
              <div className="manual-card">
                <h3><ShieldCheck size={16} /> 审阅人</h3>
                <p>完成访问验证与披露同意后，查阅文档，点击「确认已审阅」即完成本次审阅；<strong>无需手写签名</strong>，也无需额外填写非必填字段。若轮到下一轮次，路由引擎会在所有当前必办完成后自动推进。</p>
              </div>
              <div className="manual-card">
                <h3><CheckCircle2 size={16} /> 审批人</h3>
                <p>完成访问验证与披露同意后，查看文档并选择<strong>同意</strong>（可填写审批意见）或<strong>拒绝</strong>（必须填写原因）。同意即完成本步骤；拒绝会终止信封并通知相关人员。<strong>无需手写签名。</strong></p>
              </div>
              <div className="manual-card">
                <h3><Users size={16} /> 抄送人</h3>
                <p>轮次到达时收到当前副本，信封完成后收到最终副本。抄送不阻塞流程；查看/下载受信封查看权限策略约束。</p>
              </div>
              <div className="manual-card">
                <h3><FileCheck2 size={16} /> 需查看方（Certified Delivery）</h3>
                <p>不分配字段、不阻塞路由；打开页面即记录送达查看（IP/UA/时间），完成后可下载最终副本，不受签署完成后禁止直接下载的限制。</p>
              </div>
            </div>
            <Callout tone="info">
              同一收件人同一时间仅允许一个标签页编辑（单标签编辑锁，默认 30 分钟无操作释放）；多标签打开时其他标签为只读提示，避免并发覆盖。
            </Callout>
          </section>

          <section id="manual-access" className="panel manual-section">
            <SectionTitle no="05" title="查看权限、查看申请与发起人交接" />
            <ol className="manual-steps">
              <li><strong>可见范围</strong>：开启 `envelopeAccessControl` 后，所有者与审计员可见全部信封；管理员与发件人仅可见自己发起的、作为交接受让人的、或本人获得临时授权的信封。列表、工作台、详情、下载、评论、另存模板与公共 API 统一按此范围执行。</li>
              <li><strong>签署完成后申请查看</strong>：签署人/审阅人/审批人完成后不会直接获得下载；可在完成页或「我参与签署的信封」（信封列表页签）对目标信封点击申请，填写理由（2–500 字）提交。</li>
              <li><strong>发起人审批</strong>：发起人会收到独立的申请邮件（主题包含申请人姓名，含「同意查看」「拒绝申请」链接），同时「查看申请」页会列出待审批与已发起申请。审批需登录对应审批人账号；同意后默认授予 72 小时查看/下载权限，申请人会收到邮件通知，拒绝后可重新申请。</li>
              <li><strong>发起人交接</strong>：发起人可在信封详情页「发起人交接」指定在职成员为交接受让人。仅当原发起人不再是在职成员（停用/移除）时，才由交接人审批新申请；发起人在职期间仍由本人审批。</li>
              <li><strong>撤回</strong>：申请人可在「查看申请」中撤回尚未处理的申请。</li>
            </ol>
          </section>

          <section id="manual-manage" className="panel manual-section">
            <SectionTitle no="06" title="发送后管理：重发、更正、作废、提醒与到期" />
            <div className="manual-table-wrap">
              <table className="manual-table">
                <thead>
                  <tr><th>操作</th><th>适用状态</th><th>说明</th></tr>
                </thead>
                <tbody>
                  <tr><td><strong>重发邀请</strong></td><td>已发送 / 投递中 / 更正后</td><td>向当前轮次未完成参与方重发；同一收件人默认 60 秒冷却，防止轰炸。</td></tr>
                  <tr><td><strong>提醒</strong></td><td>进行中</td><td>按创建时配置自动发送（首次天数、间隔、最大次数）；也可手动提醒当前轮次未完成参与方。</td></tr>
                  <tr><td><strong>更正</strong></td><td>已发送（未完成部分参与方）</td><td>仅可修改/删除尚未完成的参与方（姓名、邮箱、顺序、验证方式），或新增抄送人/无字段审批人/需查看方；不可改文档、字段、已完成参与方，也不能新增签署人。更正期间暂停签署（默认 30 分钟超时自动取消），旧链接失效，保存后向受影响参与方发送新链接。</td></tr>
                  <tr><td><strong>作废</strong></td><td>已发送 / 投递中 / 更正中</td><td>必须填写作废原因并二次确认；作废后链接失效、不可恢复，保留审计与历史证据。</td></tr>
                  <tr><td><strong>删除草稿</strong></td><td>草稿</td><td>二次确认后软删除，不再可发送；对象存储无引用内容由存储清理回收。</td></tr>
                  <tr><td><strong>自动到期</strong></td><td>进行中</td><td>超过有效期后后台自动置为已作废（原因 expired），链接失效并通知相关方。创建时可设置到期天数与提醒策略。</td></tr>
                </tbody>
              </table>
            </div>
            <Callout tone="warn">
              信封进入已完成 / 已拒绝 / 已作废后为终态，不能撤销；如需重新签署请新建信封。
            </Callout>
          </section>

          <section id="manual-evidence" className="panel manual-section">
            <SectionTitle no="07" title="完成产物、数字签名与证据校验" />
            <ol className="manual-steps">
              <li><strong>生成时点</strong>：全部必办参与方完成后，后台生成合并 PDF、完成证书 PDF 与证据数据；详情页可下载。若生成失败可重试；已按留存策略清理的信封不可重建。</li>
              <li><strong>合并 PDF 内容</strong>：按文档顺序合并并压平字段与签名覆盖层，追加完成证书页；落款含两位签署方的签名章/自动电子签名及证书信息。</li>
              <li><strong>PDF 数字签名</strong>：完成时以系统自建 CA（根 RSA-3072 + 签名证书 RSA-2048）写入标准的 `/adbe.pkcs7.detached` 分离式 CMS 签名，覆盖除签名值外的整个文件字节范围。Adobe Reader 能识别签名域；由于自建根非公共受信 CA，首次需在「设置 → 自建 CA」下载根证书并导入受信任根列表。系统不宣称公共信任、持牌 CA 或 QES 资质。</li>
              <li><strong>完成证书</strong>：列明信封标题/ID、文档哈希、参与方与状态、验证方式、时间线、证据链头、披露版本与所需声明。</li>
              <li><strong>证据包（ZIP）</strong>：包含 manifest、events.json、certificate.pdf、combined.pdf、CA 根证书与签名者证书、manifest 签名及离线校验脚本。可在离线机器运行 `verify_evidence_package.py`；也可通过公开接口上传校验。</li>
              <li><strong>公开校验</strong>：访问 `/verify`，输入 Envelope ID 与证书上的校验码，返回哈希链是否完整（不返回姓名、邮箱、文档内容）。</li>
              <li><strong>历史产物重试</strong>：旧格式（缺少数字签名/证书页）的已完成信封，可在详情页点击「重试生成产物」（需再认证）；如提示需要通行密钥强再认证，请先注册 Passkey。</li>
            </ol>
          </section>

          <section id="manual-templates" className="panel manual-section">
            <SectionTitle no="08" title="模板与批量发送" />
            <ol className="manual-steps">
              <li><strong>另存为模板</strong>：在草稿信封详情页选择「另存为模板」，将文档、参与方槽位、字段配置保存为模板；模板快照不保存访问码等敏感信息。</li>
              <li><strong>使用模板</strong>：侧栏「模板」中查看、使用或删除模板；使用时填写标题、各槽位姓名/邮箱（及访问码），系统自动映射文档与字段生成新草稿。</li>
              <li><strong>批量发送</strong>：模板页「批量发送」上传 CSV（列：`title`、`slot&#123;n&#125;_name`、`slot&#123;n&#125;_email`，访问码模板另需 `slot&#123;n&#125;_code`），单次 ≤100 行、≤1MB；系统逐行创建并发送，返回成功/失败明细，可下载模板 CSV 样例。</li>
            </ol>
          </section>

          <section id="manual-members" className="panel manual-section">
            <SectionTitle no="09" title="成员、角色与权限矩阵" />
            <div className="manual-grid two">
              <div className="manual-card">
                <h3><Users size={16} /> 角色说明</h3>
                <ul className="manual-bullets">
                  <li><strong>所有者 owner</strong>：工作区创建者，拥有全部权限，不可被移除或降级到 0 位在职所有者。</li>
                  <li><strong>管理员 admin</strong>：默认具备信封、模板、成员、配置、集成、开发者、审计、报表、存储与留存权限，可按矩阵裁剪。</li>
                  <li><strong>发件人 sender</strong>：默认创建/发送/管理信封、管理模板、查看报表；在查看权限控制下仅见自己发起的/交接/获授权的信封。</li>
                  <li><strong>审计员 auditor</strong>：只读查看/导出审计与报表、查看存储；不参与签署与配置。</li>
                </ul>
              </div>
              <div className="manual-card">
                <h3><ShieldCheck size={16} /> 成员管理与再认证</h3>
                <ul className="manual-bullets">
                  <li>成员管理页可邀请成员（设置角色）、修改角色、停用/恢复、移除成员；停用或移除会立即吊销该成员的会话、可信浏览器、再认证令牌、API Key 与 Webhook。</li>
                  <li>所有权转让需所有者执行并使用<strong>通行密钥强再认证</strong>；最后一位在职所有者受保护。</li>
                  <li>角色权限可在「角色与权限」（配置中心权限矩阵）按 13 个权限点勾选，保存后立即对接口与菜单生效；所有者恒为全部权限。</li>
                  <li>修改成员、工作区、IP 规则、配置等敏感操作会弹出「敏感操作再确认」密码框，10 分钟内同类操作免重复验证。</li>
                </ul>
              </div>
            </div>
          </section>

          <section id="manual-governance" className="panel manual-section">
            <SectionTitle no="10" title="审计、报表、留存与存储" />
            <ol className="manual-steps">
              <li><strong>审计日志</strong>：记录登录、配置、成员、信封与签署相关操作，以及信封/文档/附件/产物/证据包的查看与下载（可识别操作者与对象）。页面支持筛选、链完整性校验、手动写入外部锚定与 CSV/JSON 导出。审计日志仅追加不可修改，并按工作区形成哈希链。</li>
              <li><strong>外部锚定</strong>：审计链头定期（默认每 5 分钟）写入带对象锁（Object Lock）的独立存储桶，也可手动锚定；校验时会同时返回本地链结果与锚定一致性。</li>
              <li><strong>报表分析</strong>：按 UTC 日期区间查看创建、完成、拒绝、作废、平均/中位签署耗时与每日趋势；可导出合规台账 CSV/JSON（导出需权限，部分导出需再认证）。数据可见范围受信封权限约束。</li>
              <li><strong>留存与法律保全</strong>：设置页可查看留存预览（天数为 `retentionDays`，默认 3650 天，0 为关闭），后台每 30 分钟自动清理超期终态信封；法律保全中的信封受保护不清理。执行清理为高风险操作，需通行密钥强再认证。清理保留占位记录、状态、事件链与审计，删除文档/签名/附件内容。</li>
              <li><strong>存储与清理</strong>：存储页展示物理占用、逻辑占用、去重节省、按信封 Top 与可清理候选人；清理孤儿对象需输入完整工作区名称并再认证，全部留痕。</li>
            </ol>
          </section>

          <section id="manual-config" className="panel manual-section">
            <SectionTitle no="11" title="配置中心与消息服务" />
            <p className="manual-lead">入口：侧栏「配置中心 / 消息服务」（需相应权限）。所有可变业务内容尽量由配置驱动，修改无需改代码。</p>
            <div className="manual-grid two">
              <div className="manual-card">
                <h3><FileText size={16} /> 配置中心标签</h3>
                <ul className="manual-bullets">
                  <li><strong>功能开关</strong>：35 个 `features` 布尔开关（模板、批量、评论、需查看、附件、扫描、API Key、Webhook、嵌入签署、DOCX 转换、通行密钥、短信、查看权限、R4 治理等）。</li>
                  <li><strong>权限矩阵</strong>：13 个权限点 × admin/sender/auditor，可勾选配置。</li>
                  <li><strong>参数</strong>：36 个参数（品牌、有效期、上传上限、验证码/锁定、提醒、留存、嵌入、限流、再认证等）。</li>
                  <li><strong>文案 / 字段定义 / 展示规则 / 数据映射 / JSON 预览</strong>：文案插值、字段类型属性与显隐、角色/导航/区块显示规则、状态与角色标签映射，以及完整 JSON 核对。</li>
                </ul>
              </div>
              <div className="manual-card">
                <h3><ShieldCheck size={16} /> 消息服务</h3>
                <ul className="manual-bullets">
                  <li><strong>邮件发送（SMTP）</strong>：服务器、端口、加密方式（SSL/STARTTLS/无）、账号、密码、发件人邮箱/显示名、超时、开关；保存即生效并可发送测试邮件；关闭时回退部署环境变量（开发为 Mailpit）。</li>
                  <li><strong>阿里云号码认证服务（PNVS 短信）</strong>：AccessKey、签名、模板 Code、参数、方案名、验证码长度/有效期/间隔、国家码；用于登录/注册真人验证的短信验证码，可测试发送。</li>
                  <li>密码与 AccessKey Secret 使用 AES-256-GCM 加密存储，页面仅显示「已设置」，不回显明文，不进入公开配置、版本快照或恢复默认。</li>
                </ul>
              </div>
            </div>
          </section>

          <section id="manual-developer" className="panel manual-section">
            <SectionTitle no="12" title="开发者与集成" />
            <ol className="manual-steps">
              <li><strong>API Key</strong>：开发者页创建（仅创建时展示一次明文，服务端只存哈希），可设置名称与权限范围（read / send）。调用时放在 `X-API-Key` 或 `Authorization: Bearer` 头中；可随时撤销。</li>
              <li><strong>公共 API</strong>：支持查询工作区信息与信封、获取信封详情/产物、从模板创建并发送信封等；按 API Key 限流（默认 60 次/分钟），超限返回 429 与 `Retry-After`。API Key 的有效可见范围跟随创建者身份。</li>
              <li><strong>Webhook</strong>：创建端点并订阅事件（信封发送/完成/拒绝/作废/过期/更正、参与方完成等）；投递头包含 HMAC-SHA256 签名 `X-Qiyin-Signature`（基于时间戳与请求体），失败按指数退避最多重试 5 次，可在页面查看投递记录并发送测试。</li>
              <li><strong>嵌入式签署</strong>：公共 API 为指定参与方生成一次性嵌入签署链接；首次打开建立既有签署会话，重复使用会失效。当前为顶层窗口跳转（非 iframe），保持 SameSite Cookie 与安全响应头；生产需稳定 HTTPS 域名。</li>
            </ol>
          </section>

          <section id="manual-faq" className="panel manual-section">
            <SectionTitle no="13" title="常见问题 FAQ" />
            <div className="manual-faq">
              {FAQS.map((item, i) => (
                <details key={i} className="manual-faq-item" open={i === 0}>
                  <summary>
                    <span className="manual-faq-q">Q{i + 1}</span>
                    <span>{item.q}</span>
                  </summary>
                  <div className="manual-faq-a">{item.a}</div>
                </details>
              ))}
            </div>
            <div className="manual-help-foot">
              <div>
                <strong>还没解决？</strong>
                <span>请附上信封 ID、发生时间与截图/请求 ID 联系系统管理员；管理员可结合审计日志与后台日志定位。</span>
              </div>
              <Link className="manual-link" to="/app/settings">
                前往设置 <ArrowRight size={14} />
              </Link>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
