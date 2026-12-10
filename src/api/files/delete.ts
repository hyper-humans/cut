// Xoá file (spec: DELETE /api/files/:id) — row là source of truth: xoá row
// TRƯỚC rồi mới unlink bytes + thumbnail best-effort, UI không bao giờ kẹt
// vì file mồ côi trên disk.
import { unlink } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { files } from '../../db/schema'
import { isFileReferenced } from './file-reference'
import { filePath, thumbnailPath } from './storage'
import { isUuid } from '../shared/uuid-shape'

export const filesDelete = new Elysia({ name: 'files-delete' }).delete(
	'/files/:id',
	async ({ params, status }) => {
		if (!isUuid(params.id)) return status(404)
		const [row] = await db.select({ id: files.id }).from(files).where(eq(files.id, params.id)).limit(1)
		if (!row) return status(404)
		if (await isFileReferenced(params.id)) return status(409)

		await db.delete(files).where(eq(files.id, params.id))
		// Best-effort: ENOENT (file mồ côi) hay lỗi disk khác đều chỉ log warn —
		// row đã xoá là source of truth, vẫn 204 cho UI không kẹt (spec).
		for (const target of [filePath(params.id), thumbnailPath(params.id)]) {
			try {
				await unlink(target)
			} catch (error) {
				console.warn(`[files-delete] unlink ${target} thất bại (bỏ qua):`, error)
			}
		}
		return status(204)
	}
)
