// GET /api/projects/:id/cues (ticket 06 — subs gate §5.2): cue list + flags +
// cps (surface cho review — đúng những gì vi.srt sẽ ra) + state gate. 404:
// project không tồn tại / subtitles.json chưa có (build_subtitles chưa xong).
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { findProjectRow } from '../../shared/project-storage'
import { readSubtitles } from '../../pipeline/artifacts'

export const cuesGet = new Elysia({ name: 'cues-get' }).get(
	'/projects/:id/cues',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db
			.select({ subsGate: projects.subsGate })
			.from(projects)
			.where(eq(projects.id, params.id))
		const subtitles = await readSubtitles(params.id)
		if (!subtitles) {
			return status(404, { error: 'chưa có subtitles.json — build_subtitles chưa chạy xong' })
		}
		return { gate: row?.subsGate ?? null, cues: subtitles.cues }
	}
)
