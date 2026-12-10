// Xoá project (spec: DELETE /api/projects/:id) — row là source of truth: xoá
// row TRƯỚC rồi rm -rf project dir best-effort. Lỗi rm BẤT KỲ (kể cả không phải
// ENOENT — dir mồ côi dọn tay, hiếm) đều chỉ log warn, vẫn 204 để UI không kẹt.
import { rm } from 'node:fs/promises'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { projects } from '../../db/schema'
import { findProjectRow, projectDirPath } from '../shared/project-storage'

export const projectsDelete = new Elysia({ name: 'projects-delete' }).delete(
	'/projects/:id',
	async ({ params, status }) => {
		// id sai shape uuid / row không tồn tại → 404 (guard chung project-storage:
		// chặn sớm trước khi đụng DB/disk, không echo path)
		if (!(await findProjectRow(params.id))) return status(404)

		await db.delete(projects).where(eq(projects.id, params.id))
		// Best-effort: dir mồ côi (ENOENT) hay lỗi disk khác đều chỉ log warn —
		// row đã xoá là source of truth, vẫn 204 cho UI không kẹt (spec). Không
		// dùng force: true — ENOENT phải rơi vào warn theo spec, không nuốt im lặng.
		try {
			await rm(projectDirPath(params.id), { recursive: true })
		} catch (error) {
			console.warn(`[projects-delete] rm -rf ${projectDirPath(params.id)} thất bại (bỏ qua):`, error)
		}
		return status(204)
	}
)
