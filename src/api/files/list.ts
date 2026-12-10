import { desc, eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { files } from '../../db/schema'
import { isUuid } from '../shared/uuid-shape'

// Response đủ cột trừ ownerId — v1 luôn null, vô nghĩa với client (spec: GET /api/files)
const fileColumns = {
	id: files.id,
	originalName: files.originalName,
	mime: files.mime,
	size: files.size,
	folderId: files.folderId,
	durationSeconds: files.durationSeconds,
	createdAt: files.createdAt
}

// Wire shape của 1 File trả client (JSON.stringify: Date → ISO string) — export
// để phía web derive type qua @api/* (conventions: shared types sống ở src/api/)
// thay type hand-mirrored (review round 11). Đủ cột trừ ownerId (spec).
export type FileDto = {
	id: string
	originalName: string
	mime: string
	size: number
	folderId: string | null
	durationSeconds: number | null
	createdAt: string
}

// GET /files (list) + GET /files/:id (metadata 1 file) — spec: GET /api/files
export const filesList = new Elysia({ name: 'files-list' }).get('/files', async ({ query }) => {
	const rows = await db
		.select(fileColumns)
		.from(files)
		.where(query.folderId ? eq(files.folderId, query.folderId) : undefined)
		.orderBy(desc(files.createdAt))

	return rows
})
	// Metadata 1 file — không tồn tại → 404 (spec: GET /api/files/:id); id sai
	// shape uuid chắc chắn không có row → chặn sớm, không ném lỗi pg
	.get('/files/:id', async ({ params, status }) => {
		if (!isUuid(params.id)) return status(404)
		const [row] = await db
			.select(fileColumns)
			.from(files)
			.where(eq(files.id, params.id))
			.limit(1)

		if (!row) return status(404)
		return row
	})
