import React from "react";
import { SealLogo } from "./ui";
import { useConfig } from "../config/ConfigProvider";

export function AuthAside({
  eyebrow,
  headline,
  subtitle,
}: {
  eyebrow: string;
  headline: string;
  subtitle: string;
}) {
  const { t, config } = useConfig();
  return (
    <aside className="auth-brand-panel">
      <div className="auth-watermark" aria-hidden="true">契</div>
      <div className="auth-brand-top">
        <SealLogo size={44} light />
        <div>
          <div className="auth-brand-name">{config.params.brandWordmark || config.params.brandName}</div>
          <div className="auth-brand-latin">{config.params.brandLatin}</div>
        </div>
      </div>
      <div className="auth-brand-copy">
        <div className="eyebrow light">{eyebrow}</div>
        <h1 className="auth-headline">{headline}</h1>
        <p className="auth-subline">{subtitle}</p>
      </div>
      <ul className="auth-features">
        <li><span>01</span>{t("auth.feature.one", {}, "顺序 · 并行 · 混合路由")}</li>
        <li><span>02</span>{t("auth.feature.two", {}, "字段级校验与必填控制")}</li>
        <li><span>03</span>{t("auth.feature.three", {}, "完成证书与可校验证据链")}</li>
      </ul>
      <div className="auth-brand-foot">
        <span>{config.params.brandTagline}</span>
        <span className="auth-copyright">© {new Date().getFullYear()} {config.params.brandLatin}</span>
      </div>
    </aside>
  );
}

export function AuthMobileBrand() {
  const { config } = useConfig();
  return (
    <div className="auth-mobile-brand">
      <SealLogo size={34} />
      <span>{config.params.brandWordmark || config.params.brandName}</span>
    </div>
  );
}
