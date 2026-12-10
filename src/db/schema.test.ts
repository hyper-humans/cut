import { eq } from 'drizzle-orm'
import { afterAll, describe, expect, test } from 'bun:test'

import { db } from './index'
import { files, folders, projects, type FileRow, type FolderRow, type Project } from './schema'

// Seam đã duyệt (ticket 04): verify schema qua 1 query thật vào DB dev.
// DB dev dùng chung với agent khác — CHỈ cleanup row mình tạo (delete by id),
// tuyệt đối không TRUNCATE/DROP.
describe('schema: folders + files (migration 0001)', () => {
	// Giữ id các row đã insert để cleanup by id kể cả khi assert fail giữa chừng
	const createdFolderIds: string[] = []
	const createdFileIds: string[] = []

	afterAll(async () => {
		// files trước (FK), folders sau — xoá đúng row mình tạo
		for (const id of createdFileIds) await db.delete(files).where(eq(files.id, id))
		for (const id of createdFolderIds) await db.delete(folders).where(eq(folders.id, id))
	})

	test('insert + select round-trip đủ cột theo spec (size bigint mode number, folderId FK, timestamps)', async () => {
		const folderName = `zz-schema-test-${crypto.randomUUID()}`
		const [folder] = await db
			.insert(folders)
			.values({ name: folderName })
			.returning()
		createdFolderIds.push(folder.id)

		const sizeOverInt4 = 3 * 1024 ** 3 // 3 GiB > int4 max ≈ 2.147GB → phải sống sót qua bigint
		const [file] = await db
			.insert(files)
			.values({
				originalName: 'Clip Giáng sinh.mp4',
				mime: 'video/mp4',
				size: sizeOverInt4,
				folderId: folder.id,
				durationSeconds: 187
			})
			.returning()
		createdFileIds.push(file.id)

		const [row]: FileRow[] = await db.select().from(files).where(eq(files.id, file.id))
		expect(row.originalName).toBe('Clip Giáng sinh.mp4')
		expect(row.mime).toBe('video/mp4')
		expect(row.size).toBe(sizeOverInt4) // bigint mode 'number' → về JS number
		expect(row.folderId).toBe(folder.id)
		expect(row.durationSeconds).toBe(187)
		expect(row.ownerId).toBeNull() // lỗ cắm auth — chưa FK
		expect(row.createdAt).toBeInstanceOf(Date)

		const [folderRow]: FolderRow[] = await db.select().from(folders).where(eq(folders.id, folder.id))
		expect(folderRow.name).toBe(folderName)
		expect(folderRow.createdAt).toBeInstanceOf(Date)
	})

	test('nullable đúng chỗ: file không folder, không duration', async () => {
		const [file] = await db
			.insert(files)
			.values({ originalName: 'notes.txt', mime: 'text/plain', size: 42 })
			.returning()
		createdFileIds.push(file.id)

		const [row]: FileRow[] = await db.select().from(files).where(eq(files.id, file.id))
		expect(row.folderId).toBeNull() // null = "chưa phân loại"
		expect(row.durationSeconds).toBeNull() // fail client-side extract → null
	})

	test('FK onDelete set null: xoá folder → file.folderId thành null (không xoá file)', async () => {
		const folderName = `zz-schema-test-${crypto.randomUUID()}`
		const [folder] = await db.insert(folders).values({ name: folderName }).returning()
		createdFolderIds.push(folder.id)

		const [file] = await db
			.insert(files)
			.values({ originalName: 'a.mp4', mime: 'video/mp4', size: 1, folderId: folder.id })
			.returning()
		createdFileIds.push(file.id)

		await db.delete(folders).where(eq(folders.id, folder.id))

		const [row]: FileRow[] = await db.select().from(files).where(eq(files.id, file.id))
		expect(row.folderId).toBeNull()
	})
})

// Migration 0002 (spec: Schema): projects thêm `status` (text notNull default
// 'ready' — default chỉ để backfill rows demo cũ, không rơi vào sweep) và
// `ownerId` (uuid nullable, lỗ cắm auth — CHƯA FK, precedent files.ownerId).
describe('schema: projects (migration 0002 — status + ownerId)', () => {
	// Chỉ cleanup row mình tạo (delete by id) — DB dev dùng chung, không TRUNCATE/DROP
	const createdProjectIds: string[] = []

	afterAll(async () => {
		for (const id of createdProjectIds) await db.delete(projects).where(eq(projects.id, id))
	})

	test('row mới không truyền status/ownerId → status nhận default ready, ownerId null', async () => {
		const [project] = await db
			.insert(projects)
			.values({ name: `zz-schema-test-${crypto.randomUUID()}` })
			.returning()
		createdProjectIds.push(project.id)

		const [row]: Project[] = await db.select().from(projects).where(eq(projects.id, project.id))
		expect(row.status).toBe('ready')
		expect(row.ownerId).toBeNull()
		expect(row.createdAt).toBeInstanceOf(Date)
	})

	test('round-trip status uploading + ownerId (union uploading | ready qua $type)', async () => {
		const ownerId = crypto.randomUUID()
		const [project] = await db
			.insert(projects)
			.values({ name: `zz-schema-test-${crypto.randomUUID()}`, status: 'uploading', ownerId })
			.returning()
		createdProjectIds.push(project.id)

		const [row]: Project[] = await db.select().from(projects).where(eq(projects.id, project.id))
		expect(row.status).toBe('uploading')
		expect(row.ownerId).toBe(ownerId)
	})
})
