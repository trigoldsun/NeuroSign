import React, { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, BadgeCheck, Check, ShieldAlert, ShieldCheck } from "lucide-react";
import { useConfig } from "../config/ConfigProvider";
import { Button, ErrorNotice, Field, Input, SealLogo, StatusBadge } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/format";

export function VerifyPage() {
  const { t, config, loading: cfgLoading } = useConfig();
  const [envelopeId, setEnvelopeId] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<any>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!envelopeId.trim() || !code.trim()) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await api("/verify", { method: "POST", body: JSON.stringify({ envelope_id: envelopeId.trim(), verification_code: code.trim().toUpperCase() }) });
      setResult(res);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="verify-shell">
      <header className="verify-head">
        <Link to="/" className="verify-brand">
          <SealLogo size={34} />
          <div><strong>{config.params.brandWordmark || config.params.brandName}</strong><span>{config.params.brandLatin}</span></div>
        </Link>
        <Link to="/login" className="text-link"><ArrowLeft size={14} /> {t("verify.back", {}, "返回首页")}</Link>
      </header>
      <main className="verify-main">
        <section className="verify-intro">
          <div className="eyebrow">{t("verify.eyebrow", {}, "公开校验")}</div>
          <h1 className="display">{t("verify.title", {}, "核验一份签署证据")}</h1>
          <p>{t("verify.help", {}, "输入 Envelope ID 与证书上打印的校验码，核验事件哈希链与产物指纹。不会展示姓名、邮箱或文档内容。")}</p>
          <div className="verify-seal-art" aria-hidden="true"><SealLogo size={120} light /></div>
          <div className="verify-points">
            <span><ShieldCheck size={15} /> 逐条重算事件哈希链</span>
            <span><ShieldCheck size={15} /> 核对封存链头与产物指纹</span>
            <span><ShieldCheck size={15} /> 不返回任何个人敏感信息</span>
          </div>
        </section>
        <section className="verify-card">
          <form onSubmit={(e) => void submit(e)} className="form-stack">
            <Field label={t("verify.envelopeId", {}, "Envelope ID")}>
              <Input value={envelopeId} onChange={(e) => setEnvelopeId(e.target.value)} placeholder={t("verify.envelopePlaceholder", {}, "例如：01J…")} autoComplete="off" spellCheck={false} className="mono" />
            </Field>
            <Field label={t("verify.code", {}, "校验码")}>
              <Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10))} placeholder={t("verify.codePlaceholder", {}, "证书右上角的 10 位校验码")} autoComplete="off" className="mono code-input" maxLength={10} />
            </Field>
            <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!envelopeId.trim() || code.length < 6}>
              {busy ? t("verify.checking", {}, "正在核验…") : t("verify.submit", {}, "开始校验")}
            </Button>
          </form>
          {error ? <ErrorNotice error={error} /> : null}
          {result ? (
            <div className={`verify-result ${result.valid ? "is-valid" : "is-invalid"}`}>
              <div className="verify-result-head">
                <div className={`verify-result-icon ${result.valid ? "ok" : "bad"}`}>{result.valid ? <Check size={24} /> : <ShieldAlert size={24} />}</div>
                <div>
                  <h2>{result.valid ? t("verify.valid", {}, "证据链完整，校验通过") : t("verify.invalid", {}, "未能通过校验")}</h2>
                  {!result.valid ? <p>{result.reason === "hash_mismatch" || result.reason === "head_mismatch" ? t("verify.chainBroken", { seq: result.first_invalid_seq || "?" }, `哈希链异常，首个异常序号：${result.first_invalid_seq || "?"}`) : result.reason || t("verify.invalidHelp", {}, "请确认 Envelope ID 与校验码是否一致。")}</p> : null}
                </div>
              </div>
              <dl className="verify-dl">
                <div><dt>{t("verify.status", {}, "当前状态")}</dt><dd><StatusBadge status={result.status} /></dd></div>
                <div><dt>{t("verify.events", {}, "事件总数")}</dt><dd>{result.event_count}</dd></div>
                <div><dt>{t("verify.completedAt", {}, "完成 / 终止时间")}</dt><dd>{formatDateTime(result.completed_at || result.voided_at, config.params.timezone)}</dd></div>
                <div className="full"><dt>{t("verify.chainHead", {}, "证据链头（SHA-256）")}</dt><dd className="mono break">{result.evidence_head_hash}</dd></div>
              </dl>
              <div className="verify-artifacts">
                <div className="props-subhead">{t("verify.artifacts", {}, "产物指纹")}</div>
                {result.artifacts?.length ? result.artifacts.map((a: any) => (
                  <div key={a.kind} className="verify-artifact-row">
                    <strong>{a.kind === "combined_pdf" ? t("verify.artifactCombined", {}, "合并 PDF") : t("verify.artifactCertificate", {}, "完成证书")}</strong>
                    <code className="mono break">{a.sha256}</code>
                  </div>
                )) : <p className="muted small">尚未生成副本指纹。</p>}
              </div>
            </div>
          ) : null}
          <p className="fine-print">{t("verify.usage", {}, "仅在完成或终止的信封上可校验；不提供数据修改能力。")}</p>
        </section>
      </main>
    </div>
  );
}
