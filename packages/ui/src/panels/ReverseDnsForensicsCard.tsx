import type React from "react";
import type { ReverseDnsForensicsView } from "../../../../lib/reverse_dns_forensics.ts";
import { formatReverseDnsForensicsPlain } from "../../../../lib/reverse_dns_forensics.ts";
import { textTone, tint } from "../style_primitives.ts";

export interface ReverseDnsForensicsCardProps {
  readonly view: ReverseDnsForensicsView;
}

export function ReverseDnsForensicsCard({
  view,
}: ReverseDnsForensicsCardProps): React.ReactElement {
  const lines = formatReverseDnsForensicsPlain(view);
  const highRisk = view.riskEmphasis === "HIGH_RISK";

  return (
    <div
      data-reverse-dns-forensics="true"
      data-ip={view.ipAddress}
      data-egress={view.egressCategory}
      style={{
        marginTop: "8px",
        padding: "10px 12px",
        borderRadius: "8px",
        border: `1px solid ${highRisk ? tint("--sd-risk-exposure", 45) : tint("--sd-state-ok", 35)}`,
        backgroundColor: highRisk
          ? tint("--sd-palette-red-900", 25)
          : tint("--sd-palette-emerald-900", 20),
        fontFamily: "var(--sd-font-mono)",
        fontSize: "12px",
        lineHeight: 1.55,
        color: "var(--sd-palette-slate-200)",
        whiteSpace: "pre-wrap",
      }}
    >
      {lines.map((line, idx) => {
        if (idx === 0) {
          return (
            <div
              key={line}
              style={textTone("--sd-state-accent", undefined, 700)}
            >
              {line}
            </div>
          );
        }
        if (line.includes("Classification")) {
          return (
            <div
              key={line}
              style={{
                color: highRisk
                  ? "var(--sd-palette-red-300)"
                  : "var(--sd-palette-green-300)",
              }}
            >
              {line}
            </div>
          );
        }
        if (line.includes("Desk note")) {
          return (
            <div
              key={line}
              style={{ color: "var(--sd-text-muted)", marginTop: "4px" }}
            >
              {line}
            </div>
          );
        }
        return <div key={line}>{line}</div>;
      })}
    </div>
  );
}
