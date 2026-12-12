import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { api } from '@api/index'
import { clearProjectBusForTests, currentCounter, publish } from '@api/pipeline/events'
import { resetEngineForTests } from '@api/pipeline/engine'

let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	runPrefix = `hypercut-sse-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	resetEngineForTests()
	clearProjectBusForTests()
})

async function createProject(): Promise<string> {
	const [row] = await db.insert(projects).values({ name: `${runPrefix}p` }).returning()
	projectRowIds.push(row.id)
	return row.id
}

function connect(pid: string, lastEventId?: string, signal?: AbortSignal): Promise<Response> {
	const headers: Record<string, string> = {}
	if (lastEventId !== undefined) headers['last-event-id'] = lastEventId
	return api.handle(new Request(`http://localhost/api/projects/${pid}/events`, { headers, signal }))
}

// ── Đọc SSE frames từ stream (timeout để test không treo) ───────────────────

interface Frame {
	id: number
	event: string
	data: unknown
}

function parseFrames(buffer: string): { frames: Frame[]; rest: string } {
	const frames: Frame[] = []
	const parts = buffer.split('\n\n')
	const rest = parts.pop() ?? ''
	for (const part of parts) {
		const lines = part.split('\n')
		const idLine = lines.find((l) => l.startsWith('id: '))
		const eventLine = lines.find((l) => l.startsWith('event: '))
		const dataLine = lines.find((l) => l.startsWith('data: '))
		if (!eventLine || !dataLine) continue
		frames.push({
			id: idLine ? Number(idLine.slice(4)) : -1,
			event: eventLine.slice(7),
			data: JSON.parse(dataLine.slice(6))
		})
	}
	return { frames, rest }
}

interface SseReader {
	next(count: number, timeoutMs?: number): Promise<Frame[]>
	rawChunk(): Promise<string> // 1 chunk thô — assert format dòng
	readUntilDone(timeoutMs?: number): Promise<{ value: unknown; done: boolean } | 'timeout'>
	cancel(): Promise<void>
}

function sseReader(res: Response): SseReader {
	const reader = res.body!.getReader()
	const decoder = new TextDecoder()
	let buffer = ''
	const drain = async (count: number, timeoutMs = 3000): Promise<Frame[]> => {
		const frames: Frame[] = []
		const deadline = Date.now() + timeoutMs
		while (frames.length < count && Date.now() < deadline) {
			const parsed = parseFrames(buffer)
			frames.push(...parsed.frames)
			buffer = parsed.rest
			if (frames.length >= count) break
			const { value, done } = await Promise.race([
				reader.read(),
				Bun.sleep(timeoutMs).then(() => ({ value: undefined, done: true }))
			])
			if (done) break
			buffer += decoder.decode(value, { stream: true })
		}
		return frames
	}
	return {
		next: drain,
		rawChunk: async () => {
			const { value } = await Promise.race([
				reader.read(),
				Bun.sleep(3000).then(() => ({ value: undefined }))
			])
			return value === undefined ? '' : decoder.decode(value)
		},
		readUntilDone: async (timeoutMs = 2000) => {
			const result = await Promise.race([
				reader.read(),
				Bun.sleep(timeoutMs).then(() => 'timeout' as const)
			])
			if (result === 'timeout') return 'timeout' as const
			return { value: result.value as unknown, done: result.done }
		},
		cancel: async () => {
			await reader.cancel().catch(() => {})
		}
	}
}

