// GET /api/projects/:id/terms — đọc terms.json (output extract_terms; duyệt
// gate hay sửa sau đó chỉ ghi đè entries) + state termbase gate cho card
// review. 404: project không tồn tại / artifact chưa có (extract_terms chưa
// chạy xong).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readTerms } from '../../pipeline/artifacts'

export const termsGet = new Elysia({ name: 'terms-get' }).get(
	'/projects/:id/terms',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db
			.select({ termbaseGate: projects.termbaseGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		const terms = await readTerms(params.id)
		if (!terms) {
			return status(404, { error: 'chưa có terms.json — extract_terms chưa chạy xong' })
		}
		return { gate: row?.termbaseGate ?? null, entries: terms.entries }
	}
)
