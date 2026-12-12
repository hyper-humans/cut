// PATCH /api/projects/:id/cues/:cueId (ticket 06 — subs gate §5.2): chỉnh CHỈ
// text — route = HTTP orchestration (guard 404/400, read/write artifacts,
// resolve config + constraints, gọi service, dispatch engine khi gate
// approved); domain logic (normalize text, re-derive lines/cps, recompute
// CPS_VIOLATION, re-ghép textFinal) ở service cue-edit.ts. vi.srt luôn
// regenerate (derivation luôn đồng bộ với subtitles.json — nguồn burn). Gate
// approved → engine evaluate lại (cache key downstream lệch → re-run).
// merge/split cue/sửa timing → 400 (v1 không cho — provenance sạch).
// Lỗi: 404 project/subtitles/cue; 400 body sai.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { readSubtitles, writeSubtitles } from '../../pipeline/artifacts'
import { getGlobalConfig, resolveProjectConfig, subtitleConstraintsFor } from '../../config/global-config'
import { evaluateAndDispatchAfter } from '../../pipeline/engine'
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

		const edited = applyCueTextEdit(subtitles, params.cueId, body.text, constraints)
		if (!edited) return status(404, { error: `không có cue ${params.cueId}` })

		await writeSubtitles(params.id, subtitles)
		await syncViSrt(params.id, subtitles.cues)
		// gate approved → subtitle edit đổi artifact downstream consume → evaluate
		// + resume (cache key lệch → fan-out re-run ngay, kể cả khi không run active)
		if (row?.subsGate === 'approved') await evaluateAndDispatchAfter(params.id, { resume: true })
		return { cue: edited.cue, textFinal: edited.textFinal, gate: row?.subsGate ?? null }
	}
)
