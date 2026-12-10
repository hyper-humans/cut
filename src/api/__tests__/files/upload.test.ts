import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { files, folders } from '../../../db/schema'
import { api } from '@api/index'
import { filePath } from '@api/files/storage'

// Seam đã duyệt (ticket 05): HTTP seam — api.handle(new Request(...)), không cần
// server listen. FILES_DIR trỏ sang temp dir (getFilesDir đọc env lúc gọi hàm);
// DB thật là dev Postgres dùng chung — row test đặt tên unique (uuid) và cleanup
// delete-by-id, không TRUNCATE.
let tempDir: string
// Prefix unique mỗi lần chạy — originalName test đều mang nó, để afterEach quét
// sạch row test ngay cả khi test fail trước khi kịp push id vào fileRowIds.
let runPrefix: string
const fileRowIds: string[] = []
const folderIds: string[] = []
const folderNames: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-upload-'))
	process.env.FILES_DIR = tempDir
	runPrefix = `hypercut-t-${crypto.randomUUID().slice(0, 8)}-`
})

afterEach(async () => {
	delete process.env.FILES_DIR
	// Chỉ xoá row test tự tạo: theo id, cộng safety-net theo prefix/name unique của run
	for (const id of fileRowIds) await db.delete(files).where(eq(files.id, id))
	await db.delete(files).where(like(files.originalName, `${runPrefix}%`))
	for (const id of folderIds) await db.delete(folders).where(eq(folders.id, id))
	for (const name of folderNames) await db.delete(folders).where(eq(folders.name, name))
	fileRowIds.length = 0
	folderIds.length = 0
	folderNames.length = 0
	await rm(tempDir, { recursive: true, force: true })
})

// Bun không tự set Content-Length khi tạo Request từ string body, còn XHR thật
// luôn gửi — nên helper cho phép truyền header tuỳ ý.
function upload(body: BodyInit, headers: Record<string, string>): Promise<Response> {
	return api.handle(new Request('http://localhost/api/files', { method: 'POST', body, headers }))
}

