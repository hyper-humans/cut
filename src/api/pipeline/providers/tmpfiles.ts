// Tmpfiles upload — FALLBACK cho Litterbox trong transcribe (phase upload):
// Litterbox/catbox 412 "Invalid uploader" chặn upload từ IP datacenter/VPN
// (2026-12 — probe thật), 0x0.st đóng upload, temp.sh 500 → tmpfiles.org là
// host tạm còn nhận upload. Contract khác Litterbox: POST multipart (field
// `file`) → JSON {status:'success', data:{url:<trang xem>}}; URL tải trực tiếp
// có token ký CHỈ xuất hiện trong HTML trang xem (`/dl/<token>/…`) → fetch
// trang xem + cắt link. Retention ~60 phút (Litterbox 72h) — đủ cửa sổ submit
// + poll ASR thực tế; hết hạn giữa chừng → poll lỗi terminal, re-run là việc
// tự nhiên. Max 100 MB (nhỏ hơn Litterbox 1 GB — encode mp3 4h ≈ 240 MB chỉ
// đi được đường Litterbox chính). Pure fetch — không dependency.
//
// Multipart builder hand-rolled như litterbox.ts (không FormData) — bytes
// deterministic, test assert được exact form.

// ── Hằng số ─────────────────────────────────────────────────────────────────

export const TMPFILES_URL = 'https://tmpfiles.org/api/v1/upload'
export const TMPFILES_RETENTION_MINUTES = 60
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024 // 100 MB — giới hạn tmpfiles

// ── Multipart builder ───────────────────────────────────────────────────────

interface MultipartBody {
	contentType: string
	body: Uint8Array
}

export function buildTmpfilesMultipart(fileName: string, content: Uint8Array): MultipartBody {
	const boundary = `hypercut-${crypto.randomUUID().replaceAll('-', '')}`
	const head = new TextEncoder().encode(
		`--${boundary}\r\n` +
			`Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
			`Content-Type: audio/mpeg\r\n\r\n`
	)
	const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
	const body = new Uint8Array(head.length + content.length + tail.length)
	body.set(head, 0)
	body.set(content, head.length)
	body.set(tail, head.length + content.length)
	return { contentType: `multipart/form-data; boundary=${boundary}`, body }
}

// ── Size gate — check TRƯỚC upload (như litterbox.ts) ───────────────────────

export function ensureUploadSize(sizeBytes: number): void {
	if (sizeBytes > MAX_UPLOAD_BYTES) {
		throw new Error(
			`file vượt giới hạn Tmpfiles 100 MB — size ${sizeBytes} bytes (fallback chỉ cho file nhỏ; Litterbox là đường chính)`
		)
	}
}

// ── Upload 2 bước: POST file → trang xem → cắt link /dl/ có token ───────────

interface UploadResponse {
	status?: unknown
	data?: { url?: unknown }
}

export interface UploadToTmpfilesOptions {
	fileName: string
	content: Uint8Array
	// Override cho test (mock server Bun.serve) — default endpoint thật
	url?: string
	fetchImpl?: typeof fetch
}

// Trả về URL tải TRỰC TIẾP (https://tmpfiles.org/dl/<token>/…) — DashScope
// fetch được bytes; URL trang xem thì không (HTML). Bất kỳ bước nào hỏng →
// throw với ngữ cảnh bước đó.
export async function uploadToTmpfiles(opts: UploadToTmpfilesOptions): Promise<string> {
	ensureUploadSize(opts.content.length)
	const fetchImpl = opts.fetchImpl ?? fetch
	const { contentType, body } = buildTmpfilesMultipart(opts.fileName, opts.content)

	// Bước 1 — upload
	let response: Response
	try {
		response = await fetchImpl(opts.url ?? TMPFILES_URL, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body: body as unknown as BodyInit
		})
	} catch (error) {
		throw new Error(`Tmpfiles network lỗi: ${error instanceof Error ? error.message : String(error)}`)
	}
	const raw = (await response.text().catch(() => '')).trim()
	if (!response.ok) {
		throw new Error(`Tmpfiles HTTP ${response.status}${raw ? ` — ${raw.slice(0, 200)}` : ''}`)
	}
	let data: UploadResponse
	try {
		data = JSON.parse(raw) as UploadResponse
	} catch {
		throw new Error(`Tmpfiles response không phải JSON — ${raw.slice(0, 200)}`)
	}
	if (data.status !== 'success' || typeof data.data?.url !== 'string') {
		throw new Error(`Tmpfiles upload không thành công — ${raw.slice(0, 200)}`)
	}
	const viewUrl = data.data.url

	// Bước 2 — trang xem chứa link /dl/ có token ký (direct URL thật)
	let page: Response
	try {
		page = await fetchImpl(viewUrl)
	} catch (error) {
		throw new Error(
			`Tmpfiles fetch trang xem lỗi: ${error instanceof Error ? error.message : String(error)}`
		)
	}
	const html = (await page.text().catch(() => '')).trim()
	const match = html.match(/https:\/\/tmpfiles\.org\/dl\/[^"'\s<>\\]+/)
	if (!match) {
		throw new Error(`Tmpfiles trang xem không chứa link /dl/ — ${html.slice(0, 200)}`)
	}
	return match[0]
}
