import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Seam đã duyệt (ticket 06): HTTP seam — api.handle(new Request(...)),
// FILES_DIR → temp dir, DB dev thật + cleanup row mình tạo (không TRUNCATE —
// DB dev dùng chung với agent khác).
process.env.FILES_DIR = mkdtempSync(join(tmpdir(), 'hypercut-files-list-'))

import { db } from '../../../db'
import { files, folders, type FileRow, type FolderRow, type NewFileRow } from '../../../db/schema'
import { api } from '@api/index'

// Chỉ cleanup row mình tạo — delete by id, files trước (FK) rồi folders
const createdFolderIds: string[] = []
const createdFileIds: string[] = []

afterAll(async () => {
	for (const id of createdFileIds) await db.delete(files).where(eq(files.id, id))
	for (const id of createdFolderIds) await db.delete(folders).where(eq(folders.id, id))
	// Endpoints đọc-only không đụng disk; temp dir để trống thì rác cũng vô hại,
	// nhưng dọn sạch cho gọn.
	rmSync(process.env.FILES_DIR!, { recursive: true, force: true })
})

// Tên unique (uuid) để không đụng data của agent khác trên DB dev dùng chung
async function seedFolder(): Promise<FolderRow> {
	const [folder] = await db
		.insert(folders)
		.values({ name: `zz-files-list-${crypto.randomUUID()}` })
		.returning()
	createdFolderIds.push(folder.id)
	return folder
}

async function seedFile(values: NewFileRow): Promise<FileRow> {
	const [file] = await db.insert(files).values(values).returning()
	createdFileIds.push(file.id)
	return file
}

describe('GET /api/files', () => {
	test('filter folderId không match row nào → 200 với [] (list rỗng)', async () => {
		const res = await api.handle(
			new Request(`http://localhost/api/files?folderId=${crypto.randomUUID()}`)
		)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('order createdAt desc + filter folderId chỉ trả file của folder đó', async () => {
		const folderA = await seedFolder()
		const folderB = await seedFolder()

		// Insert lộn xộn ngày để order phải tự sắp
		const jan = await seedFile({
			originalName: 'a-jan.mp4',
			mime: 'video/mp4',
			size: 1,
			folderId: folderA.id,
			createdAt: new Date('2026-01-01T00:00:00Z')
		})
		const mar = await seedFile({
			originalName: 'c-mar.mp4',
			mime: 'video/mp4',
			size: 3,
			folderId: folderA.id,
			createdAt: new Date('2026-03-01T00:00:00Z')
		})
		const feb = await seedFile({
			originalName: 'b-feb.mp4',
			mime: 'video/mp4',
			size: 2,
			folderId: folderA.id,
			createdAt: new Date('2026-02-01T00:00:00Z')
		})
		// Nhiễu: file ở folder khác + file chưa phân loại — không được lọt vào kết quả
		await seedFile({
			originalName: 'other-folder.mp4',
			mime: 'video/mp4',
			size: 4,
			folderId: folderB.id,
			createdAt: new Date('2026-04-01T00:00:00Z')
		})
		await seedFile({
			originalName: 'unassigned.txt',
			mime: 'text/plain',
			size: 5,
			createdAt: new Date('2026-05-01T00:00:00Z')
		})

		const res = await api.handle(new Request(`http://localhost/api/files?folderId=${folderA.id}`))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<{ id: string }>
		expect(rows.map((r) => r.id)).toEqual([mar.id, feb.id, jan.id])
	})

	test('row response đủ cột theo spec, KHÔNG chứa ownerId', async () => {
		const folder = await seedFolder()
		const size3Gib = 3 * 1024 ** 3 // bigint mode 'number' phải sống sót > int4 max
		const file = await seedFile({
			originalName: 'đủ-cột.mp4',
			mime: 'video/mp4',
			size: size3Gib,
			folderId: folder.id,
			durationSeconds: 187,
			createdAt: new Date('2026-06-01T12:00:00Z')
		})

		const res = await api.handle(new Request(`http://localhost/api/files?folderId=${folder.id}`))

		expect(res.status).toBe(200)
		const rows = (await res.json()) as Array<Record<string, unknown>>
		expect(rows).toHaveLength(1)
		const row = rows[0]
		expect(row.id).toBe(file.id)
		expect(row.originalName).toBe('đủ-cột.mp4')
		expect(row.mime).toBe('video/mp4')
		expect(row.size).toBe(size3Gib)
		expect(row.folderId).toBe(folder.id)
		expect(row.durationSeconds).toBe(187)
		expect(row.createdAt).toBe('2026-06-01T12:00:00.000Z')
		// ownerId là lỗ cắm auth — v1 luôn null, vô nghĩa với client → loại khỏi response
		expect('ownerId' in row).toBe(false)
	})
})

describe('GET /api/files/:id', () => {
	test('id tồn tại → 200 với row đầy đủ trừ ownerId', async () => {
		const folder = await seedFolder()
		const file = await seedFile({
			originalName: 'metadata.mp4',
			mime: 'video/webm',
			size: 123,
			folderId: folder.id,
			durationSeconds: 42,
			createdAt: new Date('2026-07-01T09:30:00Z')
		})

		const res = await api.handle(new Request(`http://localhost/api/files/${file.id}`))

		expect(res.status).toBe(200)
		const row = (await res.json()) as Record<string, unknown>
		expect(row.id).toBe(file.id)
		expect(row.originalName).toBe('metadata.mp4')
		expect(row.mime).toBe('video/webm')
		expect(row.size).toBe(123)
		expect(row.folderId).toBe(folder.id)
		expect(row.durationSeconds).toBe(42)
		expect(row.createdAt).toBe('2026-07-01T09:30:00.000Z')
		expect('ownerId' in row).toBe(false)
	})

	test('id không tồn tại → 404', async () => {
		const res = await api.handle(new Request(`http://localhost/api/files/${crypto.randomUUID()}`))

		expect(res.status).toBe(404)
	})

	test('id sai shape (không phải uuid) → 404, không ném lỗi pg', async () => {
		const res = await api.handle(new Request('http://localhost/api/files/abc'))

		expect(res.status).toBe(404)
	})
})
