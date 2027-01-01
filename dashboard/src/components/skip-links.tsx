/**
 * First Tab stops on the page: jump past the chat list, which can be dozens
 * of stops long. Visible only while focused.
 */
const LINK = 'sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:border focus:border-input focus:bg-popover focus:px-4 focus:py-2.5 focus:text-sm focus:font-medium focus:text-popover-foreground focus:shadow-lg';

const TARGETS = {
  message: { selector: '[data-testid="composer-textarea"]', label: 'Skip to message field' },
  content: { selector: '#main', label: 'Skip to content' },
} as const;

/** Move focus to a skip target, when it is on the page. */
export function focusTarget(name: keyof typeof TARGETS): void {
  document.querySelector<HTMLElement>(TARGETS[name].selector)?.focus();
}

export function SkipLinks({ message }: { message: boolean }) {
  const names = message ? ['message', 'content'] as const : ['content'] as const;
  return (
    <>
      {names.map((name) => (
        <a key={name} href="#main" className={LINK}
          onClick={(e) => { e.preventDefault(); focusTarget(name); }}>
          {TARGETS[name].label}
        </a>
      ))}
    </>
  );
}
