import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { api } from '@api/index'
import { inputPath } from '@api/shared/project-storage'

// Seam đã duyệt (ticket 02): HTTP seam — api.handle(new Request(...)), không cần
// server listen. PROJECTS_DIR trỏ sang temp dir (getProjectsDir đọc env lúc gọi
// hàm); DB thật là dev Postgres dùng chung — row test đặt tên unique theo prefix
// run và cleanup delete-by-id, KHÔNG TRUNCATE/DROP.
let tempDir: string
// Prefix unique mỗi lần chạy — name của row test đều mang nó, để afterEach quét
// sạch row test ngay cả khi test fail trước khi kịp push id vào projectRowIds.
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-p-${crypto.randomUUID().slice(0, 8)}-`
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	// Chỉ xoá row test tự tạo: theo id, cộng safety-net theo prefix name unique của run
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	await rm(tempDir, { recursive: true, force: true })
})

// Bun không tự set Content-Length khi tạo Request từ string body, còn XHR thật
// luôn gửi — nên helper cho phép truyền header tuỳ ý.
function create(body: BodyInit, headers: Record<string, string>): Promise<Response> {
	return api.handle(new Request('http://localhost/api/projects', { method: 'POST', body, headers }))
}

describe('POST /api/projects', () => {
	test('happy path: 201 + row ready + file input.mp4 đúng bytes + .part đã rename', async () => {
		const originalName = `${runPrefix}video-demo.mp4`
		const res = await create('hello world', {
			'x-file-name': encodeURIComponent(originalName),
			'content-type': 'video/mp4',
			'content-length': '11'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string; status: string; createdAt: string }
		projectRowIds.push(row.id)
		// name derive từ tên video bỏ extension; status đã ready sau update
		expect(row.name).toBe(`${runPrefix}video-demo`)
		expect(row.status).toBe('ready')
		expect(row.createdAt).toBeDefined()

		// Bytes nằm đúng layout PROJECTS_DIR/<id>/input.<ext>, .part đã rename mất
		const bytes = await readFile(inputPath(row.id, '.mp4'))
		expect(bytes.toString()).toBe('hello world')
		expect(await readdir(path.join(tempDir, row.id))).toEqual(['input.mp4'])

		// Row trong DB đã ready
		const [dbRow] = await db.select().from(projects).where(eq(projects.id, row.id))
		expect(dbRow.status).toBe('ready')
		expect(dbRow.name).toBe(`${runPrefix}video-demo`)
	})

	test('X-File-Name extension lạ (webm) + video/webm → file input.webm', async () => {
		const originalName = `${runPrefix}clip.webm`
		const res = await create('webm-bytes', {
			'x-file-name': encodeURIComponent(originalName),
			'content-type': 'video/webm',
			'content-length': '10'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string }
		projectRowIds.push(row.id)
		expect(row.name).toBe(`${runPrefix}clip`)
		const bytes = await readFile(inputPath(row.id, '.webm'))
		expect(bytes.toString()).toBe('webm-bytes')
		expect(await readdir(path.join(tempDir, row.id))).toEqual(['input.webm'])
	})

	test('X-Project-Name URI-encoded (tên có dấu) → decode đúng chuỗi gốc + trim, không derive', async () => {
		// Header là ByteString — client gửi encodeURIComponent (api-client); server
		// decode ngược để name là đúng chuỗi user gõ (review fix-all: trước đây
		// gửi thô, WebIDL biến ký tự ≥ 256 thành '?' hỏng tên trên wire thật)
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}raw-name.mp4`),
			'x-project-name': encodeURIComponent(`  ${runPrefix}Tên riêng  `),
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string }
		projectRowIds.push(row.id)
		expect(row.name).toBe(`${runPrefix}Tên riêng`)
	})

	test('X-Project-Name encode hỏng (URIError lúc decode) → 400, không ghi disk không tạo row', async () => {
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}bad-project-name.mp4`),
			// '%' trần không hợp lệ percent-encoding — decodeURIComponent ném URIError
			'x-project-name': `%${runPrefix}broken`,
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(400)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu X-File-Name → 400, không ghi disk không tạo row', async () => {
		const res = await create('hello', {
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(400)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('Content-Type text/plain → 415', async () => {
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}not-video.mp4`),
			'content-type': 'text/plain',
			'content-length': '5'
		})

		expect(res.status).toBe(415)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu Content-Type → 415', async () => {
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('hello'))
				c.close()
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(`${runPrefix}no-mime.mp4`),
			'content-length': '5'
		})

		expect(res.status).toBe(415)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu Content-Length → 411', async () => {
		// Body ReadableStream unknown-length → không có Content-Length (như proxy strip header)
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('hello'))
				c.close()
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(`${runPrefix}no-length.mp4`),
			'content-type': 'video/mp4'
		})

		expect(res.status).toBe(411)
		expect(await readdir(tempDir)).toEqual([])
	})

	test("Content-Length: '' (chuỗi rỗng) → 411 + không dir + không row", async () => {
		// Number('') === 0 — trước đây header rỗng lọt validate rồi stream 0 byte
		// thành công; review fix-all: whitespace-only cũng phải bị chặn như thiếu
		const name = `${runPrefix}empty-length.mp4`
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': ''
		})

		expect(res.status).toBe(411)
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})

	test('Content-Length vượt MAX_FILE_SIZE → 413 + không dir + không row', async () => {
		// Header khai báo 5 GiB (> cap 4 GiB) nhưng body nhỏ — pre-check chặn trước khi stream
		const name = `${runPrefix}huge.mp4`
		const res = await create('tiny', {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': String(5 * 1024 * 1024 * 1024)
		})

		expect(res.status).toBe(413)
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})

	test('stream đứt giữa chừng → 500 + cleanup: không còn row + không còn dir', async () => {
		// Body stream tự error sau chunk đầu — mô phỏng client ngắt kết nối
		const name = `${runPrefix}aborted.mp4`
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('partial'))
				queueMicrotask(() => c.error(new Error('client aborted')))
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': '100'
		})

		expect(res.status).toBe(500)
		// Cleanup đã xoá project dir (cả .part trong đó) + row — không để rác
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})
})
