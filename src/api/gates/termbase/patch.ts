// PATCH /api/projects/:id/terms (ticket 04 — termbase §5.1): edit sau approval
// → version++ MỘT BƯỚC (không per-entry versioning, không duyệt lại gate) →
// engine evaluate — translate + downstream tự re-run theo cache key
// hash(transcript, terms.version, LLM entry) (spec §7). Lỗi: 404 project; 400
// body; 409 chưa approve lần nào / gate không ở trạng thái approved.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readJsonBody } from '../../shared/json'
import { validateTermsEntries } from './validate'
import { readTerms, writeTerms } from '../../pipeline/artifacts'
import { evaluateAndDispatchAfter } from '../../pipeline/engine'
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
		await evaluateAndDispatchAfter(params.id, { resume: true }) // key translate lệch → re-run ("tự re-run" §5.1)
		return { version: terms.version, entries: terms.entries, gate: 'approved' }
	}
)
