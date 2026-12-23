/**
 * Render-error boundary: a thrown render shows a short notice with Reload
 * instead of a blank page. `resetKey` changing (e.g. a different session or
 * view) clears the error so navigating away recovers without a reload.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Where this boundary sits, for the console log and the notice. */
  label?: string;
  /** When this value changes, a caught error is cleared and children re-render. */
  resetKey?: unknown;
  /** `page` fills the viewport (root); `pane` fits inside a content area. */
  variant?: 'page' | 'pane';
}

interface ErrorBoundaryState {
  error: Error | null;
  resetKey: unknown;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) return { resetKey: props.resetKey, error: null };
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[afk web] render error${this.props.label ? ` in ${this.props.label}` : ''}:`, error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const page = this.props.variant !== 'pane';
    return (
      <div
        role="alert"
        className={page
          ? 'flex h-screen w-full flex-col items-center justify-center gap-3 p-6 text-center'
          : 'flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center'}
      >
        <p className="text-sm font-medium text-foreground">Something went wrong{this.props.label ? ` in ${this.props.label}` : ''}.</p>
        <p className="max-w-md text-xs text-muted-foreground">
          This part of the page failed to display. Reloading usually fixes it; your sessions keep running on the server.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-secondary"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
          {!page && (
            <button
              type="button"
              className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-secondary"
              onClick={() => this.setState({ error: null })}
            >
              Try again
            </button>
          )}
        </div>
      </div>
    );
  }
}
