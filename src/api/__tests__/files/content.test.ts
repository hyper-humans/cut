import { eq, inArray } from 'drizzle-orm'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { files, type FileRow } from '../../../db/schema'
import { api } from '@api/index'
import { filePath, getFilesDir } from '@api/files/storage'

// Seam đã duyệt (ticket 07): HTTP qua api.handle(new Request(...)) — KHÔNG listen,
// không dev server. Seed file thật trên disk (temp FILES_DIR) + row trong DB dev
// (dùng chung — chỉ cleanup row mình tạo, delete by id).
describe('GET /api/files/:id/content', () => {
	let filesDir: string
	const createdFileIds: string[] = []

	beforeAll(async () => {
		filesDir = await mkdtemp(path.join('/tmp', 'hypercut-content-'))
		process.env.FILES_DIR = filesDir
	})

	afterAll(async () => {
		delete process.env.FILES_DIR
		await rm(filesDir, { recursive: true, force: true })
		// DB dev dùng chung — xoá đúng row mình tạo (tệ nhất vẫn xoá khi assert fail)
		if (createdFileIds.length > 0) {
			await db.delete(files).where(inArray(files.id, createdFileIds))
		}
	})

	// Seed 1 file thật: bytes trên disk + row trong DB. mime đặc trưng
	// ('video/x-hypercut-test') để khẳng định Content-Type lấy từ row, không sniff.
	async function seedFile(bytes: Buffer): Promise<FileRow> {
		const [row] = await db
			.insert(files)
			.values({
				originalName: `zz-content-test-${crypto.randomUUID()}`,
				mime: 'video/x-hypercut-test',
				size: bytes.length
			})
			.returning()
		createdFileIds.push(row.id)
		await writeFile(filePath(row.id), bytes)
		return row
	}

	// Nội dung mẫu: pattern xác định theo index byte (byte i = i % 256) —
	// nguồn truth độc lập để assert nội dung trả về đúng ĐOÁN byte.
	function patternBytes(size: number): Buffer {
		const buf = Buffer.alloc(size)
		for (let i = 0; i < size; i++) buf[i] = i % 256
		return buf
	}

	test('404 id lạ (uuid không có row) — body rỗng, không phải JSON lỗi của Elysia', async () => {
		const res = await api.handle(
			new Request(`http://localhost/api/files/${crypto.randomUUID()}/content`)
		)
		expect(res.status).toBe(404)
		expect(await res.text()).toBe('')
	})

	test('404 id không đúng shape uuid (không đụng query pg)', async () => {
		const res = await api.handle(
			new Request('http://localhost/api/files/not-a-uuid/content')
		)
		expect(res.status).toBe(404)
	})

	test('không có Range → 200 full: Content-Length đúng size, Accept-Ranges: bytes, mime từ row, body đủ bytes', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`)
		)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-length')).toBe('300')
		expect(res.headers.get('accept-ranges')).toBe('bytes')
		expect(res.headers.get('content-type')).toBe('video/x-hypercut-test')

		const body = Buffer.from(await res.arrayBuffer())
		expect(body.length).toBe(300)
		expect(body.equals(bytes)).toBe(true)
	})

	test('bytes=0-99 → 206: Content-Range + Content-Length 100 + body đúng 100 byte đầu (assert nội dung byte)', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=0-99' }
			})
		)
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 0-99/300')
		expect(res.headers.get('content-length')).toBe('100')
		expect(res.headers.get('accept-ranges')).toBe('bytes')
		expect(res.headers.get('content-type')).toBe('video/x-hypercut-test')

		const body = Buffer.from(await res.arrayBuffer())
		expect(body.equals(bytes.subarray(0, 100))).toBe(true)
	})

	test('bytes=100- → 206 đúng đoạn từ 100 tới cuối file', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=100-' }
			})
		)
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 100-299/300')
		expect(res.headers.get('content-length')).toBe('200')

		const body = Buffer.from(await res.arrayBuffer())
		expect(body.equals(bytes.subarray(100))).toBe(true)
	})

	test('bytes=-50 → 206 đúng 50 byte cuối (suffix form)', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=-50' }
			})
		)
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 250-299/300')
		expect(res.headers.get('content-length')).toBe('50')

		const body = Buffer.from(await res.arrayBuffer())
		expect(body.equals(bytes.subarray(250))).toBe(true)
	})

	test('end vượt size được clamp: bytes=250-999 → 206 bytes 250-299/300', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=250-999' }
			})
		)
		expect(res.status).toBe(206)
		expect(res.headers.get('content-range')).toBe('bytes 250-299/300')
		const body = Buffer.from(await res.arrayBuffer())
		expect(body.equals(bytes.subarray(250))).toBe(true)
	})

	test('unsatiable (bytes=300-, size 300) → 416 + Content-Range: bytes */300', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=300-' }
			})
		)
		expect(res.status).toBe(416)
		expect(res.headers.get('content-range')).toBe('bytes */300')
	})

	test('Range cú pháp lỗi → bỏ header, 200 full', async () => {
		const bytes = patternBytes(300)
		const row = await seedFile(bytes)

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`, {
				headers: { Range: 'bytes=abc' }
			})
		)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-length')).toBe('300')
		expect(res.headers.get('content-range')).toBeNull()

		const body = Buffer.from(await res.arrayBuffer())
		expect(body.equals(bytes)).toBe(true)
	})

	test('orphan: row còn nhưng file trên disk mất → 404', async () => {
		const [row] = await db
			.insert(files)
			.values({
				originalName: `zz-content-test-${crypto.randomUUID()}`,
				mime: 'video/x-hypercut-test',
				size: 100
			})
			.returning()
		createdFileIds.push(row.id)
		// cố ý KHÔNG ghi file xuống disk — dùng mkdtemp khác để chắc chắn file không tồn tại
		await rm(filePath(row.id), { force: true })

		const res = await api.handle(
			new Request(`http://localhost/api/files/${row.id}/content`)
		)
		expect(res.status).toBe(404)
	})
})
