// Plugin POST /api/files — upload trung tâm của module (spec: POST /api/files).
// KHÔNG multipart: Bun formData() buffer ~2x file vào RAM (đã đo, ticket 01) →
// stream raw body ra disk qua Readable.fromWeb + pipeline, O(1) theo RAM.
// Elysia instance con, mount 1 dòng vào src/api/index.ts.
import { createWriteStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { files, folders } from '../../db/schema'
import { filePartPath, filePath } from './storage'
import { MAX_FILE_SIZE } from '../shared/upload-limits'

export const filesUpload = new Elysia({ name: 'files-upload' }).post(
	'/files',
	async ({ request, status }) => {
		const rawName = request.headers.get('x-file-name')
		if (!rawName) return status(400, { error: 'X-File-Name header is required' })
		// Tên gốc URI-encoded; encode hỏng (URIError) → 400 luôn
		let fileName: string
		try {
			fileName = decodeURIComponent(rawName)
		} catch {
			return status(400, { error: 'X-File-Name must be URI-encoded' })
		}
		const mime = request.headers.get('content-type') ?? 'application/octet-stream'
		// Content-Length bắt buộc (spec: cần cho cap size) — thiếu/malformed → 411.
		// (Number(null) === 0 nên phải check raw header null trước.)
		const rawLength = request.headers.get('content-length')
		const contentLength = rawLength === null ? Number.NaN : Number(rawLength)
		if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
			return status(411, { error: 'Content-Length header is required' })
		}
		// Cap size, kiểm trước khi stream từ Content-Length (lúc stream đếm byte ở dưới)
		if (contentLength > MAX_FILE_SIZE) {
			return status(413, { error: 'file exceeds MAX_FILE_SIZE (4 GiB)' })
		}

		// X-Folder optional: URI-encoded như X-File-Name (header là ByteString —
		// tên có dấu tiếng Việt không encode thì client không gửi được) → decode;
		// encode hỏng (URIError) → 400 đối xứng X-File-Name. Trim → tìm theo tên,
		// chưa có → tạo on-the-fly, trùng → reuse (bảng folders unique name).
		// Chưa truyền → null ("chưa phân loại").
		const rawFolder = request.headers.get('x-folder')?.trim()
		let folderId: string | null = null
		if (rawFolder) {
			let folderName: string
			try {
				folderName = decodeURIComponent(rawFolder)
			} catch {
				return status(400, { error: 'X-Folder must be URI-encoded' })
			}
			const [existing] = await db.select().from(folders).where(eq(folders.name, folderName))
			folderId = existing?.id ?? (await db.insert(folders).values({ name: folderName }).returning())[0].id
		}

		// X-Duration-Seconds optional (chỉ video phía client, nhưng KHÔNG đối chiếu
		// mime — server chấp nhận mọi mime theo spec). Null-tolerant tuyệt đối:
		// thiếu/garbage (malformed, âm, NaN, Infinity, overflow int4) → null,
		// KHÔNG BAO GIỜ fail upload (spec: extraction fail → durationSeconds null).
		// Finite ≥ 0 → Math.round về int (column integer).
		const rawDuration = request.headers.get('x-duration-seconds')
		let durationSeconds: number | null = null
		if (rawDuration !== null && rawDuration.trim() !== '') {
			const parsed = Number(rawDuration)
			if (Number.isFinite(parsed) && parsed >= 0) {
				const rounded = Math.round(parsed)
				if (rounded <= 2_147_483_647) durationSeconds = rounded // fit int4
			}
		}

		// Atomic upload (spec: Storage layout): ghi <id>.part → stream xong + insert
		// row xong → rename thành <id>. id phát sinh trước vì .part cần tên từ id.
		const id = randomUUID()
		const partPath = filePartPath(id)

		// Enforce cap lần hai LÚC STREAM (đếm byte — Content-Length có thể nói dối);
		// `written` là số byte thật chạm disk → size nguồn truth cho row
		let written = 0
		let capped = false
		const capGuard = new Transform({
			transform(chunk, _enc, cb) {
				written += chunk.byteLength
				if (written > MAX_FILE_SIZE) {
					capped = true
					cb(new Error('file exceeds MAX_FILE_SIZE (4 GiB)'))
					return
				}
				cb(null, chunk)
			}
		})

		// Atomic end-to-end (spec: Storage layout): MỌI lỗi sau khi .part được tạo —
		// stream, db.insert hay rename cuối — đều xoá .part; nếu rename vỡ sau khi
		// insert khớp thì xoá luôn row vừa tạo → không bao giờ sót .part trên disk
		// hay row mồ côi không có bytes. (Trước đây cleanup chỉ bọc pipeline —
		// insert/rename vỡ để .part nằm lại — review round 11.)
		let stage: 'stream' | 'db' = 'stream'
		try {
			await pipeline(
				request.body ? Readable.fromWeb(request.body as never) : Readable.from([]),
				capGuard,
				createWriteStream(partPath)
			)

			stage = 'db'
			const [row] = await db
				.insert(files)
				.values({ id, originalName: fileName, mime, size: written, folderId, durationSeconds })
				.returning()

			await rename(partPath, filePath(id))
			return status(201, row)
		} catch (error) {
			// Dọn bất kể lỗi ở đâu: .part trước; insert khớp mà rename vỡ → xoá row
			// (best-effort — DB vừa lỗi thì cứ log, không mask lỗi gốc)
			await rm(partPath, { force: true })
			if (stage === 'db') {
				try {
					await db.delete(files).where(eq(files.id, id))
				} catch (cleanupError) {
					console.warn('[files-upload] xoá row dở dang thất bại (bỏ qua):', cleanupError)
				}
			}
			if (capped) return status(413, { error: 'file exceeds MAX_FILE_SIZE (4 GiB)' })
			if (stage === 'stream') return status(400, { error: 'upload stream failed' })
			// Lỗi server (DB/disk) — không echo chi tiết ra response
			console.error('[files-upload] insert/rename sau stream thất bại:', error)
			return status(500, { error: 'upload failed' })
		}
	},
	{ parse: 'none' } // Elysia không đụng body — handler tự stream request.body
)
