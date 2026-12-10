// POST /api/projects/:id/gates/termbase/approve (ticket 04 — termbase gate
// §5.1): body entries ĐÃ SỬA thoải mái (thêm/bớt/gộp biến thể/sửa vi) → ghi
// terms.json = {version: 1, entries} + gate 'approved' + event `gate` + engine
// evaluate (run active → dispatch translate ngay). Lỗi: 404 project; 400 body;
// 409 gate chưa tới lượt (null) hoặc đã approved (edit qua PATCH /terms).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { validateTermsEntries } from './validate'
import { writeTerms } from '../../pipeline/artifacts'
import { evaluateAndDispatchAfter, setGateState } from '../../pipeline/engine'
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

		// Ghi terms.json TRƯỚC khi mở gate — cascade evaluate thấy state nhất quán
		// (translate key tính từ terms.version)
		const terms: TermsFile = { version: 1, entries: entries.value }
		await writeTerms(params.id, terms)
		await setGateState(params.id, 'termbase', 'approved') // publish event `gate`
		await evaluateAndDispatchAfter(params.id, { resume: true }) // §5.2 Approve = resume
		return { version: terms.version, entries: terms.entries, gate: 'approved' }
	}
)
