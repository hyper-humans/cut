import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { api } from '@api/index'
import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { projectDirPath, thumbnailPath } from '@api/shared/project-storage'

// Seam đã duyệt (ticket 04): HTTP qua api.handle(new Request(...)) — KHÔNG listen,
// không dev server. PROJECTS_DIR trỏ sang temp dir, DB thật + chỉ xoá đúng row
// mình tạo (DB chia sẻ với agents khác — tuyệt đối không TRUNCATE/DROP).
let projectsDir = ''

beforeAll(async () => {
	projectsDir = await mkdtemp(path.join('/tmp', 'hypercut-proj-thumb-'))
	process.env.PROJECTS_DIR = projectsDir
})

afterAll(async () => {
	delete process.env.PROJECTS_DIR
	await rm(projectsDir, { recursive: true, force: true })
})

let createdIds: string[] = []

afterEach(async () => {
	for (const id of createdIds) {
		await db.delete(projects).where(eq(projects.id, id))
	}
	createdIds = []
})

// Row thật trong DB với id có sẵn (uuid unique) + project dir giả trên disk —
// flow thật có dir từ bước upload (spec: Storage layout), thumbnail ghi đè vào đó
async function insertProjectRow(): Promise<string> {
	const id = randomUUID()
	await db.insert(projects).values({ id, name: `thumb-test-${id}`, status: 'ready' })
	await mkdir(projectDirPath(id), { recursive: true })
	createdIds.push(id)
	return id
}

// Bytes jpeg giả lập (magic bytes + filler) — server không validate chặt mime
// (client luôn encode jpeg theo spec), chỉ cần bytes đến disk nguyên vẹn.
function jpegBytes(seed: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(new ArrayBuffer(64))
	bytes[0] = 0xff
	bytes[1] = 0xd8 // JPEG magic
	for (let i = 2; i < bytes.length; i++) bytes[i] = (seed + i) % 256
	return bytes
}

// POST thumbnail: body là jpeg bytes client sinh lúc tạo (spec: POST
// /api/projects/:id/thumbnail) — ghi đè PROJECTS_DIR/<id>/thumbnail.jpg, 204.
describe('POST /api/projects/:id/thumbnail', () => {
	test('project tồn tại → 204 không body + thumbnail.jpg trên disk đúng bytes', async () => {
		const id = await insertProjectRow()
		const bytes = jpegBytes(1)

		const res = await api.handle(
			new Request(`http://localhost/api/projects/${id}/thumbnail`, {
				method: 'POST',
				headers: { 'Content-Type': 'image/jpeg' },
				body: bytes
			})
		)

		expect(res.status).toBe(204)
		expect(await res.text()).toBe('') // 204 không body
		expect(await readFile(thumbnailPath(id))).toEqual(Buffer.from(bytes))
	})

	test('project không tồn tại → 404, không ghi file lạ lên disk', async () => {
		const unknownId = randomUUID()

		const res = await api.handle(
			new Request(`http://localhost/api/projects/${unknownId}/thumbnail`, {
				method: 'POST',
				headers: { 'Content-Type': 'image/jpeg' },
				body: jpegBytes(3)
			})
		)

		expect(res.status).toBe(404)
		await expect(readFile(thumbnailPath(unknownId))).rejects.toThrow()
	})

	test('POST lại → ghi đè thumbnail.jpg bằng bytes mới (spec: ghi đè)', async () => {
		const id = await insertProjectRow()

		await api.handle(
			new Request(`http://localhost/api/projects/${id}/thumbnail`, {
				method: 'POST',
				body: jpegBytes(1)
			})
		)
		const res = await api.handle(
			new Request(`http://localhost/api/projects/${id}/thumbnail`, {
				method: 'POST',
				body: jpegBytes(2)
			})
		)

		expect(res.status).toBe(204)
		expect(await readFile(thumbnailPath(id))).toEqual(Buffer.from(jpegBytes(2)))
	})
})
