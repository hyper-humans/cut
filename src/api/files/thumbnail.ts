// Thumbnail endpoints (spec: POST + GET /api/files/:id/thumbnail).
// Thumbnail = ảnh client tự sinh lúc upload (GLOSSARY: Thumbnail) — server
// không processing, chỉ lưu/đọc bytes dưới tên <id>.jpg.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { files } from '../../db/schema'
import { thumbnailPath } from './storage'
import { isUuid } from '../shared/uuid-shape'

export const filesThumbnail = new Elysia({ name: 'files-thumbnail' }).post(
	'/files/:id/thumbnail',
	async ({ params, request, status }) => {
		// File chưa tồn tại → 404 (spec); id không đúng shape uuid coi như row lạ
		if (!isUuid(params.id)) return status(404)
		const [row] = await db.select({ id: files.id }).from(files).where(eq(files.id, params.id)).limit(1)
		if (!row) return status(404)

		const bytes = Buffer.from(await request.arrayBuffer())
		await Bun.write(thumbnailPath(params.id), bytes)
		return status(204)
	},
	{
		// Body là jpeg bytes nhị phân (~30KB) — không parse, đọc thẳng từ request
		parse: 'none'
	}
)
	// Nội dung bất biến theo id (client không thay được ảnh khác — GLOSSARY)
	// → cache private dài hạn; chưa có file → 404, UI fallback icon generic.
	.get('/files/:id/thumbnail', async ({ params, set, status }) => {
		if (!isUuid(params.id)) return status(404)
		const path = thumbnailPath(params.id)
		const file = Bun.file(path)
		if (!(await file.exists())) return status(404)

		set.headers['Content-Type'] = 'image/jpeg'
		set.headers['Cache-Control'] = 'private, immutable, max-age=31536000'
		return status(200, file)
	})
