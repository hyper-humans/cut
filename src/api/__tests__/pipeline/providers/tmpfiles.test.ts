// Tests Tmpfiles upload (fallback cho Litterbox — transcribe phase upload,
// 2026-12 Litterbox 412 "Invalid uploader" block IP datacenter): multipart
// builder đúng form tmpfiles (field `file`), max 100 MB check trước upload,
// contract 2 bước (upload → trang xem → /dl/ link có token) qua mock server
// Bun.serve — không đụng Tmpfiles thật (live verify là việc của ticket comment).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
	MAX_UPLOAD_BYTES,
	TMPFILES_RETENTION_MINUTES,
	buildTmpfilesMultipart,
	ensureUploadSize,
	uploadToTmpfiles
} from '@api/pipeline/providers/tmpfiles'

// ── buildTmpfilesMultipart — đúng form tmpfiles (field `file`) ──────────────

describe('buildTmpfilesMultipart', () => {
	test('multipart/form-data đúng 1 field file (filename + audio/mpeg)', () => {
		const content = new TextEncoder().encode('mp3-bytes')
		const { contentType, body } = buildTmpfilesMultipart('vocal.mp3', content)
		expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
		const boundary = contentType.split('boundary=')[1]
		const text = new TextDecoder().decode(body)
		expect(text).toContain(
			`Content-Disposition: form-data; name="file"; filename="vocal.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`
		)
		// phần nhị phân file nguyên vẹn (không escape/decode)
		expect(text).toContain('mp3-bytes')
		// cấu trúc part: bọc --boundary, kết thúc --boundary--
		expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true)
	})
})

// ── ensureUploadSize — max 100 MB check trước upload ────────────────────────

describe('ensureUploadSize', () => {
	test('≤ 100 MB không throw', () => {
		expect(() => ensureUploadSize(MAX_UPLOAD_BYTES)).not.toThrow()
	})
	test('> 100 MB throw kèm size', () => {
		expect(() => ensureUploadSize(MAX_UPLOAD_BYTES + 1)).toThrow('100 MB')
	})
})

// ── uploadToTmpfiles — contract 2 bước qua mock server ──────────────────────

describe('uploadToTmpfiles', () => {
	let server: Bun.Server<undefined>
	let base = ''

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const { pathname } = new URL(req.url)
				if (pathname === '/api/v1/upload') {
					const form = await req.formData()
					const file = form.get('file')
					if (!(file instanceof File)) return new Response('thiếu field file', { status: 400 })
					return Response.json({ status: 'success', data: { url: `${base}/page/abc` } })
				}
				if (pathname === '/page/abc') {
					return new Response('<a href="https://tmpfiles.org/dl/tok.123/vocal.mp3">dl</a>')
				}
				if (pathname === '/page/khong-link') {
					return new Response('<html><body>trang không có link /dl/</body></html>')
				}
				if (pathname === '/api/v1/loi') return new Response('over capacity', { status: 503 })
				if (pathname === '/api/v1/status-lot') {
					return Response.json({ status: 'error', data: {} })
				}
				return new Response('mock không có route', { status: 404 })
			}
		})
		base = `http://127.0.0.1:${server.port}`
	})

	afterAll(() => server.stop(true))

	test('success: upload → trang xem → trả link /dl/ có token (form nhận đúng field file)', async () => {
		const url = await uploadToTmpfiles({
			fileName: 'vocal.mp3',
			content: new TextEncoder().encode('mp3-bytes'),
			url: `${base}/api/v1/upload`
		})
		expect(url).toBe('https://tmpfiles.org/dl/tok.123/vocal.mp3')
	})

	test('upload HTTP 503 → throw kèm body', async () => {
		const error = await uploadToTmpfiles({
			fileName: 'vocal.mp3',
			content: new TextEncoder().encode('x'),
			url: `${base}/api/v1/loi`
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('503')
		expect((error as Error).message).toContain('over capacity')
	})

	test('response status không phải success → throw kèm body JSON', async () => {
		const error = await uploadToTmpfiles({
			fileName: 'vocal.mp3',
			content: new TextEncoder().encode('x'),
			url: `${base}/api/v1/status-lot`
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('không thành công')
	})

	test('trang xem không chứa link /dl/ → throw', async () => {
		const error = await uploadToTmpfiles({
			fileName: 'vocal.mp3',
			content: new TextEncoder().encode('x'),
			url: `${base}/api/v1/upload`,
			fetchImpl: (async (input: string | URL | Request) => {
				const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
				if (url.endsWith('/page/abc')) return new Response('page bình thường')
				// upload OK nhưng redirect trang xem sang /page/khong-link
				return Response.json({ status: 'success', data: { url: `${base}/page/khong-link` } })
			}) as unknown as typeof fetch
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('/dl/')
	})

	test('quá 100 MB → throw trước khi đốt fetch nào', async () => {
		let fetchCalls = 0
		const error = await uploadToTmpfiles({
			fileName: 'vocal.mp3',
			content: new Uint8Array(MAX_UPLOAD_BYTES + 1),
			url: `${base}/api/v1/upload`,
			fetchImpl: (async () => {
				fetchCalls++
				return new Response('không được gọi', { status: 200 })
			}) as unknown as typeof fetch
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('100 MB')
		expect(fetchCalls).toBe(0)
	})

	test('retention 60 phút — hằng số tài liệu (khác Litterbox 72h)', () => {
		expect(TMPFILES_RETENTION_MINUTES).toBe(60)
	})
})
