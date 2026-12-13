import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects, stageStates } from '../../../db/schema'
import { resetEngineForTests, startPipeline, waitForIdle } from '@api/pipeline/engine'
import { summarizePipelines } from '@api/pipeline/summary'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'

let tempDir: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-summary-'))
	process.env.PROJECTS_DIR = tempDir
	resetEngineForTests()
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
})

async function createProject(): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `hypercut-summary-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	// input.mp4 trên disk — điều kiện demux ready khi evaluate (đọc env lúc gọi)
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

// Counts từ stage_states + active đã cover HTTP-level ở list.test.ts — ở đây
// chỉ phần không with-HTTP được rẻ: active:true (cần run engine thật) + ids rỗng
describe('summarizePipelines', () => {
	test('run active → active: true; hết run → false (nguồn activeRuns)', async () => {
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
			expect((await startPipeline(pid)).ok).toBe(true)
			const summaries = await summarizePipelines([pid])
			expect(summaries.get(pid)).toMatchObject({ active: true })
		} finally {
			STAGE_EXECUTORS.demux = demuxOriginal
			release() // trong finally — assertion fail không bỏ lại run active
		}
		await waitForIdle(pid)
		const after = await summarizePipelines([pid])
		expect(after.get(pid)).toMatchObject({ active: false })
	})

	test('ids rỗng → map rỗng (không query)', async () => {
		expect((await summarizePipelines([])).size).toBe(0)
	})

	// v2 (pipeline-run-controls 02): stopped đếm RIÊNG khỏi failed (chết chủ ý,
	// không error file) — web tự suy badge "Tạm dừng"; stagesDone vẫn đếm done +
	// skipped. awaitingGate đếm gate 'awaiting-review' trên projects → "Chờ duyệt".
	test('counts: failed / stopped riêng / done + skipped / total / awaitingGate', async () => {
		const pid = await createProject()
		await db.insert(stageStates).values([
			{ projectId: pid, stageId: 'demux', status: 'done' },
			{ projectId: pid, stageId: 'separate', status: 'skipped' },
			{ projectId: pid, stageId: 'transcribe', status: 'failed' },
			{ projectId: pid, stageId: 'extract_terms', status: 'stopped' },
			{ projectId: pid, stageId: 'translate', status: 'stopped' },
			{ projectId: pid, stageId: 'build_subtitles', status: 'pending' }
		])
		await db.update(projects).set({ termbaseGate: 'awaiting-review' }).where(eq(projects.id, pid))
		const summary = (await summarizePipelines([pid])).get(pid)
		expect(summary).toEqual({
			active: false,
			failed: 1,
			stopped: 2,
			awaitingGate: 1,
			stagesDone: 2,
			stagesTotal: 11
		})
		await db.update(projects).set({ subsGate: 'awaiting-review' }).where(eq(projects.id, pid))
		expect((await summarizePipelines([pid])).get(pid)!.awaitingGate).toBe(2)
		await db.update(projects).set({ termbaseGate: 'approved', subsGate: null }).where(eq(projects.id, pid))
		expect((await summarizePipelines([pid])).get(pid)!.awaitingGate).toBe(0)
	})
})
