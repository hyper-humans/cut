// GET /api/projects/:id/terms/candidates (ticket 04 — termbase gate §5.1):
// đọc terms-candidates.json + state gate. 404: project không tồn tại / artifact
// chưa có (extract_terms chưa chạy xong).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readTermsCandidates } from '../../pipeline/artifacts'

export const termsCandidates = new Elysia({ name: 'terms-candidates' }).get(
	'/projects/:id/terms/candidates',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db
			.select({ termbaseGate: projects.termbaseGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		const candidates = await readTermsCandidates(params.id)
		if (!candidates) {
			return status(404, { error: 'chưa có terms-candidates.json — extract_terms chưa chạy xong' })
		}
		return { gate: row?.termbaseGate ?? null, entries: candidates.entries }
	}
)
