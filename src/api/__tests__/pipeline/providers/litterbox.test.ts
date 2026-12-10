// Tests Litterbox upload (ticket 03 — pipeline-step-spec §4.3 phase upload +
// Phụ lục A): multipart builder đúng form Litterbox (reqtype=fileupload,
// time=72h, fileToUpload), max 1 GB check trước upload, contract qua mock
// server Bun.serve — không đụng Litterbox thật (live verify là việc của
// ticket comment). Không thêm dependency.
import { beforeAll, afterAll, describe, expect, test } from 'bun:test'

import {
	LITTERBOX_TTL,
	MAX_UPLOAD_BYTES,
	buildLitterboxMultipart,
	ensureUploadSize,
	uploadToLitterbox
} from '@api/pipeline/providers/litterbox'

// ── buildLitterboxMultipart — đúng form Litterbox ───────────────────────────

describe('buildLitterboxMultipart', () => {
	test('multipart/form-data đúng 3 field: reqtype=fileupload, time=72h, fileToUpload', () => {
		const content = new TextEncoder().encode('mp3-bytes')
		const { contentType, body } = buildLitterboxMultipart('vocal.mp3', content)
		expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
		const boundary = contentType.split('boundary=')[1]
		const text = new TextDecoder().decode(body)
		// Đúng form Litterbox: reqtype + time + fileToUpload (spec §4.3)
		expect(text).toContain(`Content-Disposition: form-data; name="reqtype"\r\n\r\nfileupload\r\n`)
		expect(text).toContain(`Content-Disposition: form-data; name="time"\r\n\r\n${LITTERBOX_TTL}\r\n`)
		expect(text).toContain(
			`Content-Disposition: form-data; name="fileToUpload"; filename="vocal.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`
		)
		// phần nhị phân file nguyên vẹn (không escape/decode)
		const marker = 'mp3-bytes'
		expect(text).toContain(marker)
		// cấu trúc part: mỗi part bọc bởi --boundary, kết thúc --boundary--
		expect(text).toContain(`--${boundary}\r\n`)
		expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true)
	})

	test('filename lạ (unicode/space) không phá form — content bytes đúng vị trí', () => {
		const content = Uint8Array.from([0, 1, 2, 255, 254, 3])
		const { contentType, body } = buildLitterboxMultipart('nhạc test.mp3', content)
		const text = new TextDecoder('latin1').decode(body) // latin1 giữ byte 1:1
		const boundary = contentType.split('boundary=')[1]
		const marker = new TextDecoder('latin1').decode(content)
		const idx = text.indexOf(marker)
		expect(idx).toBeGreaterThan(0)
		// filename (UTF-8 bytes trong header) xuất hiện trước phần content
		const fileNameLatin1 = new TextDecoder('latin1').decode(new TextEncoder().encode('nhạc test.mp3'))
		expect(text.indexOf(fileNameLatin1)).toBeGreaterThan(0)
		expect(text.indexOf(fileNameLatin1)).toBeLessThan(idx)
		// header block kết thúc trước content
		const headerEnd = text.indexOf('\r\n\r\n', text.indexOf('fileToUpload'))
		expect(headerEnd + 4).toBe(idx)
		expect(boundary.length).toBeGreaterThan(10)
	})
})

// ── ensureUploadSize — max 1 GB check trước upload (Phụ lục A) ──────────────

describe('ensureUploadSize', () => {
	test('≤ 1 GB pass (đúng giới hạn boundary)', () => {
		expect(() => ensureUploadSize(0)).not.toThrow()
		expect(() => ensureUploadSize(MAX_UPLOAD_BYTES)).not.toThrow()
	})
	test('> 1 GB throw với message chứa size + limit', () => {
		const over = MAX_UPLOAD_BYTES + 1
		expect(() => ensureUploadSize(over)).toThrow(/1 GB/)
		try {
			ensureUploadSize(over)
			expect.unreachable()
		} catch (error) {
			expect((error as Error).message).toContain(String(over))
		}
	})
})

// ── uploadToLitterbox — contract qua mock server ────────────────────────────

describe('uploadToLitterbox — mock server', () => {
	let server: Bun.Server<undefined>
	let lastRequest: { contentType: string | null; body: Uint8Array; calls: number } | null = null
	let respond: () => { status: number; body: string } = () => ({ status: 200, body: 'https://litter.catbox.moe/x.mp3' })

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const body = new Uint8Array(await req.arrayBuffer())
				lastRequest = { contentType: req.headers.get('content-type'), body, calls: (lastRequest?.calls ?? 0) + 1 }
				const out = respond()
				return new Response(out.body, { status: out.status })
			}
		})
	})
	afterAll(() => server.stop(true))

	test('POST multipart → URL công khai (response là plain text URL)', async () => {
		respond = () => ({ status: 200, body: 'https://litter.catbox.moe/abc123.mp3' })
		const content = new TextEncoder().encode('audio')
		const url = await uploadToLitterbox({
			fileName: 'vocal.mp3',
			content,
			url: `http://127.0.0.1:${server.port}/resources/internals/api.php`
		})
		expect(url).toBe('https://litter.catbox.moe/abc123.mp3')
		expect(lastRequest?.calls).toBe(1)
		expect(lastRequest?.contentType).toMatch(/^multipart\/form-data; boundary=/)
		const form = new TextDecoder('latin1').decode(lastRequest!.body)
		expect(form).toContain('fileupload')
		expect(form).toContain(LITTERBOX_TTL)
	})

	test('URL trả về được trim whitespace quanh', async () => {
		respond = () => ({ status: 200, body: '  https://litter.catbox.moe/t.mp3\n' })
		const url = await uploadToLitterbox({
			fileName: 'a.mp3',
			content: new Uint8Array(4),
			url: `http://127.0.0.1:${server.port}/`
		})
		expect(url).toBe('https://litter.catbox.moe/t.mp3')
	})

	test('response không phải URL (lỗi Litterbox plain text) → throw kèm response body', async () => {
		respond = () => ({ status: 200, body: 'Cannot upload this file type' })
		const error = await uploadToLitterbox({
			fileName: 'a.mp3',
			content: new Uint8Array(4),
			url: `http://127.0.0.1:${server.port}/`
		}).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toContain('Cannot upload this file type')
	})

	test('HTTP 500 → throw kèm status + body', async () => {
		respond = () => ({ status: 500, body: 'server exploded' })
		const error = await uploadToLitterbox({
			fileName: 'a.mp3',
			content: new Uint8Array(4),
			url: `http://127.0.0.1:${server.port}/`
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('500')
		expect((error as Error).message).toContain('server exploded')
	})

	test('response rỗng → throw (không URL để submit)', async () => {
		respond = () => ({ status: 200, body: '   ' })
		const error = await uploadToLitterbox({
			fileName: 'a.mp3',
			content: new Uint8Array(4),
			url: `http://127.0.0.1:${server.port}/`
		}).catch((e: unknown) => e)
		expect((error as Error).message.toLowerCase()).toContain('rỗng')
	})
})
