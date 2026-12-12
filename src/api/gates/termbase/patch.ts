// PATCH /api/projects/:id/terms (tickets 04/06 — termbase §5.1): edit sau
// approval → version++ MỘT BƯỚC (không per-entry versioning, không duyệt lại
// gate) → invalidation TƯỜNG MINH dùng chung routine re-run v2
// (resetSubtreeAndRun): subtree translate + downstream về pending NGAY LỨC TÍ
// (xoá artifacts/logs/error + event reset) rồi resume ngầm — translate chạy lại
// với terms mới (story 17). Termbase gate GIỮ approved — reset subtree KHÔNG
// chứa stage giữ gate (extract_terms). Lỗi: 404 project; 400 body; 409 chưa
// approve lần nào / gate không ở trạng thái approved.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { validateTermsEntries } from './validate'
import { readTerms, writeTerms } from '../../pipeline/artifacts'
import { resetSubtreeAndRun } from '../../pipeline/engine'
import type { TermsFile } from '../../pipeline/types'

export const termsPatch = new Elysia({ name: 'terms-patch' }).patch(
	'/projects/:id/terms',
	async ({ params, request, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const entries = validateTermsEntries(await readJsonBody(request))
		if (!entries.ok) return status(400, { error: entries.error })

		const existing = await readTerms(params.id)
		if (!existing) {
			return status(409, { error: 'termbase chưa được approve lần nào — approve qua POST /api/projects/:id/gates/termbase/approve' })
		}
		const [row] = await db
			.select({ termbaseGate: projects.termbaseGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		if (row?.termbaseGate !== 'approved') {
			return status(409, { error: 'termbase gate không ở trạng thái approved — không thể edit' })
		}

		const terms: TermsFile = { version: existing.version + 1, entries: entries.value }
		await writeTerms(params.id, terms)
		// Resume ngầm bên trong routine: run active → cascade hiện hữu nhặt các
		// stage pending khi đủ điều kiện (không 409, không mở run thứ hai); idle →
		// mở run (not-found/uploading đã guard ở đầu route — defensive mapping).
		const result = await resetSubtreeAndRun(params.id, 'translate')
		if (!result.ok) {
			if (result.reason === 'not-found') return status(404)
			return status(409, { error: 'project is still uploading' })
		}
		return { version: terms.version, entries: terms.entries, gate: 'approved' }
	}
)
