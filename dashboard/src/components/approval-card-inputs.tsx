/**
 * Answer controls for approval cards beyond the basic confirm/number/text
 * rows: multi-select, free-text custom answers, form-mode schemas, URL mode.
 *
 * Contract (result shapes, matching the terminal REPL handler so every tool
 * reads the same content whichever keyboard answered):
 *   - confirm: accept `{ value: true | false }` (lsp-install-consent requires `value === true`)
 *   - text / number / choice: accept `{ value }`; multi_choice: `{ value: string[] }`
 *   - custom answer: accept `{ value: null, custom_value }` (exit_plan_mode feedback)
 *   - form: accept `{ [field]: value }` (path approval reads `content.choice`)
 *   - url: accept with no content; decline otherwise
 * A form whose schema cannot be rendered here offers Decline only; the user
 * can still answer in the terminal.
 */
import { useState } from 'react';
import { cn } from '@/lib/utils';
import type { PendingApproval } from '@/types/api';

export type Answer = (action: 'accept' | 'decline' | 'skip', content?: Record<string, unknown>) => void;

export function ActionButton({ onClick, disabled, label, variant }: {
  onClick: () => void;
  disabled: boolean;
  label: string;
  variant: 'primary' | 'ghost' | 'outline';
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'rounded px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50',
        variant === 'primary' && 'bg-primary text-primary-foreground hover:bg-primary/90',
        variant === 'ghost' && 'text-muted-foreground hover:text-foreground hover:bg-accent',
        variant === 'outline' && 'border border-border hover:bg-accent',
      )}
    >
      {label}
    </button>
  );
}

const inputClass = cn('flex-1 rounded border border-input bg-background px-2 py-1 text-sm', 'focus:outline-none focus:ring-1 focus:ring-ring');

export function MultiChoiceInput({ choices, busy, answer }: { choices: string[]; busy: boolean; answer: Answer }) {
  const [picked, setPicked] = useState<string[]>([]);
  const toggle = (c: string) => setPicked((p) => (p.includes(c) ? p.filter((x) => x !== c) : [...p, c]));
  return (
    <div className="flex flex-col gap-1.5">
      {choices.map((c) => (
        <label key={c} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={picked.includes(c)} onChange={() => toggle(c)} disabled={busy} />
          {c}
        </label>
      ))}
      <div className="flex justify-end">
        <ActionButton onClick={() => answer('accept', { value: picked })} disabled={busy || picked.length === 0} label="Submit" variant="primary" />
      </div>
    </div>
  );
}

export function CustomAnswerInput({ busy, answer }: { busy: boolean; answer: Answer }) {
  const [text, setText] = useState('');
  return (
    <div className="flex gap-2">
      <input type="text" aria-label="Your own answer" placeholder="Or type your own answer" value={text} onChange={(e) => setText(e.target.value)} disabled={busy} className={inputClass} />
      <ActionButton onClick={() => answer('accept', { value: null, custom_value: text })} disabled={busy || text.trim() === ''} label="Send" variant="primary" />
    </div>
  );
}

interface FieldDef { type?: unknown; enum?: unknown; title?: unknown }

/** The single field a form can be answered with here, or undefined when the schema is beyond this UI. */
function renderableField(schema: Record<string, unknown> | undefined): { key: string; options: string[] | 'boolean' } | undefined {
  const props = schema?.['properties'];
  if (typeof props !== 'object' || props === null) return undefined;
  const entries = Object.entries(props as Record<string, FieldDef>);
  if (entries.length !== 1) return undefined;
  const [key, def] = entries[0]!;
  if (Array.isArray(def.enum) && def.enum.every((v) => typeof v === 'string') && def.enum.length > 0) return { key, options: def.enum as string[] };
  if (def.type === 'boolean') return { key, options: 'boolean' };
  return undefined;
}

export function FormInput({ request, busy, answer }: { request: PendingApproval['request']; busy: boolean; answer: Answer }) {
  const field = renderableField(request.requestedSchema);
  if (!field) {
    return (
      <div className="flex items-center gap-2 justify-end">
        <p className="flex-1 text-xs text-muted-foreground">This form can only be filled in where it was asked (the terminal).</p>
        <ActionButton onClick={() => answer('decline')} disabled={busy} label="Decline" variant="ghost" />
      </div>
    );
  }
  const options = field.options === 'boolean' ? ['Yes', 'No'] : field.options;
  const valueOf = (o: string): unknown => (field.options === 'boolean' ? o === 'Yes' : o);
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <ActionButton key={o} onClick={() => answer('accept', { [field.key]: valueOf(o) })} disabled={busy} label={o} variant="outline" />
      ))}
    </div>
  );
}

export function UrlInput({ request, busy, answer }: { request: PendingApproval['request']; busy: boolean; answer: Answer }) {
  return (
    <div className="flex items-center gap-2 justify-end">
      {request.url && <a href={request.url} target="_blank" rel="noreferrer" className="flex-1 truncate text-xs underline">{request.url}</a>}
      <ActionButton onClick={() => answer('decline')} disabled={busy} label="Decline" variant="ghost" />
      <ActionButton onClick={() => answer('accept')} disabled={busy} label="Continue" variant="primary" />
    </div>
  );
}
