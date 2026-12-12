import { describe, expect, test } from 'bun:test'

import { clearProjectBusForTests, publish, subscribe, type BusEvent } from '@api/pipeline/events'

function drain(projectId: string, fromId?: number): { events: BusEvent[]; unsubscribe: () => void } {
	const events: BusEvent[] = []
	const unsubscribe = subscribe(projectId, fromId, (e) => events.push(e))
	return { events, unsubscribe }
}

// Mỗi test dùng project id riêng — bus per-project, không đụng nhau
let seq = 0
const nextProject = () => `bus-test-project-${++seq}`

describe('publish + subscribe', () => {
	test('publish gán id nguyên tăng dần per project + fan-out tới subscriber', () => {
		const pid = nextProject()
		const { events, unsubscribe } = drain(pid)
		publish(pid, 'log', { stageId: 'demux', line: 'line-1' })
		publish(pid, 'log', { stageId: 'demux', line: 'line-2' })
		expect(events).toHaveLength(2)
		expect(events[0].id).toBe(1)
		expect(events[1].id).toBe(2)
		expect(events[0].type).toBe('log')
		expect(events[0].payload).toEqual({ stageId: 'demux', line: 'line-1' })
		unsubscribe()
		publish(pid, 'log', { stageId: 'demux', line: 'line-3' })
		expect(events).toHaveLength(2) // unsubscribed → không nhận nữa
	})

	test('counter per project — project khác không kế thừa id', () => {
		const a = nextProject()
		const b = nextProject()
		publish(a, 'pipeline', { active: true })
		publish(a, 'pipeline', { active: false })
		const e = publish(b, 'gate', { gateId: 'termbase', state: 'awaiting-review' })
		expect(e.id).toBe(1) // project b tự đếm từ 1
	})

	test('subscribe với fromId → replay từ buffer (id > fromId)', () => {
		const pid = nextProject()
		publish(pid, 'pipeline', { active: true })
		publish(pid, 'stage', { stageId: 'demux', status: 'running' })
		publish(pid, 'stage', { stageId: 'demux', status: 'done' })

		const { events, unsubscribe } = drain(pid, 1) // đã thấy id 1 → replay 2, 3
		expect(events.map((e) => e.id)).toEqual([2, 3])
		unsubscribe()
	})

	test('subscribe không fromId → không replay (client đầu tiên nhận snapshot riêng từ SSE)', () => {
		const pid = nextProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'running' })
		const { events, unsubscribe } = drain(pid, undefined)
		expect(events).toEqual([])
		unsubscribe()
	})

	test('ring buffer ~1000: event quá cũ bị evict → replay không đủ (gọi bên nhận tự gửi snapshot)', () => {
		const pid = nextProject()
		for (let i = 0; i < 1200; i++) publish(pid, 'log', { stageId: 'demux', line: `l${i}` })
		// buffer chỉ giữ ~1000 event cuối
		const { events, unsubscribe } = drain(pid, 0)
		expect(events.length).toBe(1000)
		expect(events[0].id).toBe(201) // 1..200 đã evict
		expect(events[999].id).toBe(1200)
		unsubscribe()
	})

	test('Last-Event-ID lớn hơn counter hiện tại (server restart) → không replay gì', () => {
		const pid = nextProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'done' }) // counter = 1
		const { events, unsubscribe } = drain(pid, 99)
		expect(events).toEqual([])
		unsubscribe()
	})

	test('payload event đủ 6 type: snapshot, stage, log, gate, pipeline, reset', () => {
		const pid = nextProject()
		const { events, unsubscribe } = drain(pid)
		publish(pid, 'snapshot', { projectId: pid, active: false, gates: { termbase: null, subs: null }, stages: [] })
		publish(pid, 'stage', { stageId: 'separate', status: 'running', phase: 'load', progress: 10 })
		publish(pid, 'log', { stageId: 'separate', line: 'out' })
		publish(pid, 'gate', { gateId: 'subs', state: 'approved' })
		publish(pid, 'pipeline', { active: true })
		publish(pid, 'reset', { stageIds: ['translate', 'build_subtitles'] })
		expect(events.map((e) => e.type)).toEqual(['snapshot', 'stage', 'log', 'gate', 'pipeline', 'reset'])
		unsubscribe()
	})

	// Re-run v2 (pipeline-run-controls 02): event `reset` phải replay-safe — nằm
	// trong ring buffer như mọi event, client reconnect với Last-Event-ID nhận
	// lại ĐÚNG payload (handler idempotent phía client, phía bus chỉ cần replay
	// nguyên văn).
	test('event reset replay từ buffer (Last-Event-ID) — payload nguyên văn', () => {
		const pid = nextProject()
		publish(pid, 'pipeline', { active: true }) // id 1
		const resetEvent = publish(pid, 'reset', { stageIds: ['demux', 'separate', 'transcribe'] }) // id 2
		expect(resetEvent.type).toBe('reset')
		expect(resetEvent.payload).toEqual({ stageIds: ['demux', 'separate', 'transcribe'] })

		// client đã thấy id 1 trước khi reconnect → replay id 2 nguyên văn
		const { events, unsubscribe } = drain(pid, 1)
		const reset = events.find((e) => e.type === 'reset')
		expect(reset).toBeDefined()
		expect(reset?.payload).toEqual({ stageIds: ['demux', 'separate', 'transcribe'] })
		unsubscribe()
	})

	test('gate event mang state null (reset gate về chưa tới lượt — v2)', () => {
		const pid = nextProject()
		const { events, unsubscribe } = drain(pid)
		publish(pid, 'gate', { gateId: 'termbase', state: null })
		const gate = events.find((e) => e.type === 'gate')
		expect(gate?.payload).toEqual({ gateId: 'termbase', state: null })
		unsubscribe()
	})
})

describe('isolated bus state', () => {
	test('clearProjectBusForTests xoá toàn bộ state (test isolation)', () => {
		const pid = nextProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'done' })
		clearProjectBusForTests()
		const e = publish(pid, 'stage', { stageId: 'demux', status: 'pending' })
		expect(e.id).toBe(1)
	})
})
