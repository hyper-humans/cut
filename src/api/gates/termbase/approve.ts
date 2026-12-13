// POST /api/projects/:id/gates/termbase/approve: body entries ĐÃ SỬA thoải mái
// (thêm/bớt/gộp biến thể/sửa vi) → GHI ĐÈ terms.json = {entries} (một file
// duy nhất — extract_terms ghi, duyệt ghi đè; không version) + gate 'approved'
// + event `gate` + engine evaluate (run active → dispatch translate ngay).
// Lỗi: 404 project; 400 body; 409 gate chưa tới lượt (null) hoặc đã approved
// (edit qua PATCH /terms).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { validateTermsEntries } from './validate'
import { writeTerms } from '../../pipeline/artifacts'
import { queueEvaluateAndDispatch, setGateState } from '../../pipeline/engine'
import type { TermsFile } from '../../pipeline/types'

export const termbaseApprove = new Elysia({ name: 'termbase-approve' }).post(
	'/projects/:id/gates/termbase/approve',
	async ({ params, request, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const entries = validateTermsEntries(await readJsonBody(request))
		if (!entries.ok) return status(400, { error: entries.error })

		const [row] = await db
			.select({ termbaseGate: projects.termbaseGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		if (!row?.termbaseGate) {
			return status(409, { error: 'termbase gate chưa tới lượt — extract_terms chưa done (gate null)' })
		}
		if (row.termbaseGate === 'approved') {
			return status(409, { error: 'termbase gate đã approved — sửa termbase qua PATCH /api/projects/:id/terms' })
		}

		// Ghi đè terms.json TRƯỚC khi mở gate — cascade evaluate thấy state nhất quán
		const terms: TermsFile = { entries: entries.value }
		await writeTerms(params.id, terms)
		await setGateState(params.id, 'termbase', 'approved') // publish event `gate`
		await queueEvaluateAndDispatch(params.id, { resume: true }) // Approve = resume
		return { entries: terms.entries, gate: 'approved' }
	}
)
