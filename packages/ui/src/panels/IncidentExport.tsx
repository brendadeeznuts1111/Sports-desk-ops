import {
  useEffect,
  useState,
  type CSSProperties,
  type ReactElement,
} from "react";
import { trackedFetch } from "../api_usage.ts";
import type { DashboardAlertRecord } from "../types.ts";
import {
  flexColumn,
  flexRow,
  textTone,
  token,
  hairline,
} from "../style_primitives.ts";

const styles = {
  imageFrame: {
    position: "relative",
    aspectRatio: "1200 / 630",
    overflow: "hidden",
    borderRadius: 6,
  },
  blur: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
  },
  full: { display: "block", width: "100%", height: "100%" },
  fileList: {
    ...textTone("--sd-text-muted", "11px"),
    overflowWrap: "anywhere",
  },
  panel: {
    border: hairline("--sd-palette-slate-800"),
    borderRadius: 8,
    padding: 12,
    ...textTone("--sd-text-primary", "12px"),
  },
  toggle: { cursor: "pointer", fontWeight: 600 },
  controls: { ...flexColumn("10px"), marginTop: 12 },
  selector: {
    background: token("--sd-surface-chip"),
    color: token("--sd-text-primary"),
    border: hairline("--sd-palette-slate-800"),
    borderRadius: 6,
    padding: 8,
    width: "100%",
  },
} satisfies Record<string, CSSProperties>;

interface Preview {
  source: "alert-ledger" | "synthetic";
  revision: string;
  placeholder: string;
  files: string[];
  observedAt: string;
  heatmapUnit: string;
}

function IncidentPreview({ id }: { readonly id: string }): ReactElement {
  const base = "/api/incident/" + encodeURIComponent(id) + "/";
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void trackedFetch(base + "manifest.json", { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("ERR_PREVIEW_UNAVAILABLE");
        const data: Preview = await res.json();
        if (!controller.signal.aborted) setPreview(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [base]);
  if (failed)
    return (
      <span role="status">
        Preview unavailable. Close and reopen Incident artifacts to try again.
      </span>
    );
  if (!preview) return <span role="status">Preparing preview…</span>;
  const link = (file: string) =>
    base + file + "?revision=" + encodeURIComponent(preview.revision);
  return (
    <div style={flexColumn("10px")}>
      <div style={styles.imageFrame}>
        {!loaded && (
          <img alt="" src={preview.placeholder} style={styles.blur} />
        )}
        <img
          src={link("preview.webp")}
          alt="Incident card preview"
          style={styles.full}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      </div>
      <div style={textTone("--sd-text-muted", "11px")}>
        {preview.source === "synthetic" ? "Demo" : "Alert ledger"} ·{" "}
        {preview.observedAt.slice(0, 19).replace("T", " ")} UTC ·{" "}
        {preview.heatmapUnit === "venue-share-bps"
          ? "Venue share"
          : "Recorded alerts by tier"}
      </div>
      <div style={styles.fileList}>
        Bundle manifest · {preview.files.join(" · ")}
      </div>
      <div style={flexRow("16px", { wrap: true, center: true })}>
        {(["card.png", "heatmap.png", "bundle.tar.zst"] as const).map(
          (name, i) => (
            <a
              key={name}
              href={link(name)}
              download={name}
              style={textTone("--sd-state-accent", "12px", 600)}
            >
              {["Card PNG", "Heatmap PNG", "Export bundle (.tar.zst)"][i]}
            </a>
          ),
        )}
      </div>
    </div>
  );
}

export function IncidentExport({
  alerts,
}: {
  readonly alerts: readonly DashboardAlertRecord[];
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState("");
  const choices = alerts.slice(0, 50);
  const selected =
    choices.find((row) => row.deliveryId === selection) ?? choices[0];
  return (
    <details
      onToggle={(e) => setOpen(e.currentTarget.open)}
      style={styles.panel}
    >
      <summary style={styles.toggle}>Incident artifacts</summary>
      {open && (
        <div style={styles.controls}>
          {selected ? (
            <>
              <label style={flexColumn("6px")}>
                Recent alerts in the current filter
                <select
                  value={selected.deliveryId}
                  onChange={(e) => setSelection(e.currentTarget.value)}
                  style={styles.selector}
                >
                  {choices.map((row, i) => (
                    <option key={row.deliveryId} value={row.deliveryId}>
                      {i + 1}. {row.tier} · {row.status} ·{" "}
                      {row.createdAt.slice(0, 19).replace("T", " ")} UTC
                    </option>
                  ))}
                </select>
              </label>
              <div style={styles.fileList}>
                Delivery ID · {selected.deliveryId}
              </div>
              <IncidentPreview
                key={selected.deliveryId + selected.updatedAt}
                id={selected.deliveryId}
              />
            </>
          ) : (
            <span>
              No alerts loaded for this filter. Refresh or change the Alerts
              filter.
            </span>
          )}
        </div>
      )}
    </details>
  );
}
