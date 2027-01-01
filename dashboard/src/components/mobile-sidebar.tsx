import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { useModalFocus } from "@/hooks/use-modal-focus";

interface MobileSidebarProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

/** Tailwind's `md`: from here up the permanent sidebar replaces the drawer. */
const DESKTOP_QUERY = "(min-width: 48rem)";

export function MobileSidebar({ open, onClose, children }: MobileSidebarProps) {
  const drawerRef = useRef<HTMLDivElement>(null);
  useModalFocus(drawerRef, { active: open, onEscape: onClose });

  // Widening the window hides the drawer with CSS; an open one would keep
  // trapping focus while invisible, so close it for real.
  useEffect(() => {
    if (!open || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => { if (query.matches) onClose(); };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [open, onClose]);

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-40 bg-black/50 transition-opacity duration-200 md:hidden",
          open ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
        )}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer */}
      <div
        ref={drawerRef}
        className={cn(
          "fixed inset-y-0 left-0 z-50 w-max max-w-[85vw] overflow-hidden bg-sidebar transition-transform duration-200 ease-in-out md:hidden",
          open ? "translate-x-0" : "-translate-x-full"
        )}
        role="dialog"
        aria-label="Sidebar"
        aria-modal={open || undefined}
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
      >
        {children}
        {/* A touch screen reader has no Escape key and cannot reach the backdrop. */}
        <button
          type="button"
          onClick={onClose}
          className="sr-only focus:not-sr-only focus:absolute focus:right-12 focus:top-2 focus:rounded-md focus:bg-popover focus:px-3 focus:py-1.5 focus:text-sm"
        >
          Close sidebar
        </button>
      </div>
    </>
  );
}

interface HamburgerButtonProps {
  onClick: () => void;
  className?: string;
}

export function HamburgerButton({ onClick, className }: HamburgerButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      className={cn(
        "inline-flex items-center justify-center rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground md:hidden",
        className
      )}
      aria-label="Open sidebar"
    >
      <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  );
}
