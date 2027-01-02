import { useEffect } from 'react';
import { setDocumentTitle } from '@/lib/document-title';

/** "(1 waiting) Fix the login bug · AFK": what is open, and what needs the user. */
export function viewTitle(name: string, waiting: number): string {
  return `${waiting > 0 ? `(${waiting} waiting) ` : ''}${name} · AFK`;
}

export function useViewTitle(name: string, waiting: number): void {
  useEffect(() => { setDocumentTitle(viewTitle(name, waiting)); }, [name, waiting]);
}
