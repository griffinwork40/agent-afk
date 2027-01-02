/**
 * The tab title has two owners: the app names what is on screen, and
 * use-tab-notification marks a finished turn. This keeps the two parts apart
 * so that neither overwrites the other.
 */
let base: string | null = null;
let badge = '';
let written: string | null = null;

/** Title without the badge. A title written by anyone else becomes the base. */
function currentBase(prefix: string): string {
  if (base === null || document.title !== written) {
    base = document.title.startsWith(prefix) ? document.title.slice(prefix.length) : document.title;
  }
  return base;
}

function write(): void {
  written = `${badge}${base ?? ''}`;
  document.title = written;
}

export function setDocumentTitle(title: string): void {
  base = title;
  write();
}

export function setTitleBadge(prefix: string): void {
  currentBase(prefix);
  badge = prefix;
  write();
}

export function clearTitleBadge(prefix: string): void {
  if (badge === '') return;
  currentBase(prefix);
  badge = '';
  write();
}
