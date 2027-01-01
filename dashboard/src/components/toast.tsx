import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

export type ToastType = "success" | "error" | "info";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  /** One small button (e.g. Retry). Clicking it also dismisses the toast. */
  action?: ToastAction;
  /** Lifetime in ms; `0` keeps the toast until dismissed. Defaults by type. */
  durationMs?: number;
}

interface Toast {
  id: number;
  message: string;
  type: ToastType;
  action?: ToastAction;
}

interface ToastContextValue {
  toast: (message: string, type?: ToastType, options?: ToastOptions) => void;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const TYPE_STYLES: Record<ToastType, string> = {
  success: "bg-green-700 text-white",
  error: "bg-red-600 text-white",
  info: "bg-muted text-muted-foreground border border-border",
};

/** Errors must stay long enough to read; confirmations can go quickly. */
export const DEFAULT_DURATION_MS: Record<ToastType, number> = {
  success: 3000,
  info: 4000,
  error: 10_000,
};

const MAX_TOASTS = 4;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.current.delete(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(() => {
    const live = timers.current;
    return () => { for (const timer of live.values()) clearTimeout(timer); live.clear(); };
  }, []);

  const toast = useCallback((message: string, type: ToastType = "info", options: ToastOptions = {}) => {
    const id = ++nextId.current;
    // The same message again replaces the old one instead of stacking, so a
    // repeating failure cannot fill the corner with copies.
    setToasts((prev) => {
      const replaced = prev.find((t) => t.message === message && t.type === type);
      if (replaced !== undefined) {
        const oldTimer = timers.current.get(replaced.id);
        if (oldTimer !== undefined) clearTimeout(oldTimer);
        timers.current.delete(replaced.id);
      }
      const others = prev.filter((t) => !(t.message === message && t.type === type));
      return [...others.slice(-(MAX_TOASTS - 1)), { id, message, type, action: options.action }];
    });
    const duration = options.durationMs ?? DEFAULT_DURATION_MS[type];
    if (duration > 0) {
      timers.current.set(id, setTimeout(() => dismiss(id), duration));
    }
  }, [dismiss]);

  return (
    <ToastContext.Provider value={{ toast, dismiss }}>
      {children}
      <div
        className="fixed bottom-20 right-4 z-50 flex flex-col gap-2 pointer-events-none"
        aria-live="polite"
        role="region" aria-label="Notifications"
        data-outside-modal
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.type === "error" ? "alert" : "status"}
            className={cn(
              "pointer-events-auto flex max-w-sm items-start gap-2 rounded-lg px-4 py-3 text-sm shadow-lg animate-slide-in-right",
              TYPE_STYLES[t.type]
            )}
          >
            <span className="min-w-0 flex-1 break-words">{t.message}</span>
            {t.action && (
              <button
                type="button"
                className="min-h-6 shrink-0 rounded px-1.5 font-medium underline underline-offset-2 hover:opacity-80"
                onClick={() => { dismiss(t.id); t.action!.onClick(); }}
              >
                {t.action.label}
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss notification"
              className="-m-0.5 flex size-6 shrink-0 items-center justify-center rounded opacity-70 hover:opacity-100"
              onClick={() => dismiss(t.id)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Like useToast, but null outside a provider (lets components fall back). */
export function useOptionalToast(): ToastContextValue | null {
  return useContext(ToastContext);
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within <ToastProvider>");
  return ctx;
}
