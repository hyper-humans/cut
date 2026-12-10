import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, afterAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { db } from '../../../db/index'
import { projects } from '../../../db/schema'
import { deriveProjectName, ensureProjectsDir, resolveInputExtension, sweepStaleUploading } from '@api/projects/storage'
import { projectDirPath } from '@api/shared/project-storage'

// `mkdir -p` + verify ghi được bằng file probe (tạo rồi xoá). Fail → Error
// message rõ ràng — server start fail-fast theo tinh thần DATABASE_URL.
describe('ensureProjectsDir', () => {
	afterEach(() => {
		delete process.env.PROJECTS_DIR
	})

	test('tạo dir chưa tồn tại (mkdir -p, cả nested) và verify ghi được', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		const target = path.join(tempDir, 'nested', 'projects')
		try {
			process.env.PROJECTS_DIR = target
			await ensureProjectsDir()

			const info = await stat(target)
			expect(info.isDirectory()).toBe(true)

			// Probe file phải được xoá sạch sau khi verify — dir để lại trống
			expect(await readdir(target)).toEqual([])
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('throw Error message rõ khi root không ghi được (đã tồn tại, read-only)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		process.env.PROJECTS_DIR = tempDir
		await chmod(tempDir, 0o555)
		try {
			const err = await ensureProjectsDir().then(
				() => null,
				(e: unknown) => e as Error
			)
			expect(err).toBeInstanceOf(Error)
			expect(err!.message).toContain(tempDir)
		} finally {
			await chmod(tempDir, 0o755)
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})

// Extension resolution 3 bước theo spec (Storage layout):
// 1. extname(X-File-Name) khớp /^\.[a-z0-9]{1,5}$/ (đã lowercase) → dùng
// 2. không → map từ Content-Type (mp4/mkv/mov/webm/avi)
// 3. vẫn không → mặc định .mp4
describe('resolveInputExtension', () => {
	test('nhánh 1: tên có ext hợp lệ → dùng extname (đã lowercase, cả hoa .MP4)', () => {
		expect(resolveInputExtension('Clip Giáng sinh.mp4', 'video/mp4')).toBe('.mp4')
		expect(resolveInputExtension('lecture.WEBM', 'video/webm')).toBe('.webm')
		expect(resolveInputExtension('clip.mkv', 'application/octet-stream')).toBe('.mkv')
	})

	test('nhánh 1 chặn ext lạ: quá dài hoặc ký tự lạ → rơi xuống nhánh mime', () => {
		// '.television' quá 5 ký tự — không khớp /^\.[a-z0-9]{1,5}$/ → map từ mime
		expect(resolveInputExtension('movie.television', 'video/x-matroska')).toBe('.mkv')
		// ext chứa ký tự không thuộc [a-z0-9] → không khớp
		expect(resolveInputExtension('movie.mp 4', 'video/quicktime')).toBe('.mov')
	})

	test('nhánh 2: tên không ext → map từ Content-Type', () => {
		expect(resolveInputExtension('noext', 'video/mp4')).toBe('.mp4')
		expect(resolveInputExtension('noext', 'video/x-matroska')).toBe('.mkv')
		expect(resolveInputExtension('noext', 'video/quicktime')).toBe('.mov')
		expect(resolveInputExtension('noext', 'video/webm')).toBe('.webm')
		expect(resolveInputExtension('noext', 'video/x-msvideo')).toBe('.avi')
	})

	test('nhánh 3: tên không ext + mime lạ/missing → mặc định .mp4', () => {
		expect(resolveInputExtension('noext', 'application/octet-stream')).toBe('.mp4')
		expect(resolveInputExtension('noext', '')).toBe('.mp4')
	})
})

// Tên project: header X-Project-Name trim nếu có; không thì tên video bỏ
// extension; cap 300 chars (spec: POST /api/projects).
describe('deriveProjectName', () => {
	test('header có → trim và dùng nó', () => {
		expect(deriveProjectName('  Trailer cuối năm  ', 'clip.mp4')).toBe('Trailer cuối năm')
	})

	test('header thiếu/whitespace → tên video bỏ extension', () => {
		expect(deriveProjectName(undefined, 'Clip Giáng sinh.mp4')).toBe('Clip Giáng sinh')
		expect(deriveProjectName('', 'beach-day.mkv')).toBe('beach-day')
		expect(deriveProjectName('   ', 'beach-day.mov')).toBe('beach-day')
	})

	test('tên video không ext → nguyên tên', () => {
		expect(deriveProjectName(undefined, 'noextension')).toBe('noextension')
	})

	test('cap 300 chars cho cả nhánh header lẫn nhánh tên video', () => {
		const long = 'x'.repeat(301)
		expect(deriveProjectName(long, 'clip.mp4')).toHaveLength(300)
		expect(deriveProjectName(undefined, long)).toHaveLength(300)
	})
})

// Sweep khi server start (spec: Storage layout): rows status = 'uploading' &&
// createdAt < now - maxAgeMs (prod gọi với 24h) → xoá row + rm -rf project dir
// (ENOENT bỏ qua). Chỉ đụng row 'uploading' stale — row mới và row 'ready' giữ
// nguyên (default 'ready' của rows cũ chính để không bị sweep ăn nhầm).
// DB dev dùng chung — CHỈ cleanup row mình tạo (delete by id), không TRUNCATE/DROP.
describe('sweepStaleUploading', () => {
	// Đủ xa quá mốc 24h để test không nịm theo thời gian thực
	const maxAgeMs = 24 * 60 * 60 * 1000
	const staleCreatedAt = new Date(Date.now() - maxAgeMs - 60 * 60 * 1000)
	const createdProjectIds: string[] = []

	afterAll(async () => {
		// Dọn phần còn lại (row kept) — sweep chỉ xoá đúng row stale của nó
		for (const id of createdProjectIds) await db.delete(projects).where(eq(projects.id, id))
	})

	test('xoá row uploading stale + project dir của nó; giữ row uploading mới và row ready cũ', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		process.env.PROJECTS_DIR = tempDir
		try {
			// Row stale cần bị xoá: status uploading, createdAt lùi lại quá 24h
			const [stale] = await db
				.insert(projects)
				.values({ name: 'zz-sweep-stale', status: 'uploading', createdAt: staleCreatedAt })
				.returning()
			createdProjectIds.push(stale.id)
			await mkdir(projectDirPath(stale.id), { recursive: true }) // dir giả tự tạo tay
			await writeFile(path.join(projectDirPath(stale.id), 'input.mp4.part'), 'x')

			// Row uploading mới (createdAt hiện tại) — đang upload thật, giữ nguyên
			const [fresh] = await db
				.insert(projects)
				.values({ name: 'zz-sweep-fresh', status: 'uploading' })
				.returning()
			createdProjectIds.push(fresh.id)
			await mkdir(projectDirPath(fresh.id), { recursive: true })

			// Row ready cũ — hoàn tất từ trước, mặc nhiên giữ (backfill rows cũ ăn default này)
			const [oldReady] = await db
				.insert(projects)
				.values({ name: 'zz-sweep-ready', status: 'ready', createdAt: staleCreatedAt })
				.returning()
			createdProjectIds.push(oldReady.id)
			await mkdir(projectDirPath(oldReady.id), { recursive: true })

			const removed = await sweepStaleUploading(maxAgeMs)

			expect(removed).toBe(1)
			const survivors = await db.select().from(projects)
			const survivorIds = survivors.map((r) => r.id)
			expect(survivorIds).not.toContain(stale.id)
			expect(survivorIds).toContain(fresh.id)
			expect(survivorIds).toContain(oldReady.id)

			// Dir của stale bị rm -rf; dir của kept còn nguyên
			await expect(stat(projectDirPath(stale.id))).rejects.toBeTruthy()
			await expect(stat(projectDirPath(fresh.id))).resolves.toBeTruthy()
			await expect(stat(projectDirPath(oldReady.id))).resolves.toBeTruthy()
		} finally {
			await rm(tempDir, { recursive: true, force: true })
			delete process.env.PROJECTS_DIR
		}
	})

	test('row uploading stale không có dir (ENOENT) → vẫn xoá row, không throw', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
		process.env.PROJECTS_DIR = tempDir
		try {
			const [stale] = await db
				.insert(projects)
				.values({ name: 'zz-sweep-no-dir', status: 'uploading', createdAt: staleCreatedAt })
				.returning()
			createdProjectIds.push(stale.id)

			const removed = await sweepStaleUploading(maxAgeMs)

			expect(removed).toBe(1)
			const survivors = await db.select().from(projects)
			expect(survivors.map((r) => r.id)).not.toContain(stale.id)
		} finally {
			await rm(tempDir, { recursive: true, force: true })
			delete process.env.PROJECTS_DIR
		}
	})
})
