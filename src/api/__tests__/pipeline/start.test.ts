import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { resetEngineForTests, waitForIdle } from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { notImplementedExecutor } from '@api/__tests__/pipeline/stages/not-implemented.test-helper'
import { clearProjectBusForTests } from '@api/pipeline/events'

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-plroutes-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-pl-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
	clearProjectBusForTests()
})

async function createProject(status: 'uploading' | 'ready' = 'ready'): Promise<string> {
	const [row] = await db.insert(projects).values({ name: `${runPrefix}${projectRowIds.length}`, status }).returning()
	projectRowIds.push(row.id)
	// project dir + input.mp4 — demux ready cần input trên disk (evaluate đọc env
	// PROJECTS_DIR lúc gọi)
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const start = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline/start`, { method: 'POST' }))
const getPipeline = (pid: string) => api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline`))
const runOne = (pid: string, stageId: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/stages/${stageId}/run`, { method: 'POST' }))

describe('POST /api/projects/:id/pipeline/start', () => {
	test('project không tồn tại → 404', async () => {
		expect((await start('11111111-1111-4111-8111-111111111111')).status).toBe(404)
	})

	test('thành công → 200 snapshot (11 stages, gates, active); stub chạy → demux failed not-implemented', async () => {
		// ticket 02 thay demux executor thật — patch stub vào registry (seam
		// mutable có chủ ý) để giữ contract stub ticket 01
		const demuxOriginal = STAGE_EXECUTORS.demux
		STAGE_EXECUTORS.demux = notImplementedExecutor('demux')
		try {
			const pid = await createProject()
			const res = await start(pid)
			expect(res.status).toBe(200)
			const snap = (await res.json()) as {
				projectId: string
				active: boolean
				gates: { termbase: string | null; subs: string | null }
				stages: Array<{ stageId: string; status: string; phase: string | null; error: boolean }>
			}
			expect(snap.projectId).toBe(pid)
			expect(snap.stages).toHaveLength(11)
			expect(snap.gates).toEqual({ termbase: null, subs: null })

			await waitForIdle(pid)
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			const demux = states.find((s) => s.stageId === 'demux')
			expect(demux?.status).toBe('failed')
			expect(demux?.phase).toBe('not-implemented')
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
	})

	test('đang active → 409; uploading → 409', async () => {
		const pid = await createProject()
		const uploading = await createProject('uploading')

		const demuxOriginal = STAGE_EXECUTORS.demux
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		STAGE_EXECUTORS.demux = {
			run: async () => {
				await gate
			}
		}
		try {
			expect((await start(pid)).status).toBe(200)
			expect((await start(pid)).status).toBe(409)
			expect((await start(uploading)).status).toBe(409)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
		release()
		await waitForIdle(pid)
	})
})

describe('GET /api/projects/:id/pipeline', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getPipeline('22222222-2222-4222-8222-222222222222')).status).toBe(404)
	})

	test('snapshot detail: đủ 11 stage với updatedAt (v2 bỏ cacheKey)', async () => {
		const pid = await createProject()
		const res = await getPipeline(pid)
		expect(res.status).toBe(200)
		const detail = (await res.json()) as {
			projectId: string
			active: boolean
			stages: Array<{ stageId: string; status: string; updatedAt: string | null; cacheKey?: unknown }>
		}
		expect(detail.projectId).toBe(pid)
		expect(detail.active).toBe(false)
		expect(detail.stages).toHaveLength(11)
		for (const stage of detail.stages) {
			expect(stage).toHaveProperty('updatedAt')
			expect('cacheKey' in stage).toBe(false) // cache mechanism removed (02)
		}
	})

	// ticket pipeline-ui 02 §1: startedAt cho UI timer — engine activeRuns giữ
	// sẵn, snapshot REST phải expose; null khi không active (run done không giữ)
	test('startedAt: ISO string khi run active, null khi idle', async () => {
		const pid = await createProject()
		const demuxOriginal = STAGE_EXECUTORS.demux
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		STAGE_EXECUTORS.demux = {
			run: async () => {
				await gate
			}
		}
		try {
			expect((await start(pid)).status).toBe(200)
			const active = (await (await getPipeline(pid)).json()) as { active: boolean; startedAt: string | null }
			expect(active.active).toBe(true)
			expect(typeof active.startedAt).toBe('string')
			expect(Number.isNaN(Date.parse(active.startedAt!))).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			release() // trong finally — assertion fail không bỏ lại run active
		}
		await waitForIdle(pid)
		const idle = (await (await getPipeline(pid)).json()) as { active: boolean; startedAt: string | null }
		expect(idle.active).toBe(false)
		expect(idle.startedAt).toBeNull()
	})
})

describe('POST /api/projects/:id/stages/:stageId/run', () => {
	test('project không tồn tại → 404', async () => {
		expect((await runOne('33333333-3333-4333-8333-333333333333', 'demux')).status).toBe(404)
	})

	test('stageId lạ → 400', async () => {
		const pid = await createProject()
		expect((await runOne(pid, 'not-a-stage')).status).toBe(400)
		expect((await runOne(pid, 'demuxSub')).status).toBe(400)
	})

	test('re-run 1 stage → 200 + stage chạy (stub → failed not-implemented)', async () => {
		const pid = await createProject()
		const res = await runOne(pid, 'demux')
		expect(res.status).toBe(200)
		const snap = (await res.json()) as { stages: Array<{ stageId: string; status: string }> }
		expect(snap.stages).toHaveLength(11)
		await waitForIdle(pid)
		const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		expect(states.find((s) => s.stageId === 'demux')?.status).toBe('failed')
	})

	test('409 khi có stage running — message liệt kê danh sách (thin mapping)', async () => {
		const pid = await createProject()
		const demuxOriginal = STAGE_EXECUTORS.demux
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		STAGE_EXECUTORS.demux = {
			run: async () => {
				await gate
			}
		}
		try {
			expect((await runOne(pid, 'demux')).status).toBe(200)
			// đợi executor thật sự mark running — guard 409 v2 liệt kê theo trạng
			// thái DB/in-flight, không phải theo run
			for (let i = 0; i < 500; i++) {
				const [row] = await db
					.select({ status: stageStates.status })
					.from(stageStates)
					.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'demux')))
				if (row?.status === 'running') break
				await Bun.sleep(2)
			}
			const res = await runOne(pid, 'separate')
			expect(res.status).toBe(409)
			const body = (await res.json()) as { error: string }
			expect(body.error).toContain('demux') // message liệt kê stage đang chạy

			// uploading → 409 (khác message)
			const uploading = await createProject('uploading')
			const upRes = await runOne(uploading, 'demux')
			expect(upRes.status).toBe(409)
			const upBody = (await upRes.json()) as { error: string }
			expect(upBody.error).toContain('uploading')
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
		}
		release()
		await waitForIdle(pid)
	})
})
