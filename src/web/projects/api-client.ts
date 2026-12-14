// API calls module projects — functions + derived types. Instance treaty duy
// nhất nằm ở ../shared/api-client (decision ticket 03). XHR duy nhất
// createProjectUpload ở dưới không đi qua client (conventions exemption:
// upload progress).
import { client } from '../shared/api-client'

// Derive type từ treaty response thay type hand-mirrored (pattern
// files/api-client). createdAt là Date: treaty tự parse ISO string ngược
// thành Date lúc runtime (reviver trong @elysiajs/eden) — type khớp runtime.
type ProjectsGet = NonNullable<Awaited<ReturnType<typeof client.api.projects.get>>['data']>
export type ProjectItem = ProjectsGet[number]

// GET /api/projects — order createdAt desc (server), không pagination.
export async function listProjects(): Promise<ProjectItem[]> {
	const { data, error } = await client.api.projects.get()
	if (error) throw new Error('list projects thất bại')
	return data ?? []
}

// DELETE /api/projects/:id — UI phải confirm trước khi gọi (spec, 1 click).
// 404 (row vừa mất giữa chừng) coi như xoá thành công cho UI: đích đến là list
// không còn row.
export async function deleteProject(id: string): Promise<'ok' | 'error'> {
	const { status } = await client.api.projects({ id }).delete()
	return status === 204 || status === 404 ? 'ok' : 'error'
}

// POST /api/projects/:id/thumbnail — body là jpeg bytes NHỊ PHÂN (server
// `parse: 'none'` đọc thẳng request). ĐÃ PROBE (eden 1.4.x treaty2): đặt
// ArrayBuffer ở first arg bị JSON.stringify thành "{}" (2 byte `123,125`) —
// hỏng im lặng; raw bytes phải đi qua options `fetch.body` (typed public
// `Omit<RequestInit, 'headers' | 'method'>`) — vẫn là lệnh gọi treaty (path +
// status type-safe), không phải raw fetch string. Trả boolean: fail thumbnail
// không bao giờ được làm fail việc tạo project (spec).
export async function uploadThumbnail(id: string, bytes: ArrayBuffer): Promise<boolean> {
	try {
		const { status } = await client.api.projects({ id }).thumbnail.post(undefined, {
			fetch: { body: bytes },
			headers: { 'content-type': 'image/jpeg' }
		})
		return status === 204
	} catch {
		return false
	}
}

// ── Pipeline + artifact endpoints (ticket pipeline-ui 04) — derive type từ
// treaty như trên; 404 "chưa tới lượt/chưa chạy" trả null cho UI tự render
// empty state thay vì throw. ─────────────────────────────────────────────────

// GET /api/projects/:id/pipeline — snapshot + updatedAt per stage (v2: không
// còn cacheKey — pipeline-run-controls 02).
export async function getPipeline(id: string) {
	const { data, error } = await client.api.projects({ id }).pipeline.get()
	if (error || !data) throw new Error('Không tải được pipeline — thử lại sau')
	return data
}
export type PipelineDetail = Awaited<ReturnType<typeof getPipeline>>
export type PipelineStage = PipelineDetail['stages'][number]

// GET /api/projects/:id/metadata — MetadataFile (duration/resolution cho
// header); 404 khi demux chưa chạy → null.
export async function getMetadata(id: string) {
	const { data } = await client.api.projects({ id }).metadata.get()
	return data ?? null
}
export type ProjectMetadata = NonNullable<Awaited<ReturnType<typeof getMetadata>>>

// GET /api/projects/:id/stages/:stageId/error — envelope { stageError }
// (backend ticket 02: Elysia không serialize null body trần); chưa fail → null.
export async function getStageError(id: string, stageId: string) {
	const { data } = await client.api.projects({ id }).stages({ stageId }).error.get()
	const stageError = data?.stageError ?? null
	// Treaty revive MỌI ISO string thành Date lúc runtime (schema-less reviver —
	// như createdAt ở trên, dù type vẫn nói string) — failedAt về lại string:
	// render thẳng object Date làm React crash "Objects are not valid as a
	// React child" khi mở Error log của stage failed.
	if (stageError) stageError.failedAt = new Date(stageError.failedAt).toISOString()
	return stageError
}
export type StageErrorFile = NonNullable<Awaited<ReturnType<typeof getStageError>>>

