// Plugin POST /api/projects — tạo project + upload video input một bước (ticket
// 02, spec: POST /api/projects). Raw stream như files-upload (KHÔNG multipart —
// formData() buffer ~2x file vào RAM): stream request.body ra disk qua
// Readable.fromWeb + pipeline, O(1) theo RAM. Elysia instance con, mount 1 dòng
// vào src/api/index.ts.
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { projects } from '../../db/schema'
import { inputPartPath, inputPath, projectDirPath } from '../shared/project-storage'
import { startPipeline } from '../pipeline/engine'
import { deriveProjectName, resolveInputExtension } from './storage'
import { MAX_FILE_SIZE } from '../shared/upload-limits'
import { getGlobalConfig } from '../config/global-config'
import { materializeProjectConfig } from '../config/project-config'

export const projectsCreate = new Elysia({ name: 'projects-create' }).post(
	'/projects',
	async ({ request, status }) => {
		// ── Validate headers TRƯỚC khi insert (spec: validate → flow atomic) ──
		const rawName = request.headers.get('x-file-name')
		if (!rawName) return status(400, { error: 'X-File-Name header is required' })
		// Tên gốc URI-encoded; encode hỏng (URIError) → 400 (đối xứng files-upload)
		let fileName: string
		try {
			fileName = decodeURIComponent(rawName)
		} catch {
			return status(400, { error: 'X-File-Name must be URI-encoded' })
		}
		// X-Project-Name optional, URI-encoded như X-File-Name (header là
		// ByteString — tên có dấu tiếng Việt không encode thì hỏng trên wire, WebIDL
		// biến code unit ≥ 256 thành '?') → decode; encode hỏng (URIError) → 400
		// đối xứng X-File-Name
		const rawProjectName = request.headers.get('x-project-name')
		let projectName: string | undefined
		if (rawProjectName !== null) {
			try {
				projectName = decodeURIComponent(rawProjectName)
			} catch {
				return status(400, { error: 'X-Project-Name must be URI-encoded' })
			}
		}
		// Project IS video processing (khác files nhận mọi mime): thiếu hoặc không
		// bắt đầu video/ → 415
		const mime = request.headers.get('content-type')
		if (!mime?.startsWith('video/')) {
			return status(415, { error: 'Content-Type must be a video/* type' })
		}
		// Content-Length bắt buộc cho cap (spec) — thiếu/whitespace-only/malformed
		// → 411. (Number(null) === Number('') === 0 nên phải check raw header
		// null + trim rỗng trước, không thì 'Content-Length: ""' lọt validate.)
		const rawLength = request.headers.get('content-length')
		const contentLength = rawLength === null || rawLength.trim() === '' ? Number.NaN : Number(rawLength)
		if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
			return status(411, { error: 'Content-Length header is required' })
		}
		// Cap size, kiểm trước khi stream từ Content-Length (lúc stream đếm byte ở dưới)
		if (contentLength > MAX_FILE_SIZE) {
			return status(413, { error: 'file exceeds MAX_FILE_SIZE (4 GiB)' })
		}

		const name = deriveProjectName(projectName, fileName)
		const ext = resolveInputExtension(fileName, mime)

		// Enforce cap lần hai LÚC STREAM (đếm byte — Content-Length có thể nói dối)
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

		// Flow atomic ngược với files-upload (spec: Storage layout): row TRƯỚC với
		// status 'uploading' (id phát sinh từ DB vì id = tên project dir) → mkdir →
		// stream vào input.<ext>.part → rename → update 'ready'.
		let rowId: string | null = null
		try {
			// Ticket 05: global config là default template — materialize ĐẦY ĐỦ config
			// từ global TẠI THỜI ĐIỂM TẠO lên row. Pipeline resolve CHỈ từ project row
			// từ đó về sau; đổi global sau này không đụng project đã tồn tại.
			// (apiKey/llmProviders không materialize — credentials stay global-only.)
			const global = await getGlobalConfig()
			// Review flags từ header ('0' = tắt; thiếu/giá trị khác = bật) — chốt lúc
			// tạo, materialize xuống project config; PATCH /config cố tình không nhận
			const reviewFlag = (name: string): boolean => request.headers.get(name) !== '0'
			const [inserted] = await db
				.insert(projects)
				.values({
					name,
					status: 'uploading',
					config: materializeProjectConfig(global, {
						extractTerms: reviewFlag('x-review-extract-terms'),
						buildSubtitles: reviewFlag('x-review-build-subtitles')
					})
				})
				.returning()
			rowId = inserted.id

			await mkdir(projectDirPath(rowId), { recursive: true })
			await pipeline(
				request.body ? Readable.fromWeb(request.body as never) : Readable.from([]),
				capGuard,
				createWriteStream(inputPartPath(rowId, ext))
			)
			await rename(inputPartPath(rowId, ext), inputPath(rowId, ext))
			const [ready] = await db
				.update(projects)
				.set({ status: 'ready' })
				.where(eq(projects.id, rowId))
				.returning()

			// ── Auto-start (pipeline-run-controls 04) ─────────────────────────────
			// Upload xong + row ready → mở run + dispatch demux NGAY trong cùng
			// request, TRƯỚC khi trả 201 (spec Q3: không chặn khi thiếu API key —
			// demux/separate không cần key; stage thiếu điều kiện tự failed với
			// error log rõ ràng trên UI qua failStage của engine). Lỗi auto-start
			// (hiếm) chỉ log warn — create KHÔNG fail. Hook nằm SAU ready-transition
			// nên upload đứt giữa chừng (nhảy vào catch phía dưới) không bao giờ
			// để lại run active. startPipeline trả ok:false cũng chỉ warn — với
			// project vừa tạo là bất khả thi (vừa ready, chưa có run).
			try {
				const startResult = await startPipeline(rowId)
				if (!startResult.ok) {
					console.warn(
						`[projects-create] auto-start từ chối (${startResult.reason}) — bỏ qua, project ${rowId} vẫn tạo thành công`
					)
				}
			} catch (autoStartError) {
				console.warn('[projects-create] auto-start thất bại (bỏ qua — create vẫn 201):', autoStartError)
			}
			// ── Kết thúc auto-start ───────────────────────────────────────────────

			return status(201, { id: ready.id, name: ready.name, status: ready.status, createdAt: ready.createdAt })
		} catch (error) {
			// Cleanup best effort, nuốt lỗi cleanup (spec: không để rác — .part nằm
			// trong project dir nên rm -rf dir phủ luôn nó). Row là source of truth
			// nên xoá row, dir phụ thuộc row.
			if (rowId) {
				await rm(projectDirPath(rowId), { recursive: true, force: true }).catch((cleanupError) => {
					console.warn('[projects-create] rm -rf project dir thất bại (bỏ qua):', cleanupError)
				})
				await db
					.delete(projects)
					.where(eq(projects.id, rowId))
					.catch((cleanupError) => {
						console.warn('[projects-create] xoá row dở dang thất bại (bỏ qua):', cleanupError)
					})
			}
			if (capped) return status(413, { error: 'file exceeds MAX_FILE_SIZE (4 GiB)' })
			// Lỗi server (stream/DB/disk) — không echo chi tiết ra response
			console.error('[projects-create] tạo project thất bại:', error)
			return status(500, { error: 'create project failed' })
		}
	},
	{ parse: 'none' } // Elysia không đụng body — handler tự stream request.body
)
