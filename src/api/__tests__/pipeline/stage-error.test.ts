import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { api } from '@api/index'

let tempDir: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-stageerr-'))
	process.env.PROJECTS_DIR = tempDir
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function createProject(): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `hypercut-stageerr-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	return row.id
}

const getError = (pid: string, stageId: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/stages/${stageId}/error`))

// GET /api/projects/:id/stages/:stageId/error (ticket pipeline-ui 02 §2) —
// Error log read-only cho UI detail node; nguồn truth là file
// errors/<stageId>.json trên disk (engine ghi, route chỉ đọc)
describe('GET /api/projects/:id/stages/:stageId/error', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getError('11111111-1111-4111-8111-111111111111', 'demux')).status).toBe(404)
	})

	test('stageId lạ → 400', async () => {
		const pid = await createProject()
		expect((await getError(pid, 'not-a-stage')).status).toBe(400)
	})

	test('stage chưa fail → 200 { stageError: null }', async () => {
		const pid = await createProject()
		const res = await getError(pid, 'demux')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ stageError: null })
	})

	test('có errors/<stageId>.json → 200 { stageError } nguyên vẹn', async () => {
		const pid = await createProject()
		await mkdir(path.join(tempDir, pid, 'errors'), { recursive: true })
		// Literal known-good — không ghi qua writeStageError (nguồn truth độc lập)
		const expected = {
			stage: 'demux',
			phase: 'execute',
			message: 'ffmpeg thoát mã 1',
			detail: { stderrTail: ['Invalid data found when processing input'] },
			failedAt: '2026-12-12T00:00:00.000Z'
		}
		await writeFile(path.join(tempDir, pid, 'errors', 'demux.json'), JSON.stringify(expected))

		const res = await getError(pid, 'demux')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ stageError: expected })
	})
})
