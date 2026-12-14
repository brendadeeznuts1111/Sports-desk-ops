import {
  useEffect,
  useState,
  useRef,
  type CSSProperties,
  type ReactElement,
} from "react";
import { browserDeskRequestHeaders } from "../api_request.ts";
import { alertReference } from "../alert_audit.ts";
import { trackedFetch } from "../api_usage.ts";
import type { DashboardAlertRecord } from "../types.ts";
import {
  flexColumn,
  flexRow,
  textTone,
  token,
  hairline,
  chipBox,
  toggleChip,
  toneChip,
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
  upload: { display: "block", marginTop: 6, maxWidth: "100%" },
  full: {
    objectFit: "contain",
    display: "block",
    width: "100%",
    height: "100%",
  },
  fileList: {
    ...textTone("--sd-text-muted", "11px"),
    overflowWrap: "anywhere",
  },
  panel: {
    flex: "1 1 100%",
    gridColumn: "1 / -1",
    minWidth: 0,
    border: hairline("--sd-palette-slate-800"),
    borderRadius: 8,
    padding: 12,
    ...textTone("--sd-text-primary", "12px"),
  },
  toggle: { cursor: "pointer", fontWeight: 600 },
  controls: { ...flexColumn("10px"), margin: "12px auto 0", maxWidth: 800 },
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
  source: "alert-ledger" | "ticker-shadow" | "synthetic";
  revision: string;
  reference: string;
  placeholder: string;
  files: string[];
  observedAt: string;
  updatedAt: string;
  seriesUnit: string;
  heatmapUnit: string;
  telemetryStatus:
    "recorded" | "unreported" | "invalid_measurement" | "pipe_buf_budget";
  failedAttempts: number | null;
  retriedFrom: string | null;
}

const views = [
  { name: "Card", file: "card.png", preview: "preview.webp" },
  { name: "Heatmap", file: "heatmap.png", preview: "heatmap.png" },
  { name: "Trend", file: "sparkline.webp", preview: "sparkline.webp" },
  { name: "L2 depth", file: "depth.webp", preview: "depth.webp" },
] as const;
const bundle = "bundle.tar.zst";
const utc = (stamp: string) => stamp.slice(0, 19).replace("T", " ") + " UTC";
const row = flexRow("8px", { wrap: true, center: true });
const chip = { ...chipBox("sm"), cursor: "pointer" };
const currentChip = { ...chip, ...toggleChip(true) };
const otherChip = { ...chip, ...toggleChip(false) };
const action = { ...chip, ...toneChip("accent", 14, 38) };
const warning = textTone("--sd-state-warn", "12px");
const omissions = {
  recorded: "",
  unreported: "No trading telemetry was recorded.",
  invalid_measurement: "Invalid telemetry was excluded at capture.",
  pipe_buf_budget: "Telemetry exceeded the ledger size limit and was omitted.",
};

function downloadError(status: number) {
  switch (status) {
    case 401:
    case 403:
      return "Check your dashboard session and try again.";
    case 409:
      return "This delivery changed. Refresh the preview before exporting.";
    case 413:
      return "Choose a screenshot under 8 MiB and 16 million pixels.";
    case 415:
    case 422:
      return "Unable to process the evidence. Check the delivery or choose another screenshot.";
    case 503:
      return "The renderer is busy. Try again in a moment.";
    default:
      return "Download failed. Refresh the preview and try again.";
  }
}

