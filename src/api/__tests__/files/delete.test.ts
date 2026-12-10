import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { api } from '@api/index'
import { db } from '../../../db'
import { files } from '../../../db/schema'
import { filePath, thumbnailPath } from '@api/files/storage'

// Seam đã duyệt (ticket 08): HTTP seam qua api.handle — FILES_DIR trỏ sang
// temp dir, DB thật + chỉ xoá đúng row mình tạo (DB chia sẻ với agents khác).
let filesDir = ''

beforeAll(async () => {
	filesDir = await mkdtemp(path.join('/tmp', 'hypercut-delete-'))
	process.env.FILES_DIR = filesDir
})

afterAll(async () => {
	delete process.env.FILES_DIR
	await rm(filesDir, { recursive: true, force: true })
})

let createdIds: string[] = []

afterEach(async () => {
	for (const id of createdIds) {
		await db.delete(files).where(eq(files.id, id))
	}
	createdIds = []
})

async function insertFileRow(): Promise<string> {
	const id = randomUUID()
	await db.insert(files).values({
		id,
		originalName: `delete-${id}.mp4`,
		mime: 'video/mp4',
		size: 2048
	})
	createdIds.push(id)
	return id
}

async function exists(p: string): Promise<boolean> {
	try {
		await stat(p)
		return true
	} catch {
		return false
	}
}

async function deleteRequest(id: string): Promise<Response> {
	return api.handle(new Request(`http://localhost/api/files/${id}`, { method: 'DELETE' }))
}

// DELETE file (spec: DELETE /api/files/:id): row là source of truth — xoá row
// TRƯỚC, rồi unlink file + thumbnail best-effort; orphan vẫn 204 để UI không kẹt.
describe('DELETE /api/files/:id', () => {
	test('row + file + thumbnail trên disk → 204 và cả ba biến mất', async () => {
		const id = await insertFileRow()
		await Bun.write(filePath(id), 'file-bytes')
		await Bun.write(thumbnailPath(id), 'thumb-bytes')

		const res = await deleteRequest(id)

		expect(res.status).toBe(204)
		expect(await res.text()).toBe('') // 204 không body
		expect(await exists(filePath(id))).toBe(false)
		expect(await exists(thumbnailPath(id))).toBe(false)
		// Row biến mất — kiểm chứng qua interface: DELETE lần nữa phải 404
		expect((await deleteRequest(id)).status).toBe(404)
	})

	test('orphan — file trên disk đã mất thủ công → vẫn 204 + row biến mất (row là source of truth)', async () => {
		const id = await insertFileRow()
		await Bun.write(filePath(id), 'file-bytes')
		await Bun.write(thumbnailPath(id), 'thumb-bytes')
		// Mô phỏng mất file ngoài ý muốn (crash, xoá tay...) — cả hai file biến mất
		await rm(filePath(id))
		await rm(thumbnailPath(id))

		const res = await deleteRequest(id)

		expect(res.status).toBe(204)
		expect((await deleteRequest(id)).status).toBe(404)
	})

	test('row không tồn tại → 404', async () => {
		const res = await deleteRequest(randomUUID())

		expect(res.status).toBe(404)
	})
})
