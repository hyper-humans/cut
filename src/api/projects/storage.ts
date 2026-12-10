// Storage service của feature create-projects (spec: Storage layout) — phần chỉ
// projects dùng: resolveInputExtension + deriveProjectName (chỉ projects-create)
// + ensureProjectsDir + sweepStaleUploading (chỉ composition root). Paths +
// findProjectRow dùng chung ở shared/project-storage.ts. Pure Node/Bun APIs —
// KHÔNG import Elysia, để test được độc lập với server; import db + schema được
// (thuộc server layer) cho sweep stale uploading.
import { mkdir, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, lt } from 'drizzle-orm'

import { db } from '../../db/index'
import { projects } from '../../db/schema'
import { getProjectsDir, projectDirPath } from '../shared/project-storage'

// `mkdir -p` root + verify thật sự ghi được (tạo + xoá 1 file probe — quyền
// đọc/execute thôi là chưa đủ, ví dụ dir chmod 555). Không ghi được → throw
// Error với message rõ ràng để server start fail-fast.
export async function ensureProjectsDir(): Promise<void> {
	const dir = getProjectsDir()
	try {
		await mkdir(dir, { recursive: true })
		const probe = path.join(dir, `.write-probe-${process.pid}-${Date.now()}`)
		await writeFile(probe, '')
		await rm(probe, { force: true })
	} catch (cause) {
		throw new Error(
			`PROJECTS_DIR "${dir}" không ghi được — kiểm tra quyền của thư mục hoặc set PROJECTS_DIR sang nơi khác`,
			{ cause }
		)
	}
}

// ── Extension resolution + tên project (spec: Storage layout, POST /api/projects) ──

// Tên file input cố định `input.<ext>` để dễ quét glob `input.*`. ext hợp lệ
// là dạng `.<token>` dài 1–5 ký tự [a-z0-9] (đã lowercase).
const VALID_EXT_PATTERN = /^\.[a-z0-9]{1,5}$/

// Bước 2 — map từ Content-Type khi extname không dùng được
const MIME_TO_EXT: Record<string, string> = {
	'video/mp4': '.mp4',
	'video/x-matroska': '.mkv',
	'video/quicktime': '.mov',
	'video/webm': '.webm',
	'video/x-msvideo': '.avi'
}

// 3 bước theo spec (Storage layout):
// 1. extname(originalName) khớp pattern (đã lowercase — chấp nhận `.MP4`) → dùng
// 2. không → map từ Content-Type
// 3. vẫn không → mặc định '.mp4'
export function resolveInputExtension(originalName: string, mime: string): string {
	const ext = path.extname(originalName).toLowerCase()
	if (VALID_EXT_PATTERN.test(ext)) return ext
	return MIME_TO_EXT[mime] ?? '.mp4'
}

// Cap 300 chars của tên project (spec: X-Project-Name cap 300)
const NAME_MAX_LENGTH = 300

// Header X-Project-Name trim nếu có (kể cả whitespace-only → coi như thiếu);
// không thì tên video bỏ extension; cap 300 chars ở cả hai nhánh.
export function deriveProjectName(headerName: string | undefined, originalName: string): string {
	const fromHeader = headerName?.trim()
	if (fromHeader) return fromHeader.slice(0, NAME_MAX_LENGTH)
	const withoutExt = originalName.slice(0, originalName.length - path.extname(originalName).length)
	return withoutExt.slice(0, NAME_MAX_LENGTH)
}

// ── Sweep khi server start (spec: Storage layout) ───────────────────────────

// Xoá projects đang dở dang vì server crash giữa stream: rows
// status = 'uploading' && createdAt < now - maxAgeMs (prod gọi với 24h) →
// xoá row rồi rm -rf project dir (`force: true` tự bỏ qua ENOENT — dir có thể
// chưa kịp tạo). Row là source of truth nên xoá row trước, dir best-effort.
// Trả về số row đã xoá (để log). Rows 'ready' và 'uploading' mới giữ nguyên.
export async function sweepStaleUploading(maxAgeMs: number): Promise<number> {
	const cutoff = new Date(Date.now() - maxAgeMs)
	const stale = await db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.status, 'uploading'), lt(projects.createdAt, cutoff)))

	let removed = 0
	for (const row of stale) {
		await db.delete(projects).where(eq(projects.id, row.id))
		await rm(projectDirPath(row.id), { recursive: true, force: true })
		removed++
	}
	return removed
}
