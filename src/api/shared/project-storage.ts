// Storage dùng chung theo project id (spec: Storage layout) — paths project dir
// + findProjectRow (404-guard cho mọi module đụng project: projects, gates,
// pipeline). Phần chỉ feature create-projects dùng (extension, tên project,
// ensure, sweep) ở projects/storage.ts. Pure Node/Bun APIs — KHÔNG import
// Elysia, để test được độc lập với server; import db + schema được (thuộc
// server layer).
import * as path from 'node:path'
import { eq } from 'drizzle-orm'

import { db } from '../../db/index'
import { projects } from '../../db/schema'
import { isUuid } from './uuid-shape'

// Root của storage đọc PROJECTS_DIR LÚC GỌI HÀM (không cache lúc import) — để
// test trỏ sang temp dir bằng env. Unset → `.data/projects` tương đối repo root
// (cwd). MiniPC deploy set qua systemd env: /opt/hypercut/projects.
export function getProjectsDir(): string {
	const configured = process.env.PROJECTS_DIR
	if (configured) return configured
	return path.join(process.cwd(), '.data', 'projects')
}

// Path helpers — layout theo spec (Storage layout): mỗi project một dir theo id
// row (id = tên project dir, không dùng tên gốc → không path traversal):
// PROJECTS_DIR/<id>/input.<ext> + input.<ext>.part (đang stream) + thumbnail.jpg.
// ext là extension đã resolve kèm dấu chấm ('.mp4') từ resolveInputExtension
// (projects/storage.ts).
export function projectDirPath(id: string): string {
	return path.join(getProjectsDir(), id)
}

export function inputPath(id: string, ext: string): string {
	return path.join(projectDirPath(id), `input${ext}`)
}

export function inputPartPath(id: string, ext: string): string {
	return path.join(projectDirPath(id), `input${ext}.part`)
}

export function thumbnailPath(id: string): string {
	return path.join(projectDirPath(id), 'thumbnail.jpg')
}

// ── 404-guard dùng chung cho routes :id của project ─────────────────────────
// (trước đây nhân bản ở projects-delete + projects-thumbnail — review fix-all)

// Guard cặp bước route :id: id sai shape uuid chắc chắn không có row (id đồng
// thời là tên project dir — shape lạ = path traversal / SQL literal hỏng) →
// null; row không tồn tại trong DB → null. Route tự map null → 404. Select
// đúng cột { id } limit 1 — tồn tại là đủ, không pull cả row.
export async function findProjectRow(id: string): Promise<{ id: string } | null> {
	if (!isUuid(id)) return null
	const [row] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(eq(projects.id, id))
		.limit(1)
	return row ?? null
}
