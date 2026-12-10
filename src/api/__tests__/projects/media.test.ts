import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { media } from '@api/projects/media'
import { projectDirPath } from '@api/shared/project-storage'

// Seam đã duyệt (ticket 04): HTTP qua media.handle(new Request(...)) — instance
// Elysia riêng không prefix, mount cạnh api trong src/index.ts (UI load bằng
// <img src> trực tiếp, không qua Eden). PROJECTS_DIR trỏ sang temp dir; route
// /media chỉ đụng disk + guard (không DB) nên không có row nào cần cleanup.
let projectsDir = ''

beforeAll(async () => {
	projectsDir = await mkdtemp(path.join('/tmp', 'hypercut-media-'))
	process.env.PROJECTS_DIR = projectsDir
})

afterAll(async () => {
	delete process.env.PROJECTS_DIR
	await rm(projectsDir, { recursive: true, force: true })
})

// Project dir giả + 1 file bytes xác định (pattern theo index byte — nguồn truth
// độc lập để assert nội dung trả về đúng ĐOÁN byte)
async function seedProjectFile(id: string, file: string): Promise<Buffer<ArrayBuffer>> {
	const bytes = Buffer.alloc(128)
	for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 256
	const abs = path.join(projectDirPath(id), file)
	await mkdir(path.dirname(abs), { recursive: true }) // recursive — artifact lồng (dub/plan.json)
	await writeFile(abs, bytes)
	return bytes
}

