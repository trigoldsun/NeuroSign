import React from "react";
import { DEFAULT_SIGNATURE_STYLE, shortenText } from "../lib/fieldOptions";

export interface SignatureStampProps {
  style?: string;
  imageUrl: string;
  name: string;
  email: string;
  reason: string;
  timeText: string;
  refId: string;
  className?: string;
}

/**
 * DocuSign-inspired electronic signature block.
 * Standard: rounded blue bracket + "ElectronicSigned by:" + signature + email + reference ID.
 * Detailed: corner bracket + shield + ElectronicSigned by + signature + signer name/email/reason/time + ID.
 */
export function SignatureStamp({ style, imageUrl, name, email, reason, timeText, refId, className }: SignatureStampProps) {
  const detailed = style === "detailed";
  const blue = "#1F55A3";
  const ink = "#111111";
  const muted = "#333333";
  if (!detailed) {
    return (
      <svg
        className={`sig-stamp${className ? ` ${className}` : ""}`}
        viewBox="0 0 640 280"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={`ElectronicSigned by ${name}`}
        data-style={style || DEFAULT_SIGNATURE_STYLE}
      >
        <path
          d="M 182 28 L 48 28 Q 24 28 24 52 L 24 232 Q 24 256 48 256 L 192 256"
          fill="none"
          stroke={blue}
          strokeWidth="7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <text x="202" y="41" fontSize="28" fontWeight="700" fill={ink} fontFamily="Helvetica, Arial, sans-serif">
          ElectronicSigned by:
        </text>
        <image href={imageUrl} x="150" y="58" width="332" height="124" preserveAspectRatio="xMidYMid meet" />
        <text x="162" y="212" fontSize="19" fill={muted} fontFamily="'Noto Sans SC Variable', 'PingFang SC', Arial, sans-serif">
          邮箱：{shortenText(email, 44)}
        </text>
        <text x="204" y="273" fontSize="19" fontWeight="700" fill={ink} letterSpacing="0.5" fontFamily="'Helvetica Neue', Arial, sans-serif">
          {refId}
        </text>
      </svg>
    );
  }
  return (
    <svg
      className={`sig-stamp${className ? ` ${className}` : ""}`}
      viewBox="0 0 640 420"
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={`ElectronicSigned by ${name}`}
      data-style={style || DEFAULT_SIGNATURE_STYLE}
    >
      <path
        d="M 162 28 L 46 28 Q 30 28 30 44 L 30 352 Q 30 368 46 368 L 198 368"
        fill="none"
        stroke={blue}
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M 16 168 L 44 168 L 44 194 C 44 214 38 224 30 232 C 22 224 16 214 16 194 Z" fill={blue} />
      <path d="M 16 168 L 30 168 L 30 232 C 22 224 16 214 16 194 Z" fill="#FFFFFF" />
      <text x="172" y="45" fontSize="26" fontWeight="700" fill={ink} fontFamily="Helvetica, Arial, sans-serif">
        ElectronicSigned by:
      </text>
      <image href={imageUrl} x="155" y="58" width="298" height="108" preserveAspectRatio="xMidYMid meet" />
      <text x="160" y="214" fontSize="21" fill={ink} fontFamily="'Noto Sans SC Variable', 'PingFang SC', Arial, sans-serif">
        签名者名称：{shortenText(name, 28)}
      </text>
      <text x="160" y="255" fontSize="21" fill={ink} fontFamily="'Noto Sans SC Variable', 'PingFang SC', Arial, sans-serif">
        邮箱：{shortenText(email, 44)}
      </text>
      <text x="160" y="296" fontSize="21" fill={ink} fontFamily="'Noto Sans SC Variable', 'PingFang SC', Arial, sans-serif">
        签名原因：{shortenText(reason, 30)}
      </text>
      <text x="160" y="337" fontSize="21" fill={ink} fontFamily="'Noto Sans SC Variable', 'PingFang SC', Arial, sans-serif">
        签名时间：{timeText}
      </text>
      <text x="206" y="393" fontSize="19" fontWeight="700" fill={ink} letterSpacing="0.5" fontFamily="'Helvetica Neue', Arial, sans-serif">
        {refId}
      </text>
    </svg>
  );
}