// POST /api/projects/:id/stages/:stageId/run — re-run v2 (pipeline-run-controls
// 02/03): 409 khi BẤT KỶ stage đang running (body liệt kê danh sách) hoặc
// project đang uploading. Conflict trả kèm message gốc 409 để banner UI nêu rõ
// step nào đang chạy; ok → server reset EAGER subtree + 1 event `reset`.
export type RerunResult =
	| { result: 'ok' }
	| { result: 'conflict'; message: string | null }
	| { result: 'error' }

export async function rerunStage(id: string, stageId: string): Promise<RerunResult> {
	const { status, error } = await client.api.projects({ id }).stages({ stageId }).run.post()
	if (status === 200) return { result: 'ok' }
	if (status === 409) {
		// Body 409: { error: 'stages currently running: …' } — treaty bọc body
		// non-2xx trong { status, value } nên đọc qua `value.error` (cast nhỏ tại
		// biên này; verify probe treaty trực tiếp)
		const message = (error as { value?: { error?: string } } | null)?.value?.error ?? null
		return { result: 'conflict', message }
	}
	return { result: 'error' }
}

// POST /api/projects/:id/stages/:stageId/stop — Stop 1 stage đang chạy (409 khi
// stage không running — nút chỉ render trên card running nên hiếm khi gặp).
export async function stopStage(id: string, stageId: string): Promise<'ok' | 'conflict' | 'error'> {
	const { status } = await client.api.projects({ id }).stages({ stageId }).stop.post()
	return status === 200 ? 'ok' : status === 409 ? 'conflict' : 'error'
}

// POST /api/projects/:id/pipeline/stop-all — dừng MỌI stage đang running; không
// có gì chạy → no-op vô hại (200) nên không có nhánh conflict.
export async function stopAllStages(id: string): Promise<'ok' | 'error'> {
	const { status } = await client.api.projects({ id }).pipeline['stop-all'].post()
	return status === 200 ? 'ok' : 'error'
}

// GET /api/projects/:id/terms — terms + state gate (404 khi extract_terms chưa
// xong → null). Một file terms.json duy nhất: extract_terms ghi, duyệt/sửa chỉ
// ghi đè entries.
export async function getTerms(id: string) {
	const { data } = await client.api.projects({ id }).terms.get()
	return data ?? null
}
export type TermsResponse = NonNullable<Awaited<ReturnType<typeof getTerms>>>
export type TermEntry = TermsResponse['entries'][number]

// POST /api/projects/:id/gates/termbase/approve — entries ĐÃ SỬA của user
// (sửa vi/thêm/bớt ngay trong bảng trước khi duyệt) → server ghi đè terms.json;
// 409 gate chưa tới lượt/đã duyệt.
export async function approveTermbase(id: string, entries: TermEntry[]): Promise<'ok' | 'conflict' | 'error'> {
	const { status } = await client.api.projects({ id }).gates.termbase.approve.post({ entries })
	return status === 200 ? 'ok' : status === 409 ? 'conflict' : 'error'
}

// PATCH /api/projects/:id/terms — sửa terms SAU approval (ghi đè entries,
// translate + downstream reset về pending rồi tự chạy lại); 409 gate chưa
// approved. Trước approval sửa trong bảng review rồi bấm Duyệt.
export async function patchTerms(id: string, entries: TermEntry[]): Promise<'ok' | 'conflict' | 'error'> {
	const { status } = await client.api.projects({ id }).terms.patch({ entries })
	return status === 200 ? 'ok' : status === 409 ? 'conflict' : 'error'
}

// GET /api/projects/:id/cues — cue list + cps + flags cho subs gate; 404 → null.
export async function getCues(id: string) {
	const { data } = await client.api.projects({ id }).cues.get()
	return data ?? null
}
export type CuesResponse = NonNullable<Awaited<ReturnType<typeof getCues>>>
export type CueView = CuesResponse['cues'][number]

// GET /api/projects/:id/translation — view review bản dịch: join transcript +
// translation per segment (thời gian + nguyên văn + literal + flags mềm server
// tính); 404 khi translate chưa chạy xong → null.
export async function getTranslation(id: string) {
	const { data } = await client.api.projects({ id }).translation.get()
	return data ?? null
}
export type TranslationResponse = NonNullable<Awaited<ReturnType<typeof getTranslation>>>
export type TranslationViewSegment = TranslationResponse['segments'][number]

// POST /api/projects/:id/gates/subs/approve — không body (regen vi.srt
// server-side); 409 cùng nghĩa termbase.
export async function approveSubs(id: string): Promise<'ok' | 'conflict' | 'error'> {
	const { status } = await client.api.projects({ id }).gates.subs.approve.post()
	return status === 200 ? 'ok' : status === 409 ? 'conflict' : 'error'
}

