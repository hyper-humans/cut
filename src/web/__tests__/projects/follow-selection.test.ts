// Test pure follow decision (pipeline-run-controls 03, spec Q7): follow bật
// khi selected đang running; selected done → CHỈ nhảy sang running bắt đầu
// SAU nó (mốc = thứ tự event start client quan sát được); running cũ ở nhánh
// song song không hút selection; click tay tắt follow (state `following` do
// caller giữ). Nhập qua alias @web — mirror rule tests tree như @api.
import { describe, expect, test } from 'bun:test'

import {
	createStartOrder,
	noteStageStatus,
	nextFollowJump,
	type StartOrder
} from '@web/projects/follow-selection'

// Helper dựng book từ chuỗi status quan sát được (đúng thứ tự event client nhận)
function bookOf(...observations: Array<[string, string]>): StartOrder {
	const state = createStartOrder()
	for (const [stageId, status] of observations) noteStageStatus(state, stageId, status)
	return state
}

const stage = (stageId: string, status: string) => ({ stageId, status })

describe('start-order book — thứ tự event start', () => {
	test('running transitions nhận seq tăng dần theo thứ tự event', () => {
		const state = bookOf(['demux', 'running'], ['separate', 'running'], ['transcribe', 'running'])
		expect(state.order.get('demux')).toBe(1)
		expect(state.order.get('separate')).toBe(2)
		expect(state.order.get('transcribe')).toBe(3)
	})

	test('running lặp lại (snapshot reconcile khi vẫn đang chạy) GIỮ nguyên seq', () => {
		const state = bookOf(['demux', 'running'], ['separate', 'running'], ['demux', 'running'])
		expect(state.order.get('demux')).toBe(1)
		expect(state.order.get('separate')).toBe(2)
	})

	test('stage xong rồi chạy lại (re-run) → seq MỚI (start event mới)', () => {
		const state = createStartOrder()
		noteStageStatus(state, 'demux', 'running') // seq 1
		noteStageStatus(state, 'demux', 'done')
		noteStageStatus(state, 'translate', 'running') // seq 2
		noteStageStatus(state, 'translate', 'done')
		noteStageStatus(state, 'demux', 'running') // re-run demux — start sau translate
		expect(state.order.get('demux')).toBe(3)
	})

	test('event không mang status (progress-only) không đổi book', () => {
		const state = bookOf(['demux', 'running'])
		noteStageStatus(state, 'demux', undefined)
		expect(state.order.get('demux')).toBe(1)
	})
})

describe('nextFollowJump — quyết định nhảy selection (spec Q7)', () => {
	test('selected đang running → chưa nhảy (vẫn bám)', () => {
		const state = bookOf(['demux', 'running'])
		expect(
			nextFollowJump(state, { following: true, selectedStageId: 'demux', stages: [stage('demux', 'running')] })
		).toBeNull()
	})

	test('selected done → nhảy sang running bắt đầu SAU nó (mốc = start order)', () => {
		const state = bookOf(
			['demux', 'running'],
			['demux', 'done'],
			['separate', 'running'], // bắt đầu sau demux
			['transcribe', 'running'],
			['demux', 'done'] // selected vừa xong (done lặp — idempotent)
		)
		expect(
			nextFollowJump(state, {
				following: true,
				selectedStageId: 'demux',
				stages: [stage('demux', 'done'), stage('separate', 'running'), stage('transcribe', 'running')]
			})
		).toBe('separate') // ứng viên bắt đầu sớm nhất trong nhóm "sau demux"
	})

	test('chỉ còn running cũ (bắt đầu TRƯỚC selected) → đứng yên — nhánh song song không hút', () => {
		const state = bookOf(
			['transcribe', 'running'], // old branch — start trước
			['separate', 'running'], // selected — start sau
			['separate', 'done'],
			['transcribe', 'done']
		)
		expect(
			nextFollowJump(state, {
				following: true,
				selectedStageId: 'separate',
				stages: [stage('transcribe', 'running'), stage('separate', 'done')]
			})
		).toBeNull()
	})

	test('chưa thấy running nào lúc selected vừa done → đứng yên (giữ ref chờ event kế)', () => {
		const state = bookOf(['demux', 'running'], ['demux', 'done'])
		expect(
			nextFollowJump(state, { following: true, selectedStageId: 'demux', stages: [stage('demux', 'done')] })
		).toBeNull()
	})

	test('follow tắt (click tay) → không bao giờ nhảy', () => {
		const state = bookOf(['demux', 'running'], ['demux', 'done'], ['separate', 'running'])
		expect(
			nextFollowJump(state, {
				following: false,
				selectedStageId: 'demux',
				stages: [stage('demux', 'done'), stage('separate', 'running')]
			})
		).toBeNull()
	})

	test('selected failed/stopped/pending → giữ selection xem lỗi, không nhảy', () => {
		const state = bookOf(['demux', 'running'], ['demux', 'failed'], ['separate', 'running'])
		for (const status of ['failed', 'stopped', 'pending']) {
			expect(
				nextFollowJump(state, {
					following: true,
					selectedStageId: 'demux',
					stages: [stage('demux', status), stage('separate', 'running')]
				})
			).toBeNull()
		}
	})

	test('selected không có mốc start (chưa quan sát thấy) → đứng yên, không đoán', () => {
		const state = bookOf(['separate', 'running'])
		expect(
			nextFollowJump(state, {
				following: true,
				selectedStageId: 'demux',
				stages: [stage('demux', 'done'), stage('separate', 'running')]
			})
		).toBeNull()
	})
})
