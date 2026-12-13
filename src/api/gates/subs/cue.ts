// PATCH /api/projects/:id/cues/:cueId (ticket 06 — subs gate §5.2): chỉnh
// CHỈ text — route = HTTP orchestration (guard 404/400, read/write artifacts,
// resolve config + constraints, gọi service, invalidation khi gate approved);
// domain logic (normalize text, re-derive lines/cps, recompute CPS_VIOLATION,
// re-ghép textFinal) ở service cue-edit.ts. vi.srt luôn regenerate (derivation
// luôn đồng bộ với subtitles.json — nguồn burn). Gate approved → invalidation
// TƯỜNG MINH dùng chung routine re-run v2 (resetSubtreeAndRun belowOnly):
// subtree BELOW build_subtitles (cả 2 nhánh fan-out — mux_sub + dub chain) về
// pending EAGER (xoá artifacts/logs + event reset) rồi resume ngầm — build_subtitles
// KHÔNG chạy lại (subtitles.json vừa được route ghi theo edit) và subs gate
// stays approved (subtree không chứa stage giữ gate — story 18). merge/split
// cue/sửa timing → 400 (v1 không cho — provenance sạch).
// Lỗi: 404 project/subtitles/cue; 400 body sai.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { readSubtitles, readTerms, writeSubtitles } from '../../pipeline/artifacts'
import { getGlobalConfig, resolveProjectConfig, subtitleConstraintsFor } from '../../config/global-config'
import { resetSubtreeAndRun } from '../../pipeline/engine'
import { applyCueTextEdit, syncViSrt, validateCueText } from './cue-edit'

export const cuePatch = new Elysia({ name: 'cue-patch' }).patch(
	'/projects/:id/cues/:cueId',
	async ({ params, request, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const body = validateCueText(await readJsonBody(request))
		if (!body.ok) return status(400, { error: body.error })

		const subtitles = await readSubtitles(params.id)
		if (!subtitles) {
			return status(404, { error: 'chưa có subtitles.json — build_subtitles chưa chạy xong' })
		}

		const [row] = await db.select().from(projects).where(eq(projects.id, params.id))
		// Global fetch 1 lần — resolve nhận global làm param (không double-read).
		// Lenient provider: cue edit chỉ cần constraints theo targetLanguage —
		// providerName lạ (entry bị xoá) không chặn sửa text. Ticket 05:
		// constraints từ PROJECT config (materialized lúc tạo), global chỉ còn
		// vai trò credentials cho resolve.
		const global = await getGlobalConfig()
		const config = resolveProjectConfig(global, row, { lenientProvider: true })
		const constraints = subtitleConstraintsFor(config, config.targetLanguage)

		// Term protection (ticket 07c): vi của termbase entries truyền xuống line
		// split — cấm cắt giữa tên riêng/thuật ngữ đa token khi sửa cue. terms
		// thiếu/hỏng parse → [] (không protection, không chặn sửa text).
		const terms = await readTerms(params.id)
		const protectedTerms = terms ? terms.entries.map((e) => e.vi) : []

		const edited = applyCueTextEdit(subtitles, params.cueId, body.text, constraints, protectedTerms)
		if (!edited) return status(404, { error: `không có cue ${params.cueId}` })

		await writeSubtitles(params.id, subtitles)
		await syncViSrt(params.id, subtitles.cues)
		// gate approved → invalidation tường minh: reset fan-out bên dưới rồi
		// resume ngầm (run active → cascade hiện hữu nhặt khi đủ điều kiện, không
		// mở run thứ hai; idle → mở run). Không 409 busy — guard đó là của re-run.
		if (row?.subsGate === 'approved') {
			const result = await resetSubtreeAndRun(params.id, 'build_subtitles', { belowOnly: true })
			if (!result.ok && result.reason === 'not-found') return status(404)
		}
		return { cue: edited.cue, textFinal: edited.textFinal, gate: row?.subsGate ?? null }
	}
)
