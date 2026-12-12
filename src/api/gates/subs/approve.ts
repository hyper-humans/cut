// POST /api/projects/:id/gates/subs/approve (ticket 06 — subs gate §5.2):
// regenerate vi.srt từ cues approved (gồm text user sửa qua PATCH) + gate
// 'approved' + event `gate` + engine evaluate (run active → dispatch fan-out
// mux_sub ∥ dub chain). Không có reject: đổi style/constraints = PATCH config →
// build_subtitles re-run → gate lại awaiting. Lỗi: 404 project/subtitles.json;
// 409 gate chưa tới lượt (null) hoặc đã approved (edit qua PATCH /cues/:cueId).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readSubtitles } from '../../pipeline/artifacts'
import { queueEvaluateAndDispatch, setGateState } from '../../pipeline/engine'
import { syncViSrt } from './cue-edit'

export const subsGateApprove = new Elysia({ name: 'subs-gate-approve' }).post(
	'/projects/:id/gates/subs/approve',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db
			.select({ subsGate: projects.subsGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		if (!row?.subsGate) {
			return status(409, { error: 'subs gate chưa tới lượt — build_subtitles chưa done (gate null)' })
		}
		if (row.subsGate === 'approved') {
			return status(409, { error: 'subs gate đã approved — sửa text qua PATCH /api/projects/:id/cues/:cueId' })
		}
		const subtitles = await readSubtitles(params.id)
		if (!subtitles) {
			return status(404, { error: 'chưa có subtitles.json — build_subtitles chưa chạy xong' })
		}
		// Regenerate vi.srt TRƯỚC khi mở gate — cascade evaluate thấy derivation
		// nhất quán (mux_sub/mux_dub key tính từ vi.srt)
		await syncViSrt(params.id, subtitles.cues)
		await setGateState(params.id, 'subs', 'approved') // publish event `gate`
		await queueEvaluateAndDispatch(params.id, { resume: true }) // §5.2 Approve = resume
		return { gate: 'approved', cues: subtitles.cues.length }
	}
)
