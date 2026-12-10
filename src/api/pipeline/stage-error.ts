// GET /api/projects/:id/stages/:stageId/error — Error log của 1 stage
// (GLOSSARY Error log): { stageError: StageError | null }. Envelope thay vì
// body null trần — Elysia serialize null return thành body rỗng, treaty đọc
// thành "" (không phải null) → envelope giữ typed contract 2 bên trung thực.
// Lỗi: 404 project; 400 stageId lạ — cùng pattern stage-run.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { readStageError } from './artifacts'
import { STAGE_IDS, type StageId } from './graph'

export const stageErrorGet = new Elysia({ name: 'stage-error' }).get(
	'/projects/:id/stages/:stageId/error',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		// stageId lạ → 400 (giá trị sai shape input, như stage-run)
		if (!STAGE_IDS.includes(params.stageId as StageId)) {
			return status(400, { error: `unknown stageId — hợp lệ: ${STAGE_IDS.join(', ')}` })
		}
		return { stageError: await readStageError(params.id, params.stageId as StageId) }
	}
)
