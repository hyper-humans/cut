// HTTP mapping của POST /projects/:id/pipeline/stop-all — THIN tests cho
// reason→status mapping (404/200) theo quyết testing của spec: logic stop-all
// test ở engine seam (engine.test.ts), route chỉ orchestration.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { resetEngineForTests, waitForIdle } from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { clearProjectBusForTests } from '@api/pipeline/events'

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-stopall-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-sa-${crypto.randomUUID().slice(0, 8)}-`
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
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const start = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline/start`, { method: 'POST' }))
const stopAll = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline/stop-all`, { method: 'POST' }))

async function stageStatus(pid: string, stageId: string): Promise<string | null> {
	const [row] = await db
		.select({ status: stageStates.status })
		.from(stageStates)
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, stageId)))
	return row?.status ?? null
}

describe('POST /api/projects/:id/pipeline/stop-all', () => {
	test('project không tồn tại → 404', async () => {
		expect((await stopAll('11111111-1111-4111-8111-111111111111')).status).toBe(404)
	})

	test('không có gì chạy → 200 snapshot (no-op vô hại)', async () => {
		const pid = await createProject()
		const res = await stopAll(pid)
		expect(res.status).toBe(200)
		const snap = (await res.json()) as { active: boolean; stages: unknown[] }
		expect(snap.active).toBe(false)
		expect(snap.stages).toHaveLength(11)
	})

	test('stage đang chạy → 200; executor unwind → stopped, không error file', async () => {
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
			for (let i = 0; i < 500 && (await stageStatus(pid, 'demux')) !== 'running'; i++) await Bun.sleep(2)

			expect((await stopAll(pid)).status).toBe(200)

			release()
			await waitForIdle(pid)
			expect(await stageStatus(pid, 'demux')).toBe('stopped')
			expect(await Bun.file(path.join(tempDir, pid, 'errors', 'demux.json')).exists()).toBe(false)
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			release() // phòng test fail giữa chừng — không treo run của test kế
		}
	})
})
