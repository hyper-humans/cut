// GET /api/projects/:id/translation — view review bản dịch của step translate:
// join transcript + translation per segmentId (thời gian + nguyên văn + literal
// + flags mềm server tính — pattern GET /cues: server tính sẵn, client chỉ
// render). 404: project không tồn tại / translation.json hoặc transcript.json
// chưa có (translate chưa chạy xong).
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { readTranslation, readTranscript } from './artifacts'
import { buildTranslationView } from './pure/translation-view'

export const translationGet = new Elysia({ name: 'translation-get' }).get(
	'/projects/:id/translation',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const translation = await readTranslation(params.id)
		const transcript = await readTranscript(params.id)
		if (!translation || !transcript) {
			return status(404, { error: 'chưa có translation.json — translate chưa chạy xong' })
		}
		return { segments: buildTranslationView(transcript.segments, translation.segments) }
	}
)
