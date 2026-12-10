// Storage service của module upload-files (spec: Storage layout).
// Pure Node/Bun APIs — KHÔNG import Elysia, để test được độc lập với server.
import { mkdir, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import * as path from 'node:path'

// Root của storage đọc FILES_DIR LÚC GỌI HÀM (không cache lúc import) — để test
// trỏ sang temp dir bằng env. Unset → `.data/files` tương đối repo root (cwd).
export function getFilesDir(): string {
	const configured = process.env.FILES_DIR
	if (configured) return configured
	return path.join(process.cwd(), '.data', 'files')
}

// Path helpers — disk layout phẳng (spec: Storage layout): bytes `<id>`,
// file đang stream `<id>.part`, thumbnail `<id>.jpg`. id của row là tên file
// trên disk; originalName chỉ sống trong DB → không có path traversal.
export function filePath(id: string): string {
	return path.join(getFilesDir(), id)
}

export function filePartPath(id: string): string {
	return `${filePath(id)}.part`
}

export function thumbnailPath(id: string): string {
	return `${filePath(id)}.jpg`
}

// `mkdir -p` root + verify thật sự ghi được (tạo + xoá 1 file probe — quyền
// đọc/execute thôi là chưa đủ, ví dụ dir chmod 555). Không ghi được → throw
// Error với message rõ ràng để server start fail-fast.
export async function ensureFilesDir(): Promise<void> {
	const dir = getFilesDir()
	try {
		await mkdir(dir, { recursive: true })
		const probe = path.join(dir, `.write-probe-${process.pid}-${Date.now()}`)
		await writeFile(probe, '')
		await rm(probe, { force: true })
	} catch (cause) {
		throw new Error(
			`FILES_DIR "${dir}" không ghi được — kiểm tra quyền của thư mục hoặc set FILES_DIR sang nơi khác`,
			{ cause }
		)
	}
}

// Xoá `*.part` có mtime cũ hơn `maxAgeMs` (server start gọi với 24h — spec:
// "Sweep: khi server start, xoá *.part stale (> 24h)"). Chỉ đụng file `.part`;
// dir chưa tồn tại → nothing to sweep. Trả về số file đã xoá (để log).
export async function sweepStaleParts(maxAgeMs: number): Promise<number> {
	let names: string[]
	try {
		names = await readdir(getFilesDir())
	} catch {
		return 0
	}

	const now = Date.now()
	let removed = 0
	for (const name of names) {
		if (!name.endsWith('.part')) continue
		try {
			const info = await stat(path.join(getFilesDir(), name))
			if (info.isFile() && now - info.mtimeMs > maxAgeMs) {
				await unlink(path.join(getFilesDir(), name))
				removed++
			}
		} catch {
			// file vừa bị xoá bởi tiến trình khác giữa readdir và stat/unlink — bỏ qua
		}
	}
	return removed
}