describe('GET /api/projects/:id/events', () => {
	test('project không tồn tại → 404 trước khi mở stream', async () => {
		const res = await connect('44444444-4444-4444-8444-444444444444')
		expect(res.status).toBe(404)
	})

	test('headers SSE đúng', async () => {
		const pid = await createProject()
		const res = await connect(pid)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toContain('text/event-stream')
		expect(res.headers.get('cache-control')).toBe('no-cache')
		await sseReader(res).cancel()
	})

	test('connect đầu tiên → event snapshot đầu tiên đúng shape', async () => {
		const pid = await createProject()
		const res = await connect(pid)
		const reader = sseReader(res)
		const [frame] = await reader.next(1)
		expect(frame.event).toBe('snapshot')
		const snap = frame.data as { projectId: string; active: boolean; gates: unknown; stages: unknown[] }
		expect(snap.projectId).toBe(pid)
		expect(snap.active).toBe(false)
		expect(snap.stages).toHaveLength(11)
		await reader.cancel()
	})

	test('format dòng id:/event:/data: chuẩn SSE', async () => {
		const pid = await createProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'pending' })
		const res = await connect(pid)
		const reader = sseReader(res)
		const text = await reader.rawChunk()
		const lines = text.split('\n')
		expect(lines[0]).toMatch(/^id: \d+$/)
		expect(lines[1]).toBe('event: snapshot')
		expect(lines[2]).toMatch(/^data: \{.*\}$/)
		expect(lines[3]).toBe('') // blank line kết thúc event
		await reader.cancel()
	})

	test('Last-Event-ID → replay từ buffer (id > lastEventId) + nhận live tiếp theo', async () => {
		const pid = await createProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'pending' }) // id 1
		publish(pid, 'log', { stageId: 'demux', line: 'line-1' }) // id 2
		publish(pid, 'gate', { gateId: 'termbase', state: 'awaiting-review' }) // id 3

		const res = await connect(pid, '1') // đã thấy 1 → replay 2, 3
		const reader = sseReader(res)
		const replayed = await reader.next(2)
		expect(replayed.map((f) => f.id)).toEqual([2, 3])
		expect(replayed[0].event).toBe('log')
		expect(replayed[1].event).toBe('gate')

		// live: publish sau khi connect → client nhận event mới
		publish(pid, 'pipeline', { active: false }) // id 4
		const live = await reader.next(1)
		expect(live[0].id).toBe(4)
		expect(live[0].event).toBe('pipeline')
		await reader.cancel()
	})

	test('Last-Event-ID lớn hơn counter (server restart) → snapshot mới thay vì replay', async () => {
		const pid = await createProject()
		publish(pid, 'stage', { stageId: 'demux', status: 'pending' }) // counter = 1
		expect(currentCounter(pid)).toBe(1)
		const res = await connect(pid, '999')
		const reader = sseReader(res)
		const [frame] = await reader.next(1)
		expect(frame.event).toBe('snapshot')
		await reader.cancel()
	})

	test('Last-Event-ID quá cũ (buffer evict) → CHỈ snapshot, không replay phần buffer còn lại sau snapshot', async () => {
		const pid = await createProject()
		for (let i = 0; i < 1200; i++) publish(pid, 'log', { stageId: 'demux', line: `l${i}` }) // 1..200 evict
		expect(currentCounter(pid)).toBe(1200)

		const res = await connect(pid, '1') // không replay được từ 1 (gap) → snapshot
		const reader = sseReader(res)
		const [frame] = await reader.next(1)
		expect(frame.event).toBe('snapshot')
		expect(frame.id).toBe(1200) // snapshot đại diện trạng thái tới counter hiện tại

		// Event cũ hơn snapshot (còn trong buffer, id 201..1200) KHÔNG được chen
		// sau snapshot — frame kế tiếp phải là event live mới
		publish(pid, 'pipeline', { active: false }) // id 1201
		const live = await reader.next(1)
		expect(live).toHaveLength(1)
		expect(live[0].id).toBe(1201)
		expect(live[0].event).toBe('pipeline')
		await reader.cancel()
	})

	test('abort signal → stream đóng sạch (reader nhận done)', async () => {
		const pid = await createProject()
		const controller = new AbortController()
		const res = await connect(pid, undefined, controller.signal)
		const reader = sseReader(res)
		await reader.next(1) // snapshot tới
		controller.abort()
		const result = await reader.readUntilDone()
		expect(result).toEqual({ value: undefined, done: true })
	})

	test('heartbeat comment ": ping" — hằng 15s theo spec (không chờ thật trong test)', async () => {
		const source = await Bun.file(new URL('../../projects/events.ts', import.meta.url).pathname).text()
		expect(source).toContain('HEARTBEAT_MS = 15_000')
		expect(source).toContain("': ping")
	})
})
