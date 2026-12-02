import React from "react";
import { DASHBOARD_TAB_SPECS } from "./types.ts";
import { tint } from "./style_primitives.ts";

export interface ErrorBoundaryProps {
  readonly children: React.ReactNode;
  readonly resetKey?: string | number | undefined;
  readonly panelName?: string | undefined;
  readonly onReset?: (() => void) | undefined;
  readonly onNavigateSafe?: (() => void) | undefined;
  readonly fallback?:
    | ((info: {
        readonly error: Error;
        readonly componentStack: string | null;
        readonly reset: () => void;
      }) => React.ReactNode)
    | undefined;
}

export interface ErrorBoundaryState {
  readonly error: Error | null;
  readonly componentStack: string | null;
}

/**
 * Isolates panel render and state-hydration crashes inside the main workspace
 * so the sticky navigation bar, telemetry strip, and tab switcher remain
 * responsive for recovery.
 */
export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? null });
    console.error("[SportsDesk ErrorBoundary]", error, info.componentStack);
  }

  override componentDidUpdate(prevProps: Readonly<ErrorBoundaryProps>): void {
    if (
      this.state.error !== null &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ error: null, componentStack: null });
    }
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null, componentStack: null });
    this.props.onReset?.();
  };

  private readonly handleNavigateSafe = (): void => {
    this.setState({ error: null, componentStack: null });
    this.props.onNavigateSafe?.();
  };

  private readonly handleReload = (): void => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  override render(): React.ReactNode {
    const { error, componentStack } = this.state;
    if (error === null) {
      return this.props.children;
    }

    if (this.props.fallback) {
      return this.props.fallback({
        error,
        componentStack,
        reset: this.handleReset,
      });
    }

    const { panelName, onNavigateSafe } = this.props;
    const errorTitle = error.name
      ? `${error.name}: ${error.message || "Unexpected runtime error"}`
      : error.message || "Unexpected runtime error";
    const diagnosticText = [
      error.stack ?? `${error.name || "Error"}: ${error.message}`,
      componentStack ? `Component stack:${componentStack}` : null,
    ]
      .filter(Boolean)
      .join("\n\n");

    return (
      <section
        role="alert"
        data-error-boundary="true"
        style={{
          backgroundColor: "var(--sd-palette-slate-900)",
          border: `1px solid ${tint("--sd-risk-exposure", 45)}`,
          borderRadius: "10px",
          padding: "20px 24px",
          color: "var(--sd-text-primary)",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
          boxShadow: `0 10px 28px ${tint("--sd-palette-slate-950", 45)}`,
        }}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "10px",
            }}
          >
            <span
              style={{
                fontSize: "15px",
                fontWeight: 700,
                color: "var(--sd-palette-red-300)",
              }}
            >
              ⚠️ Panel Render Error
            </span>
            {panelName && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "999px",
                  border: `1px solid ${tint("--sd-state-accent", 35)}`,
                  backgroundColor: tint("--sd-state-accent", 12),
                  color: "var(--sd-palette-sky-300)",
                  fontSize: "11px",
                  fontWeight: 600,
                  fontFamily: "var(--sd-font-mono)",
                }}
              >
                panel: {panelName}
              </span>
            )}
          </div>
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              border: `1px solid ${tint("--sd-state-warn", 35)}`,
              backgroundColor: tint("--sd-state-warn", 12),
              color: "var(--sd-palette-amber-400)",
              fontSize: "11px",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            🛡️ autoExecute: false
          </span>
        </div>

        <p
          style={{
            margin: 0,
            fontSize: "13px",
            lineHeight: "1.5",
            color: "var(--sd-palette-slate-200)",
            fontFamily: "var(--sd-font-mono)",
          }}
        >
          {errorTitle}
        </p>

        {diagnosticText && (
          <details
            style={{
              border: "1px solid var(--sd-palette-slate-800)",
              borderRadius: "8px",
              backgroundColor: "var(--sd-palette-ink-254)",
              padding: "8px 12px",
            }}
          >
            <summary
              style={{
                cursor: "pointer",
                fontSize: "12px",
                fontWeight: 600,
                color: "var(--sd-text-muted)",
                userSelect: "none",
              }}
            >
              Stack & component trace
            </summary>
            <pre
              style={{
                margin: "10px 0 0",
                fontSize: "11.5px",
                lineHeight: "1.45",
                color: "var(--sd-text-secondary)",
                overflowX: "auto",
                whiteSpace: "pre",
                fontFamily: "var(--sd-font-mono)",
              }}
            >
              {diagnosticText}
            </pre>
          </details>
        )}

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "10px",
          }}
        >
          <button
            type="button"
            data-error-boundary-retry="true"
            onClick={this.handleReset}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid var(--sd-state-accent)",
              backgroundColor: tint("--sd-state-accent", 16),
              color: "var(--sd-palette-sky-100)",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            ↻ Retry Panel
          </button>
          {onNavigateSafe && (
            <button
              type="button"
              data-error-boundary-safe="true"
              onClick={this.handleNavigateSafe}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid var(--sd-palette-slate-700)",
                backgroundColor: "var(--sd-palette-slate-800)",
                color: "var(--sd-text-secondary)",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              ← Return to {DASHBOARD_TAB_SPECS.surveillance.label}
            </button>
          )}
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid var(--sd-palette-slate-700)",
              backgroundColor: "transparent",
              color: "var(--sd-text-muted)",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            ⟳ Reload Dashboard
          </button>
        </div>
      </section>
    );
  }
}