// GET /api/projects/:id/config — resolved (nullable → default global).
export async function getProjectConfig(id: string) {
	const { data, error } = await client.api.projects({ id }).config.get()
	if (error || !data) throw new Error('Không tải được project config — thử lại sau')
	return data
}
export type ProjectConfig = Awaited<ReturnType<typeof getProjectConfig>>

// PATCH /api/projects/:id/config — outputs toggles + lựa chọn provider/model/
// ASR/voice (global-config reshape). Server validate existence (providerName/
// asrProviderName/modelName phải tồn tại trong global) → merge + evaluate lại
// (UI phản ánh qua SSE). Lỗi 400 cần message server → trả {ok, message?}.
export type ProjectConfigPatch = {
	outputs?: { subtitles?: boolean; dub?: boolean }
	providerName?: string | null
	modelName?: string | null
	asrProviderName?: string | null
	voice?: string | null
}

export async function patchProjectConfig(
	id: string,
	patch: ProjectConfigPatch
): Promise<{ ok: true } | { ok: false; message: string }> {
	const { status, error } = await client.api.projects({ id }).config.patch(patch)
	if (status === 200) return { ok: true }
	const message = (error as { value?: { error?: string } } | null)?.value?.error
	return { ok: false, message: message ?? 'Đổi config thất bại — thử lại sau.' }
}

// ── POST /api/projects — XHR duy nhất (conventions exemption: upload progress) ──

export type UploadProgress = { loaded: number; total: number }

export type CreateProjectResult = { ok: true; id: string } | { ok: false; message: string }

export type ReviewFlags = { extractTerms: boolean; buildSubtitles: boolean }

// POST create qua XHR với `upload.onprogress` (fetch không có upload progress).
// Headers theo spec: X-File-Name URI-encoded (required), X-Project-Name khi
// điền — CŨNG URI-encoded vì header là ByteString: code unit ≥ 256 (tiếng Việt
// có dấu) không đi qua wire được, WebIDL biến thành '?' hỏng tên im lặng;
// server decode ngược. Trim; whitespace-only coi như không điền (server cũng
// trim). Content-Type = file.type (Content-Length XHR tự set cho File body).
// X-Review-* flags luôn gửi ('1'/'0') — server không nhận được header thì lấy
// default true (phải duyệt). resolve thay reject: mọi path lỗi đều là state UI
// hiển thị được, không cần try/catch ở caller.
export function createProjectUpload(
	file: File,
	name: string | null,
	review: ReviewFlags,
	onProgress: (progress: UploadProgress) => void
): Promise<CreateProjectResult> {
	return new Promise((resolve) => {
		const xhr = new XMLHttpRequest()
		xhr.open('POST', '/api/projects')
		xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name))
		if (name) xhr.setRequestHeader('X-Project-Name', encodeURIComponent(name.trim()))
		xhr.setRequestHeader('X-Review-Extract-Terms', review.extractTerms ? '1' : '0')
		xhr.setRequestHeader('X-Review-Build-Subtitles', review.buildSubtitles ? '1' : '0')
		xhr.setRequestHeader('Content-Type', file.type)
		xhr.upload.onprogress = (event) => {
			if (event.lengthComputable) onProgress({ loaded: event.loaded, total: event.total })
		}
		xhr.onerror = () => resolve({ ok: false, message: 'Lỗi mạng — không tải được video lên server' })
		xhr.onload = () => {
			// 201 + { id } — client cần id để POST thumbnail (spec)
			if (xhr.status === 201) {
				try {
					const body = JSON.parse(xhr.responseText) as { id?: string }
					if (body?.id) resolve({ ok: true, id: body.id })
					else resolve({ ok: false, message: 'Phản hồi không hợp lệ từ server' })
				} catch {
					resolve({ ok: false, message: 'Phản hồi không hợp lệ từ server' })
				}
				return
			}
			// Lỗi có chủ đích của API (400/411/413/415/500) — kèm message server
			// nếu có (error string, không echo path/connection)
			let detail = ''
			try {
				const body = JSON.parse(xhr.responseText) as { error?: string }
				if (body.error) detail = ` — ${body.error}`
			} catch {
				// body không phải JSON — chỉ hiện status
			}
			resolve({ ok: false, message: `Tạo dự án thất bại (HTTP ${xhr.status})${detail}` })
		}
		xhr.send(file)
	})
}
