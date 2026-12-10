// Composition của module pipeline (ticket 02 §2): export đúng 1 Elysia plugin
// — src/api/index.ts chỉ `.use(pipeline)`. Route files giữ export riêng, `name`
// Elysia (`pipeline-start`, `pipeline-get`, `stage-run`) giữ nguyên — identifier
// nội bộ, không phải behavior.
import { Elysia } from 'elysia'

import { metadataGet } from './metadata'
import { pipelineGet } from './get'
import { pipelineStart } from './start'
import { stageErrorGet } from './stage-error'
import { stageRun } from './stage-run'

export const pipeline = new Elysia({ name: 'pipeline' })
	.use(pipelineStart)
	.use(pipelineGet)
	.use(stageRun)
	.use(stageErrorGet)
	.use(metadataGet)
