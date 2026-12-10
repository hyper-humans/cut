import { chmod, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'

import {
	ensureFilesDir,
	filePartPath,
	filePath,
	getFilesDir,
	sweepStaleParts,
	thumbnailPath
} from '@api/files/storage'

// Seam đã duyệt (ticket 04): storage service đọc FILES_DIR lúc gọi hàm,
// test trỏ sang temp dir qua env — không đụng .data/ thật.
describe('getFilesDir', () => {
	afterEach(async () => {
		delete process.env.FILES_DIR
	})

	test('trả về FILES_DIR khi đã set — đọc env lúc gọi hàm, không cache lúc import', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		try {
			process.env.FILES_DIR = tempDir
			expect(getFilesDir()).toBe(tempDir)

			// Đổi env giữa chừng → lần gọi sau phải thấy giá trị mới (bằng chứng không cache)
			const anotherDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
			try {
				process.env.FILES_DIR = anotherDir
				expect(getFilesDir()).toBe(anotherDir)
			} finally {
				await rm(anotherDir, { recursive: true, force: true })
			}
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('unset FILES_DIR → mặc định .data/files tương đối repo root (spec: Storage layout)', () => {
		expect(getFilesDir()).toBe(path.join(process.cwd(), '.data', 'files'))
	})
})

// Disk layout phẳng theo spec: `<id>` / `<id>.part` / `<id>.jpg` — id của row
// chính là tên file trên disk, không dùng originalName (chống path traversal).
describe('path helpers', () => {
	afterEach(() => {
		delete process.env.FILES_DIR
	})

	test('filePath(id) → FILES_DIR/<id> (bytes của file)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		try {
			process.env.FILES_DIR = tempDir
			expect(filePath('abc-123')).toBe(path.join(tempDir, 'abc-123'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('filePartPath(id) → FILES_DIR/<id>.part (file đang upload dở)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		try {
			process.env.FILES_DIR = tempDir
			expect(filePartPath('abc-123')).toBe(path.join(tempDir, 'abc-123.part'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('thumbnailPath(id) → FILES_DIR/<id>.jpg (thumbnail do client sinh)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		try {
			process.env.FILES_DIR = tempDir
			expect(thumbnailPath('abc-123')).toBe(path.join(tempDir, 'abc-123.jpg'))
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})

// `mkdir -p` + verify ghi được bằng file probe (tạo rồi xoá). Fail → Error
// message rõ ràng — server start fail-fast theo tinh thần DATABASE_URL.
describe('ensureFilesDir', () => {
	afterEach(() => {
		delete process.env.FILES_DIR
	})

	test('tạo dir chưa tồn tại (mkdir -p, cả nested) và verify ghi được', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		const target = path.join(tempDir, 'nested', 'files')
		try {
			process.env.FILES_DIR = target
			await ensureFilesDir()

			const info = await stat(target)
			expect(info.isDirectory()).toBe(true)

			// Probe file phải được xoá sạch sau khi verify — dir để lại trống
			expect(await readdir(target)).toEqual([])
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('throw Error message rõ khi root không ghi được (đã tồn tại, read-only)', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		process.env.FILES_DIR = tempDir
		await chmod(tempDir, 0o555)
		try {
			const err = await ensureFilesDir().then(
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

// Sweep lúc server start (spec: Storage layout): xoá `*.part` có mtime cũ hơn
// maxAgeMs (prod gọi với 24h) — file dở dang từ crash không ăn disk mãi.
describe('sweepStaleParts', () => {
	afterEach(() => {
		delete process.env.FILES_DIR
	})

	test('xoá đúng .part stale (mtime > maxAgeMs), giữ .part mới và file không phải .part', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-storage-'))
		try {
			process.env.FILES_DIR = tempDir

			const staleAgeMs = 24 * 60 * 60 * 1000
			const staleTime = new Date(Date.now() - staleAgeMs - 60 * 1000) // stale hơn 24h thêm 1 phút

			await writeFile(path.join(tempDir, 'stale.part'), 'x')
			await utimes(path.join(tempDir, 'stale.part'), staleTime, staleTime)
			await writeFile(path.join(tempDir, 'fresh.part'), 'x') // mtime = bây giờ
			await writeFile(path.join(tempDir, 'kept.jpg'), 'x') // stale cũng phải giữ — chỉ sweep .part
			const staleJpg = path.join(tempDir, 'kept.jpg')
			await utimes(staleJpg, staleTime, staleTime)

			await sweepStaleParts(staleAgeMs)

			const remaining = (await readdir(tempDir)).sort()
			expect(remaining).toEqual(['fresh.part', 'kept.jpg'])
		} finally {
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})