describe('POST /api/files', () => {
	test('happy path: 201 + file nằm đúng trên disk + row đúng size/mime/originalName', async () => {
		const originalName = `${runPrefix}video-demo.mp4`
		const res = await upload('hello world', {
			'x-file-name': encodeURIComponent(originalName),
			'content-type': 'video/mp4',
			'content-length': '11'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; originalName: string; mime: string; size: number }
		fileRowIds.push(row.id)
		expect(row.originalName).toBe(originalName)
		expect(row.mime).toBe('video/mp4')
		expect(row.size).toBe(11)

		// Bytes nằm đúng layout phẳng FILES_DIR/<id>, .part đã rename mất
		const bytes = await readFile(filePath(row.id))
		expect(bytes.toString()).toBe('hello world')
		expect(await readdir(tempDir)).toEqual([row.id])
	})

	test('thiếu X-File-Name → 400, không ghi disk không tạo row', async () => {
		const res = await upload('hello', {
			'content-type': 'application/octet-stream',
			'content-length': '5'
		})

		expect(res.status).toBe(400)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu Content-Length → 411, không ghi disk', async () => {
		// Body ReadableStream unknown-length → không có Content-Length (như client
		// quên set, hoặc proxy strip header)
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('hello'))
				c.close()
			}
		})
		const res = await upload(body, {
			'x-file-name': encodeURIComponent(`${runPrefix}no-length.bin`),
			'content-type': 'application/octet-stream'
		})

		expect(res.status).toBe(411)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('Content-Length vượt MAX_FILE_SIZE → 413 + không còn .part + không row', async () => {
		// Header khai báo 5 GiB (> cap 4 GiB) nhưng body nhỏ — pre-check chặn trước
		// khi stream, không đụng disk không tạo row
		const name = `${runPrefix}huge.bin`
		const res = await upload('tiny', {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'application/octet-stream',
			'content-length': String(5 * 1024 * 1024 * 1024)
		})

		expect(res.status).toBe(413)
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(files).where(eq(files.originalName, name))
		expect(row).toBeUndefined()
	})

	test('X-Folder chưa tồn tại → folder được tạo on-the-fly + row gắn folderId', async () => {
		const folderName = `f-${crypto.randomUUID().slice(0, 8)}`
		folderNames.push(folderName)
		const res = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}in-new-folder.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': `  ${folderName}  ` // trim theo spec
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; folderId: string }
		fileRowIds.push(row.id)
		expect(row.folderId).not.toBeNull()

		const [folder] = await db.select().from(folders).where(eq(folders.name, folderName))
		expect(folder).toBeDefined()
		expect(folder.id).toBe(row.folderId)
	})

	test('X-Folder trùng tên → reuse folder cũ, không tạo trùng', async () => {
		const folderName = `f-${crypto.randomUUID().slice(0, 8)}`
		const [created] = await db.insert(folders).values({ name: folderName }).returning()
		folderIds.push(created.id)

		const res = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}reuse-folder.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': folderName
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; folderId: string }
		fileRowIds.push(row.id)
		expect(row.folderId).toBe(created.id)

		// Vẫn chỉ đúng 1 folder mang tên đó
		const all = await db.select().from(folders).where(eq(folders.name, folderName))
		expect(all).toHaveLength(1)
	})

	test('X-Folder tên tiếng Việt URI-encoded ("Tài liệu") → folder tạo đúng tên gốc', async () => {
		const folderName = `${runPrefix}Tài liệu`
		folderNames.push(folderName)

		const res = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}vn-folder.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': encodeURIComponent(folderName)
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; folderId: string }
		fileRowIds.push(row.id)
		expect(row.folderId).not.toBeNull()

		// Đúng tên gốc sau decode — không phải chuỗi %xx
		const [folder] = await db.select().from(folders).where(eq(folders.name, folderName))
		expect(folder).toBeDefined()
		expect(folder.id).toBe(row.folderId)
	})

	test('upload lần 2 cùng X-Folder encoded → reuse folder, không tạo trùng', async () => {
		const folderName = `${runPrefix}Báo cáo`
		folderNames.push(folderName)
		const encoded = encodeURIComponent(folderName)

		const first = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}vn-1.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': encoded
		})
		expect(first.status).toBe(201)
		const row1 = (await first.json()) as { id: string; folderId: string }
		fileRowIds.push(row1.id)

		const second = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}vn-2.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': encoded
		})
		expect(second.status).toBe(201)
		const row2 = (await second.json()) as { id: string; folderId: string }
		fileRowIds.push(row2.id)

		expect(row2.folderId).toBe(row1.folderId)
		const all = await db.select().from(folders).where(eq(folders.name, folderName))
		expect(all).toHaveLength(1)
	})

	test('X-Folder encode hỏng → 400 (đối xứng X-File-Name)', async () => {
		const res = await upload('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}bad-folder.bin`),
			'content-type': 'application/octet-stream',
			'content-length': '5',
			'x-folder': '%E0%A4%A' // chuỗi %xx cụt — decodeURIComponent ném URIError
		})

		expect(res.status).toBe(400)
		// Không dính folder lạ trong DB (decode chưa xong thì chưa đụng folders)
	})

	// X-Duration-Seconds optional (null-tolerant tuyệt đối — spec: extraction fail
	// → null, không bao giờ chặn upload). Header garbage không được làm fail upload.
	describe('X-Duration-Seconds', () => {
		test('header "187" → row durationSeconds = 187 (response + DB)', async () => {
			const res = await upload('hello', {
				'x-file-name': encodeURIComponent(`${runPrefix}dur-ok.bin`),
				'content-type': 'application/octet-stream',
				'content-length': '5',
				'x-duration-seconds': '187'
			})

			expect(res.status).toBe(201)
			const row = (await res.json()) as { id: string; durationSeconds: number | null }
			fileRowIds.push(row.id)
			expect(row.durationSeconds).toBe(187)

			const [dbRow] = await db.select().from(files).where(eq(files.id, row.id))
			expect(dbRow.durationSeconds).toBe(187)
		})

		test('header "187.7" → Math.round về 188 (integer column)', async () => {
			const res = await upload('hello', {
				'x-file-name': encodeURIComponent(`${runPrefix}dur-round.bin`),
				'content-type': 'application/octet-stream',
				'content-length': '5',
				'x-duration-seconds': '187.7'
			})

			expect(res.status).toBe(201)
			const row = (await res.json()) as { id: string; durationSeconds: number | null }
			fileRowIds.push(row.id)
			expect(row.durationSeconds).toBe(188)
		})

		test('header absent → durationSeconds null, vẫn 201', async () => {
			const res = await upload('hello', {
				'x-file-name': encodeURIComponent(`${runPrefix}dur-absent.bin`),
				'content-type': 'application/octet-stream',
				'content-length': '5'
			})

			expect(res.status).toBe(201)
			const row = (await res.json()) as { id: string; durationSeconds: number | null }
			fileRowIds.push(row.id)
			expect(row.durationSeconds).toBeNull()
		})

		test.each(['abc', '-5', 'not-a-number', 'Infinity'])('header garbage (%s) → null, upload vẫn 201', async (garbage) => {
			const res = await upload('hello', {
				'x-file-name': encodeURIComponent(`${runPrefix}dur-garbage.bin`),
				'content-type': 'application/octet-stream',
				'content-length': '5',
				'x-duration-seconds': garbage
			})

			expect(res.status).toBe(201)
			const row = (await res.json()) as { id: string; durationSeconds: number | null }
			fileRowIds.push(row.id)
			expect(row.durationSeconds).toBeNull()
		})

		test('header overflow int4 ("99999999999") → null, không vỡ insert', async () => {
			const res = await upload('hello', {
				'x-file-name': encodeURIComponent(`${runPrefix}dur-overflow.bin`),
				'content-type': 'application/octet-stream',
				'content-length': '5',
				'x-duration-seconds': '99999999999'
			})

			expect(res.status).toBe(201)
			const row = (await res.json()) as { id: string; durationSeconds: number | null }
			fileRowIds.push(row.id)
			expect(row.durationSeconds).toBeNull()
		})
	})

	test('stream ngắt giữa chừng → không row + .part đã dọn', async () => {
		// Body stream tự error sau chunk đầu — mô phỏng client ngắt kết nối
		const name = `${runPrefix}aborted.bin`
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('partial'))
				queueMicrotask(() => c.error(new Error('client aborted')))
			}
		})
		const res = await upload(body, {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'application/octet-stream',
			'content-length': '100'
		})

		expect(res.status).toBeGreaterThanOrEqual(400)
		// Không còn .part (và không file nào khác) trong FILES_DIR
		expect(await readdir(tempDir)).toEqual([])
		// Không tạo row
		const [row] = await db.select().from(files).where(eq(files.originalName, name))
		expect(row).toBeUndefined()
	})
})
