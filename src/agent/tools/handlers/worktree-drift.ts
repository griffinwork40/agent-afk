/** Checkout ownership is independent of read scope, scratch roots and bypass. */
import path from 'node:path';
import { realpathSafe } from './path-policy.roots.js';

/** Compare physical paths, including the existing prefix of a not-yet-created target. */
export function checkoutDenial(checkout: string, target: string): string | undefined {
  const relative = path.relative(realpathSafe(checkout), realpathSafe(target));
  if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return undefined;
  return `Refusing ${target}: outside your isolated worktree ${checkout}. Use relative paths in the assigned checkout.`;
}
