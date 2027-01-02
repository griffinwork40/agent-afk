import type { PendingApproval } from '@/types/api';

export type ApprovalType = 'form' | 'url' | NonNullable<PendingApproval['request']['type']>;

export function approvalType({ request }: PendingApproval): ApprovalType {
  return request.mode === 'form' || request.mode === 'url' ? request.mode : (request.type ?? 'confirm');
}

/** A question asks for content; the rest ask for permission. */
export function isQuestion(approval: PendingApproval): boolean {
  const type = approvalType(approval);
  return type === 'choice' || type === 'multi_choice' || type === 'text' || type === 'number';
}

/** Short spoken form: "Question: Which lane?" */
export function approvalSummary(approval: PendingApproval): string {
  const { title, message } = approval.request;
  return `${isQuestion(approval) ? 'Question' : 'Approval required'}: ${title || message || 'Please respond'}`;
}
