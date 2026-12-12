// UX subs gate, tách pure để test trực tiếp (pipeline-run-controls 08 —
// ticket 03 phát hiện gate-detail-card import approveSubs nhưng không có nút).
// Footer subs gate: awaiting-review → nút Duyệt (đối xứng nút termbase); đã
// approved (server qua SSE, hoặc local sau khi POST ok mà event chưa kịp) →
// hint, chặn duyệt lần nữa (409); chưa tới lượt → hint.

// Gate state phía UI — canonical home của web (module pure, không kéo react):
// use-pipeline-events + gate-detail-card import từ đây, không định nghĩa lại.
export type GateStateView = 'awaiting-review' | 'approved' | null

export type SubsGateAction = { kind: 'approve'; label: string } | null

export function subsGateAction(gateState: GateStateView, localApproved: boolean, busy: boolean): SubsGateAction {
	if (gateState === 'approved' || localApproved) return null
	if (gateState !== 'awaiting-review') return null
	return { kind: 'approve', label: busy ? 'Đang duyệt…' : 'Duyệt — chạy tiếp' }
}

// Feedback sau khi duyệt — copy đối xứng với termbase approve trong card.
export function subsApproveNotice(result: 'ok' | 'conflict' | 'error'): string {
	if (result === 'ok') return 'Đã duyệt phụ đề — engine dispatch cascade chạy tiếp.'
	if (result === 'conflict') return 'Gate chưa tới lượt hoặc đã approved — không duyệt lại được (409).'
	return 'Approve thất bại — thử lại sau.'
}
