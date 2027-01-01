import { useId, useState, useRef } from 'react';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';
import { keepFocus } from '@/lib/keep-focus';
import { cn } from '@/lib/utils';
import { apiFetch, ApiError } from '@/lib/api';
import { describeFailure } from '@/lib/describe-failure';
import type { PendingApproval } from '@/types/api';
import { ActionButton, CustomAnswerInput, FormInput, MultiChoiceInput, UrlInput } from './approval-card-inputs';

interface ApprovalCardsProps {
  approvals: PendingApproval[];
  onDismiss?: () => void;
}

interface ApproveBody {
  requestId: string;
  response: { action: 'accept' | 'decline' | 'skip'; content?: Record<string, unknown> };
}

async function answerApproval(body: ApproveBody): Promise<void> {
  await apiFetch('/api/approve', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Renders a single approval card based on its type. */
function ApprovalCard({
  approval,
  onAnswered,
}: {
  approval: PendingApproval;
  onAnswered: () => void;
}) {
  const { id, request } = approval;
  const [inputValue, setInputValue] = useState(
    typeof request.questionDefault === 'string' ? request.questionDefault : '',
  );
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = (action: 'accept' | 'decline' | 'skip', content?: Record<string, unknown>) => keepFocus(async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await answerApproval({ requestId: id, response: { action, content } });
      // Invariant: return focus only after the approval write succeeds.
      onAnswered();
      document.querySelector<HTMLTextAreaElement>('[data-testid="composer-textarea"]')?.focus();
    } catch (err) {
      // 409: another tab or the terminal answered first; the card is stale.
      if (err instanceof ApiError && err.status === 409) {
        onAnswered();
        document.querySelector<HTMLTextAreaElement>('[data-testid="composer-textarea"]')?.focus();
        return;
      }
      setError(`Failed to submit: ${describeFailure(err).message}`);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  });

  const type = request.mode === 'form' || request.mode === 'url' ? request.mode : (request.type ?? 'confirm');
  const messageId = useId();
  const min = request.questionMin ?? request.min;
  const max = request.questionMax ?? request.max;
  // Contract: confirm answers carry `{ value: boolean }` (see approval-card-inputs.tsx).
  const confirm = (yes: boolean) => void answer('accept', { value: yes });

  // D6: question-type approvals (choice, multi_choice, text, number) use a
  // question-mark icon and a neutral dialog label; only 'confirm' type uses
  // the warning triangle and "Approval required" framing.
  const isQuestion = type === 'choice' || type === 'multi_choice' || type === 'text' || type === 'number';
  const dialogLabel = request.title || (isQuestion ? 'Question' : 'Approval required');

  return (
    <div
      role="dialog"
      aria-label={dialogLabel}
      aria-describedby={messageId}
      aria-busy={busy}
      tabIndex={0}
      onKeyDown={e => {
        if (type !== 'confirm' || busy || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key.toLowerCase() === 'y' || e.key.toLowerCase() === 'n') {
          e.preventDefault();
          confirm(e.key.toLowerCase() === 'y');
        }
      }}
      className={cn(
        'rounded-lg border-2 p-3 text-sm',
        isQuestion
          ? 'border-blue-500/60 bg-blue-500/5'
          : 'border-yellow-500/60 bg-yellow-500/5',
        'focus-inset flex flex-col gap-2',
      )}
    >
      <div className="flex items-start gap-2">
        {isQuestion
          ? <HelpCircle aria-hidden="true" className="h-4 w-4 text-blue-400 mt-0.5 shrink-0" />
          : <AlertTriangle aria-hidden="true" className="h-4 w-4 text-yellow-500 mt-0.5 shrink-0" />
        }
        <div id={messageId} className="flex-1 min-w-0">
          {request.title && (
            <p className="font-semibold text-foreground">{request.title}</p>
          )}
          {request.message && (
            <p className="text-muted-foreground">{request.message}</p>
          )}
          {request.description && (
            <p className="text-muted-foreground text-xs mt-0.5">
              {request.description}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => void answer('decline')}
          disabled={busy}
          className="-m-1 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          title="Dismiss"
          aria-label="Dismiss approval"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {type === 'number' && (
        <div className="flex gap-2">
          <input
            type="number"
            aria-label={request.title || request.message || 'Approval response'}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            disabled={busy}
            {...(min !== undefined ? { min } : {})}
            {...(max !== undefined ? { max } : {})}
            className="flex-1 rounded border border-input bg-background px-2 py-1 text-sm"
          />
          <ActionButton
            onClick={() => {
              const n = Number(inputValue);
              if (isNaN(n)) return;
              if (min !== undefined && n < min) return;
              if (max !== undefined && n > max) return;
              void answer('accept', { value: n });
            }}
            disabled={
              busy ||
              inputValue === '' ||
              isNaN(Number(inputValue)) ||
              (min !== undefined && Number(inputValue) < min) ||
              (max !== undefined && Number(inputValue) > max)
            }
            label="Submit"
            variant="primary"
          />
        </div>
      )}

      {type === 'text' && (
        <div className="flex gap-2">
          <input
            type="text"
            aria-label={request.title || request.message || 'Approval response'}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            disabled={busy}
            className="flex-1 rounded border border-input bg-background px-2 py-1 text-sm"
          />
          <ActionButton
            onClick={() => void answer('accept', { value: inputValue })}
            disabled={busy}
            label="Submit"
            variant="primary"
          />
        </div>
      )}

      {type === 'confirm' && (
        <div className="flex gap-2 justify-end">
          <ActionButton onClick={() => confirm(false)} disabled={busy} label="No" variant="ghost" />
          <ActionButton onClick={() => confirm(true)} disabled={busy} label="Yes" variant="primary" />
        </div>
      )}

      {type === 'choice' && (
        <div className="flex flex-wrap gap-1.5">
          {(request.choices ?? []).map((choice) => (
            <ActionButton
              key={choice}
              onClick={() => void answer('accept', { value: choice })}
              disabled={busy}
              label={choice}
              variant="outline"
            />
          ))}
        </div>
      )}

      {type === 'multi_choice' && (
        <MultiChoiceInput choices={request.choices ?? []} busy={busy} answer={(a, c) => void answer(a, c)} />
      )}

      {(type === 'choice' || type === 'multi_choice') && request.allowCustom && (
        <CustomAnswerInput busy={busy} answer={(a, c) => void answer(a, c)} />
      )}

      {type === 'form' && <FormInput request={request} busy={busy} answer={(a, c) => void answer(a, c)} />}
      {type === 'url' && <UrlInput request={request} busy={busy} answer={(a, c) => void answer(a, c)} />}

      {request.allowSkip && type !== 'form' && type !== 'url' && (
        <div className="flex justify-end">
          <ActionButton onClick={() => void answer('skip')} disabled={busy} label="Skip" variant="ghost" />
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-foreground">{error}</p>
      )}
    </div>
  );
}

/** Stack of pending approval/elicitation cards, sticky above the composer. */
export function ApprovalCards({ approvals, onDismiss }: ApprovalCardsProps) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const visible = approvals.filter((a) => !dismissed.has(a.id));


  const dismiss = (id: string) => {
    setDismissed((prev) => new Set([...prev, id]));
    onDismiss?.();
  };

  const srLabel = visible.length
    ? `${visible.every((a) => {
        const t = a.request.mode === 'form' || a.request.mode === 'url'
          ? a.request.mode
          : (a.request.type ?? 'confirm');
        return t === 'choice' || t === 'multi_choice' || t === 'text' || t === 'number';
      }) ? 'Question' : 'Approval required'}: ${visible.map((a) => a.request.title || a.request.message || 'Please respond').join('; ')}`
    : '';

  return (
    <div className="flex flex-col gap-2">
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">{srLabel}</p>
      {visible.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          onAnswered={() => dismiss(approval.id)}
        />
      ))}
    </div>
  );
}
