// GET /files/:id/content — Range handler TỰ VIẾT (ticket 07, quyết định Q1:
// không dựa auto-range của Bun/Elysia — từng vỡ trong đúng một bản patch 1.4.23,
// `^` caret có thể kéo version vỡ lại âm thầm; ~40 dòng đổi lấy determinism).
// Body luôn stream qua Bun.file().slice().stream() — không buffer cả file vào RAM.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { files } from '../../db/schema'
import { parseRange } from '../shared/range'
import { filePath } from './storage'
import { isUuid, uuidNotFound } from '../shared/uuid-shape'

export const filesContent = new Elysia({ name: 'files-content' }).get(
	'/files/:id/content',
	async ({ params, headers }) => {
		if (!isUuid(params.id)) return uuidNotFound()

		const [row] = await db.select().from(files).where(eq(files.id, params.id)).limit(1)
		if (!row) return uuidNotFound()

		// Orphan: row còn nhưng bytes trên disk mất → 404 (row là source of truth
		// cho metadata, nhưng không có gì để stream). exists() là stat rẻ, không đọc file.
		if (!(await Bun.file(filePath(row.id)).exists())) {
			return uuidNotFound()
		}

		const parsed = parseRange(headers.range ?? null, row.size)

		// 'invalid' hoặc không có header → bỏ Range, trả 200 full (RFC 9110: ignore)
		if (parsed === 'invalid') {
			return new Response(Bun.file(filePath(row.id)).stream(), {
				status: 200,
				headers: {
					'Content-Type': row.mime,
					'Content-Length': String(row.size),
					'Accept-Ranges': 'bytes'
				}
			})
		}

		// Unsatiable (start >= size, bytes=-0, file rỗng) → 416 theo RFC 9110 §15.5.17
		if (parsed === 'unsatiable') {
			return new Response(null, {
				status: 416,
				headers: { 'Content-Range': `bytes */${row.size}` }
			})
		}

		// Satisfied → 206, tự slice stream (không dựa behavior nào của Bun/Elysia)
		const { start, end } = parsed
		return new Response(Bun.file(filePath(row.id)).slice(start, end + 1).stream(), {
			status: 206,
			headers: {
				'Content-Type': row.mime,
				'Content-Length': String(end - start + 1),
				'Content-Range': `bytes ${start}-${end}/${row.size}`,
				'Accept-Ranges': 'bytes'
			}
		})
	}
)
