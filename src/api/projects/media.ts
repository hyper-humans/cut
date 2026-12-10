// GET /media/projects/:id/* — bytes cho UI (spec: GET /media/projects/:id/:file;
// wildcard mở cho artifact lồng layout §1 — dub/plan.json, dub/tts/manifest.json…
// — UI preview/download artifact trong stage detail card). Instance Elysia RIÊNG
// không prefix: app /api có prefix global nên route /media không nhét vào được;
// mount cạnh api trong src/index.ts. Không nằm trong type App — UI load bằng
// <img src> trực tiếp, không qua Eden.
import * as path from 'node:path'
import { Elysia } from 'elysia'

import { projectDirPath } from '../shared/project-storage'
import { isUuid, uuidNotFound } from '../shared/uuid-shape'

// Content-Type theo extension (spec) — mặc định application/octet-stream.
// wav/json/srt thêm cho preview artifact (browser <audio>/fetch đọc đúng kiểu).
const CONTENT_TYPES: Record<string, string> = {
	jpg: 'image/jpeg',
	png: 'image/png',
	mp4: 'video/mp4',
	mkv: 'video/x-matroska',
	mov: 'video/quicktime',
	webm: 'video/webm',
	wav: 'audio/wav',
	json: 'application/json',
	srt: 'text/plain; charset=utf-8',
	vtt: 'text/vtt'
}

// Guard TỪNG SEGMENT của path (spec): chỉ nhận ký tự an toàn (không `/`, không
// `%` — percent-encoded `..%2F` decode thành `../` cũng rơi khỏi set) VÀ không
// chứa `..` (regex đơn lẻ vẫn khớp `a..b.jpg` — check này chặn đúp cho trường
// hợp regex nới lỏng sau). Wildcard tách theo `/` trước khi check — traversal
// (`dub/../escape.jpg`) vẫn bị chặn vì segment `..` rơi khỏi guard. Vi phạm →
// 404, không echo path.
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isSafeFilename(file: string): boolean {
	return FILENAME_RE.test(file) && !file.includes('..')
}

export const media = new Elysia({ name: 'media' }).get(
	'/media/projects/:id/*',
	async ({ params, request }) => {
		// Guard (spec): :id phải là uuid hợp lệ; từng segment path khớp pattern +
		// không chứa '..' — vi phạm coi như không tồn tại, chặn trước khi path join
		// đụng disk
		const segments = params['*'].split('/')
		if (!isUuid(params.id) || !segments.every(isSafeFilename)) return uuidNotFound()

		const file = Bun.file(path.join(projectDirPath(params.id), ...segments))
		// File/dir không tồn tại → 404 (exists() là stat rẻ, không đọc file)
		if (!(await file.exists())) return uuidNotFound()

		// Artifact CÓ THỂ bị re-run ghi đè (terms-candidates.json, sub.mp4…) —
		// KHÔNG gửi immutable/max-age dài: browser giữ bản đầu tiên vĩnh viễn,
		// preview/<video> hiện nội dung stale dù disk đã đổi. no-cache + ETag
		// (mtime+size): file chưa đổi → 304 (bytes cache vẫn dùng được), re-run
		// ghi đè → ETag lệch → 200 bản mới.
		const ext = path.extname(params['*']).slice(1)
		const stats = await file.stat()
		const etag = `"${stats.size}-${stats.mtimeMs}"`
		const headers = {
			'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
			'Cache-Control': 'private, no-cache',
			ETag: etag
		}
		if (request.headers.get('if-none-match') === etag) {
			return new Response(null, { status: 304, headers })
		}

		// v1 không Range (chưa có playback) — chỗ cắm Range handler tự viết sau (hướng như files-content: Bun.file().slice().stream()).
		return new Response(file, { status: 200, headers })
	}
)
