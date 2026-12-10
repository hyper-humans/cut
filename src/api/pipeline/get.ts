// GET /api/projects/:id/pipeline — snapshot JSON: same shape event `snapshot`
// + cacheKey + updatedAt per stage (spec effort §9). 404 không có project.
import { Elysia } from 'elysia'

import { findProjectRow } from '../shared/project-storage'
import { buildPipelineDetail } from './engine'

export const pipelineGet = new Elysia({ name: 'pipeline-get' }).get(
	'/projects/:id/pipeline',
	async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		return buildPipelineDetail(params.id)
	}
)
