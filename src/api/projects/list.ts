// List projects (spec: GET /api/projects) — order createdAt desc, không
// pagination; select chọn cột để không leak ownerId (lỗ cắm auth, v1 luôn null,
// vô nghĩa với client). Mỗi row kèm `pipeline` summary đủ cho badge
// (ticket pipeline-ui 02 §4 — routes được import core mọi module, §3).
import { desc } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { projects } from '../../db/schema'
import { summarizePipelines } from '../pipeline/summary'

// Response đủ cột trừ ownerId (spec: GET /api/projects)
const projectColumns = {
	id: projects.id,
	name: projects.name,
	status: projects.status,
	createdAt: projects.createdAt
}

export const projectsList = new Elysia({ name: 'projects-list' }).get('/projects', async () => {
	const rows = await db.select(projectColumns).from(projects).orderBy(desc(projects.createdAt))
	const summaries = await summarizePipelines(rows.map((r) => r.id))

	return rows.map((r) => ({ ...r, pipeline: summaries.get(r.id)! }))
})
