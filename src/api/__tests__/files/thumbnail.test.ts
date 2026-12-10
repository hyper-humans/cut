import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { api } from '@api/index'
import { db } from '../../../db'
import { files } from '../../../db/schema'
import { thumbnailPath } from '@api/files/storage'

// Seam đã duyệt (ticket 08): HTTP seam qua api.handle — FILES_DIR trỏ sang
// temp dir, DB thật + chỉ xoá đúng row mình tạo (DB chia sẻ với agents khác).
let filesDir = ''

beforeAll(async () => {
	filesDir = await mkdtemp(path.join('/tmp', 'hypercut-thumb-'))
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

// Row thật trong DB với id có sẵn (uuid unique) — thumbnail đòi row tồn tại
async function insertFileRow(): Promise<string> {
	const id = randomUUID()
	await db.insert(files).values({
		id,
		originalName: `thumb-${id}.mp4`,
		mime: 'video/mp4',
		size: 2048
	})
	createdIds.push(id)
	return id
}

// Bytes jpeg giả lập (magic bytes + filler) — server không validate nội dung,
// chỉ cần bytes đúng như client gửi là đủ cho contract ghi đè disk.
function jpegBytes(seed: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(new ArrayBuffer(64))
	bytes[0] = 0xff
	bytes[1] = 0xd8 // JPEG magic
	for (let i = 2; i < bytes.length; i++) bytes[i] = (seed + i) % 256
	return bytes
}

// POST thumbnail: body là jpeg bytes client sinh lúc upload (spec: POST
// /api/files/:id/thumbnail) — ghi đè FILES_DIR/<id>.jpg, trả 204 không body.
describe('POST /api/files/:id/thumbnail', () => {
	test('row tồn tại → 204 không body + file <id>.jpg trên disk đúng bytes', async () => {
		const id = await insertFileRow()
		const bytes = jpegBytes(1)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${id}/thumbnail`, {
				method: 'POST',
				headers: { 'Content-Type': 'image/jpeg' },
				body: bytes
			})
		)

		expect(res.status).toBe(204)
		expect(await res.text()).toBe('') // 204 không body
		expect(await readFile(thumbnailPath(id))).toEqual(Buffer.from(bytes))
	})

	test('POST lại → ghi đè file cũ bằng bytes mới (thumbnail bất biến theo id nhưng client có thể regenerate)', async () => {
		const id = await insertFileRow()

		await api.handle(
			new Request(`http://localhost/api/files/${id}/thumbnail`, {
				method: 'POST',
				body: jpegBytes(1)
			})
		)
		const res = await api.handle(
			new Request(`http://localhost/api/files/${id}/thumbnail`, {
				method: 'POST',
				body: jpegBytes(2)
			})
		)

		expect(res.status).toBe(204)
		expect(await readFile(thumbnailPath(id))).toEqual(Buffer.from(jpegBytes(2)))
	})

	test('row không tồn tại → 404, không ghi file lạ lên disk', async () => {
		const unknownId = randomUUID()

		const res = await api.handle(
			new Request(`http://localhost/api/files/${unknownId}/thumbnail`, {
				method: 'POST',
				body: jpegBytes(3)
			})
		)

		expect(res.status).toBe(404)
		await expect(readFile(thumbnailPath(unknownId))).rejects.toThrow()
	})
})

// GET thumbnail: bytes bất biến theo id (GLOSSARY: Thumbnail — không thay
// bằng ảnh khác) → cache được dài hạn; chưa có file → 404, UI fallback icon.
describe('GET /api/files/:id/thumbnail', () => {
	test('có file trên disk → 200 + Content-Type image/jpeg + Cache-Control private immutable + bytes khớp', async () => {
		const id = await insertFileRow()
		const bytes = jpegBytes(7)
		await Bun.write(thumbnailPath(id), bytes)

		const res = await api.handle(new Request(`http://localhost/api/files/${id}/thumbnail`))

		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('image/jpeg')
		expect(res.headers.get('Cache-Control')).toBe('private, immutable, max-age=31536000')
		expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(bytes))
	})

	test('chưa có file trên disk → 404 (UI fallback icon generic)', async () => {
		const id = await insertFileRow() // row có thật nhưng chưa POST thumbnail

		const res = await api.handle(new Request(`http://localhost/api/files/${id}/thumbnail`))

		expect(res.status).toBe(404)
	})
})