function IncidentPreview({
  id,
  refresh,
}: {
  readonly id: string;
  readonly refresh: () => void;
}): ReactElement {
  const base = "/api/incident/" + encodeURIComponent(id) + "/";
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<(typeof views)[number]>(views[0]);
  const [shot, setShot] = useState<File | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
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
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [base]);
  if (failed)
    return (
      <div style={row}>
        <span role="status" style={warning}>
          {error || "Preview unavailable. Check the delivery and try again."}
        </span>
        <button type="button" style={action} onClick={refresh}>
          Refresh preview
        </button>
      </div>
    );
  if (!preview) return <span role="status">Preparing preview…</span>;
  const link = (file: string) =>
    base + file + "?revision=" + encodeURIComponent(preview.revision);

  async function download(file: string, reference: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    const attachment = file === bundle ? shot : null;
    try {
      const res = await trackedFetch(link(file), {
        signal: controller.signal,
        ...(attachment
          ? {
              method: "POST",
              headers: {
                ...browserDeskRequestHeaders("POST"),
                "Content-Type": "application/octet-stream",
              },
              body: attachment,
            }
          : {}),
      });
      if (controller.signal.aborted) return;
      const mime =
        file === bundle
          ? "application/zstd"
          : file.endsWith(".png")
            ? "image/png"
            : "image/webp";
      if (!res.ok || res.headers.get("content-type")?.split(";")[0] !== mime) {
        setError(downloadError(res.status));
        if (res.status === 409) setFailed(true);
        return;
      }
      const blob = await res.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "incident-" + reference + "-" + file;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (!controller.signal.aborted) setError(downloadError(0));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const card = view.file === "card.png";
  const shadow = preview.source === "ticker-shadow";
  const records = shadow ? "Shadow records" : "Recorded alerts";
  const series =
    preview.seriesUnit === "liability-cents"
      ? "Liability"
      : records + " per 5 min";
  const heat =
    preview.heatmapUnit === "venue-share-bps"
      ? "Venue share"
      : records + " by tier";
  const label = card
    ? series + " · " + heat
    : view.name === "Trend"
      ? series
      : view.name === "Heatmap"
        ? heat
        : "L2 sizes relative to the largest level";
  return (
    <div style={flexColumn("10px")}>
      <div style={row} role="group" aria-label="Preview chart">
        {views
          .filter((item) => preview.files.includes(item.file))
          .map((item) => (
            <button
              type="button"
              key={item.file}
              aria-pressed={view === item}
              style={view === item ? currentChip : otherChip}
              onClick={() => {
                if (view !== item) {
                  setLoaded(false);
                  setView(item);
                }
              }}
            >
              {item.name}
            </button>
          ))}
      </div>
      <div style={styles.imageFrame}>
        {card && !loaded && (
          <img alt="" src={preview.placeholder} style={styles.blur} />
        )}
        <img
          key={view.file}
          src={link(view.preview)}
          alt={"Incident " + view.name.toLowerCase() + " preview"}
          style={styles.full}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      </div>
      <div style={styles.fileList}>
        {shadow
          ? "Ticker shadow · no send"
          : preview.source === "synthetic"
            ? "Demo"
            : "Alert ledger"}{" "}
        · {utc(preview.observedAt)} · {label}
        <br />
        Updated {utc(preview.updatedAt)}
        {!shadow &&
          preview.failedAttempts !== null &&
          " · Failed attempts " + preview.failedAttempts}
        {preview.retriedFrom && " · Replay of " + preview.retriedFrom}
      </div>
      {omissions[preview.telemetryStatus] && (
        <span style={warning}>{omissions[preview.telemetryStatus]}</span>
      )}
      <div style={styles.fileList}>
        Bundle manifest ·{" "}
        {[...preview.files, ...(shot ? ["screenshot.webp"] : [])].join(" · ")}
      </div>
      <div style={row}>
        <label style={styles.fileList}>
          Optional screenshot · check for private details
          <input
            ref={upload}
            style={styles.upload}
            type="file"
            disabled={busy}
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0] ?? null;
              if (file && (!file.size || file.size > 8 * 1024 * 1024)) {
                e.currentTarget.value = "";
                setShot(null);
                setError(downloadError(413));
                return;
              }
              setError("");
              setShot(file);
            }}
          />
        </label>
        {shot && (
          <button
            type="button"
            style={action}
            disabled={busy}
            onClick={() => {
              if (upload.current) upload.current.value = "";
              setShot(null);
              setError("");
            }}
          >
            Remove screenshot
          </button>
        )}
      </div>
      <div style={row} aria-busy={busy}>
        <button
          type="button"
          style={action}
          disabled={busy || !loaded}
          onClick={() => void download(view.file, preview.reference)}
        >
          Download {view.name} {view.file.endsWith(".png") ? "PNG" : "WebP"}
        </button>
        <button
          type="button"
          style={action}
          disabled={busy || !loaded}
          onClick={() => void download(bundle, preview.reference)}
        >
          {shot ? "Export with screenshot" : "Export bundle"} (.tar.zst)
        </button>
        {busy && <span role="status">Preparing download…</span>}
      </div>
      {error && (
        <span role="alert" style={warning}>
          {error}
        </span>
      )}
    </div>
  );
}

export function IncidentExport({
  alerts,
  scope = "filter",
}: {
  readonly alerts: readonly DashboardAlertRecord[];
  readonly scope?: "ticket" | "delivery" | "filter";
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState("");
  const [reload, setReload] = useState(0);
  const choices = scope === "filter" ? alerts.slice(0, 50) : alerts;
  const firstId = choices[0]?.deliveryId;
  useEffect(() => {
    if (open && !selection && firstId) setSelection(firstId);
  }, [open, selection, firstId]);
  const selected = selection
    ? choices.find((row) => row.deliveryId === selection)
    : choices[0];
  return (
    <details
      onToggle={(e) => {
        const expanded = e.currentTarget.open;
        setOpen(expanded);
        if (expanded) setSelection(selected?.deliveryId ?? firstId ?? "");
      }}
      style={styles.panel}
    >
      <summary style={styles.toggle}>Incident artifacts</summary>
      {open && (
        <div style={styles.controls}>
          {choices.length > 0 && scope !== "delivery" && (
            <label style={flexColumn("6px")}>
              {scope === "ticket"
                ? "Records for this ticket and customer"
                : choices[0]?.status === "shadow"
                  ? "Recent shadow incidents"
                  : "Recent alerts in the current filter"}
              <select
                value={selected?.deliveryId ?? ""}
                onChange={(e) => setSelection(e.currentTarget.value)}
                style={styles.selector}
              >
                {!selected && (
                  <option value="" disabled>
                    Select a record
                  </option>
                )}
                {choices.map((item, i) => (
                  <option key={item.deliveryId} value={item.deliveryId}>
                    {i + 1}. {item.tier} · {item.status} · {utc(item.createdAt)}{" "}
                    · {alertReference(item)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {selected ? (
            <>
              <div style={styles.fileList}>
                {selected.status === "shadow"
                  ? "Shadow ID · no send"
                  : "Delivery ID"}{" "}
                · {selected.deliveryId}
              </div>
              <IncidentPreview
                key={JSON.stringify([
                  selected.deliveryId,
                  selected.updatedAt,
                  reload,
                ])}
                id={selected.deliveryId}
                refresh={() => setReload((n) => n + 1)}
              />
            </>
          ) : (
            <span role="status">
              {choices.length
                ? "This alert left the filter. Select another record."
                : "No incidents available. Refresh to check for new records."}
            </span>
          )}
        </div>
      )}
    </details>
  );
}