// GET /media/projects/:id/* — bytes cho UI (spec: guard từng segment, Content-Type
// map, Cache-Control private no-cache + ETag — artifact có thể bị re-run ghi đè,
// browser revalidate 304 khi file chưa đổi; wildcard cho artifact lồng dub/…)
describe('GET /media/projects/:id/*', () => {
	test('file có trên disk → 200 + Content-Type image/jpeg + Cache-Control private no-cache + ETag + bytes khớp', async () => {
		const id = randomUUID()
		const bytes = await seedProjectFile(id, 'thumbnail.jpg')

		const res = await media.handle(new Request(`http://localhost/media/projects/${id}/thumbnail.jpg`))

		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('image/jpeg')
		expect(res.headers.get('Cache-Control')).toBe('private, no-cache')
		expect(res.headers.get('ETag')).toMatch(/^"\d+-\d+(\.\d+)?"$/)
		expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes)
	})

	test('If-None-Match khớp ETag → 304 (revalidate rẻ — bytes cache client vẫn dùng được)', async () => {
		const id = randomUUID()
		await seedProjectFile(id, 'terms-candidates.json')
		const first = await media.handle(new Request(`http://localhost/media/projects/${id}/terms-candidates.json`))
		const etag = first.headers.get('ETag')!

		const cached = await media.handle(
			new Request(`http://localhost/media/projects/${id}/terms-candidates.json`, {
				headers: { 'if-none-match': etag }
			})
		)
		expect(cached.status).toBe(304)
		expect(cached.headers.get('ETag')).toBe(etag)
	})

	test('re-run ghi đè file → ETag đổi → If-None-Match cũ nhận 200 bản mới (không stale)', async () => {
		const id = randomUUID()
		const abs = path.join(projectDirPath(id), 'terms-candidates.json')
		await mkdir(path.dirname(abs), { recursive: true })
		await writeFile(abs, '{"entries": []}')
		const first = await media.handle(new Request(`http://localhost/media/projects/${id}/terms-candidates.json`))
		const oldEtag = first.headers.get('ETag')!
		expect(JSON.parse(await first.text()).entries).toEqual([])

		// MTIME nhả cùng giây vẫn phải lệch ETag: thêm bytes đổi size — mô phỏng
		// re-run ghi đè content khác
		await writeFile(abs, '{"entries": [{"word": "乌鸦", "vi": "Ô Nha"}]}')
		const second = await media.handle(
			new Request(`http://localhost/media/projects/${id}/terms-candidates.json`, {
				headers: { 'if-none-match': oldEtag }
			})
		)
		expect(second.status).toBe(200)
		expect(second.headers.get('ETag')).not.toBe(oldEtag)
		expect(JSON.parse(await second.text()).entries).toHaveLength(1)
	})

	test('extension mp4 → Content-Type video/mp4', async () => {
		const id = randomUUID()
		await seedProjectFile(id, 'input.mp4')

		const res = await media.handle(new Request(`http://localhost/media/projects/${id}/input.mp4`))

		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('video/mp4')
	})

	test('extension lạ → Content-Type application/octet-stream (mặc định)', async () => {
		const id = randomUUID()
		await seedProjectFile(id, 'notes.txt')

		const res = await media.handle(new Request(`http://localhost/media/projects/${id}/notes.txt`))

		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('application/octet-stream')
	})

	test('extension wav/json/srt → Content-Type preview (audio/wav, application/json, text/plain)', async () => {
		const id = randomUUID()
		for (const [file, type] of [
			['original.wav', 'audio/wav'],
			['metadata.json', 'application/json'],
			['vi.srt', 'text/plain; charset=utf-8']
		] as const) {
			await seedProjectFile(id, file)
			const res = await media.handle(new Request(`http://localhost/media/projects/${id}/${file}`))
			expect(res.status).toBe(200)
			expect(res.headers.get('Content-Type')).toBe(type)
		}
	})

	test('path lồng dub/plan.json → 200 — wildcard cho artifact lồng layout §1', async () => {
		const id = randomUUID()
		const bytes = await seedProjectFile(id, path.join('dub', 'plan.json'))

		const res = await media.handle(new Request(`http://localhost/media/projects/${id}/dub/plan.json`))

		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('application/json')
		expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes)
	})

	test('file không tồn tại → 404 (dir có thật nhưng thiếu file)', async () => {
		const id = randomUUID()
		await mkdir(projectDirPath(id), { recursive: true })

		const res = await media.handle(
			new Request(`http://localhost/media/projects/${id}/thumbnail.jpg`)
		)

		expect(res.status).toBe(404)
	})

	test(':id không phải uuid → 404 (kể cả khi path khớp tồn tại trên disk — id là uuid buộc chặt)', async () => {
		// Decoy: file đúng vị trí mà id lạ sẽ resolve tới — guard thiếu chắc chắn 200
		const bytes = await seedProjectFile('not-a-uuid', 'thumbnail.jpg')

		const res = await media.handle(
			new Request('http://localhost/media/projects/not-a-uuid/thumbnail.jpg')
		)

		expect(res.status).toBe(404)
		expect(await res.text()).toBe('') // không echo path
		expect(bytes.length).toBe(128) // decoy chỉ để bắt guard, bytes không quan trọng
	})

	test(':file chứa ..%2F (decode thành ../) → 404, không serve file thoát ra ngoài project dir', async () => {
		const id = randomUUID()
		await mkdir(projectDirPath(id), { recursive: true })
		// Decoy NGAY target traversal (PROJECTS_DIR/<id>/../escape.jpg) — thiếu guard
		// chắc chắn serve decoy này thay vì 404
		await writeFile(path.join(projectsDir, 'escape.jpg'), Buffer.from('escaped'))

		const res = await media.handle(
			new Request(`http://localhost/media/projects/${id}/..%2Fescape.jpg`)
		)

		expect(res.status).toBe(404)
		expect(await res.text()).toBe('') // không echo path
	})

	test(':file chứa .. (single segment, regex vẫn khớp) → 404 — check .. phải tự chặn', async () => {
		const id = randomUUID()
		// Decoy đúng chỗ handler sẽ resolve nếu thiếu check '..' — thiếu chắc chắn 200
		const bytes = await seedProjectFile(id, 'a..b.jpg')

		const res = await media.handle(new Request(`http://localhost/media/projects/${id}/a..b.jpg`))

		expect(res.status).toBe(404)
		expect(await res.text()).toBe('') // không echo path
		expect(bytes.length).toBe(128)
	})

	test('path lồng chứa .. (decode dub/../escape.jpg) → 404 — segment `..` rơi khỏi guard từng segment', async () => {
		const id = randomUUID()
		await mkdir(projectDirPath(id), { recursive: true })
		// Decoy NGAY target traversal sẽ resolve tới nếu thiếu guard
		// (PROJECTS_DIR/<id>/escape.jpg) — thiếu chắc chắn serve decoy thay vì 404
		await writeFile(path.join(projectDirPath(id), 'escape.jpg'), Buffer.from('escaped'))

		const res = await media.handle(
			new Request(`http://localhost/media/projects/${id}/dub/..%2Fescape.jpg`)
		)

		expect(res.status).toBe(404)
		expect(await res.text()).toBe('') // không echo path
	})
})
