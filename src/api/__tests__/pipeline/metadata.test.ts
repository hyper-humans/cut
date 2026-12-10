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
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-metadata-'))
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
		.values({ name: `hypercut-metadata-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	return row.id
}

const getMetadata = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/metadata`))

// GET /api/projects/:id/metadata (ticket pipeline-ui 02 §3) — MetadataFile
// typed cho UI header (duration/resolution); nguồn truth là artifact
// metadata.json do demux ghi — chưa chạy → 404
describe('GET /api/projects/:id/metadata', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getMetadata('11111111-1111-4111-8111-111111111111')).status).toBe(404)
	})

	test('demux chưa chạy (chưa có artifact) → 404', async () => {
		const pid = await createProject()
		expect((await getMetadata(pid)).status).toBe(404)
	})

	test('có metadata.json → 200 MetadataFile nguyên vẹn', async () => {
		const pid = await createProject()
		await mkdir(path.join(tempDir, pid), { recursive: true })
		// Literal known-good theo shape chốt cứng pipeline-step-spec §4.1
		const expected = {
			input: { filename: 'input.mp4', sizeBytes: 1234, container: 'mov,mp4,m4a,3gp,3g2,mj2' },
			duration: 12.5,
			video: { codec: 'h264', width: 1920, height: 1080, fps: 30, pixFmt: 'yuv420p' },
			audio: { codec: 'aac', sampleRate: 48000, channels: 2, streamIndex: 0 }
		}
		await writeFile(path.join(tempDir, pid, 'metadata.json'), JSON.stringify(expected))

		const res = await getMetadata(pid)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual(expected)
	})
})
