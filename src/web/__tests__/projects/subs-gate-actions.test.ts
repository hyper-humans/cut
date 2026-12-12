// Test pure quyết định UX của subs gate (pipeline-run-controls 08): footer
// gate card — awaiting → nút Duyệt (gọi approveSubs); đã approved (server qua
// SSE hoặc local sau khi POST ok) → hint, chặn double-approve 409; chưa tới
// lượt → hint. Feedback sau approve map theo result — đối xứng termbase.
// Nhập qua alias @web — mirror rule tests tree như @api.
import { describe, expect, test } from 'bun:test'

import { subsApproveNotice, subsGateAction } from '@web/projects/subs-gate-actions'

describe('subsGateAction — nút Duyệt vs hint ở footer subs gate', () => {
	test('awaiting-review → hiện nút Duyệt', () => {
		const action = subsGateAction('awaiting-review', false, false)
		expect(action).toEqual({ kind: 'approve', label: 'Duyệt — chạy tiếp' })
	})

	test('đang gọi API (busy) → label Đang duyệt… (caller vẫn render nút, disable theo busy)', () => {
		const action = subsGateAction('awaiting-review', false, true)
		expect(action).toEqual({ kind: 'approve', label: 'Đang duyệt…' })
	})

	test('gate approved theo server (SSE) → không nút (hint)', () => {
		expect(subsGateAction('approved', false, false)).toBeNull()
	})

	test('localApproved + gateState còn awaiting (SSE chưa kịp) → không nút — chặn duyệt lần nữa 409', () => {
		expect(subsGateAction('awaiting-review', true, false)).toBeNull()
	})

	test('gate null (chưa tới lượt build_subtitles) → không nút (hint)', () => {
		expect(subsGateAction(null, false, false)).toBeNull()
	})
})

describe('subsApproveNotice — feedback sau khi duyệt (đối xứng termbase)', () => {
	test('ok → pipeline cascade chạy tiếp', () => {
		expect(subsApproveNotice('ok')).toMatch(/chạy tiếp/)
	})

	test('conflict 409 → gate chưa tới lượt hoặc đã approved', () => {
		expect(subsApproveNotice('conflict')).toContain('409')
	})

	test('error → mời thử lại', () => {
		expect(subsApproveNotice('error')).toMatch(/thử lại/i)
	})
})
