// TEST-ONLY (file `.test-helper.ts` — bun test không chạy, production không
// import): stub executor cho tests engine/SSE (ticket 01) — chạy → throw ngay
// với phase 'not-implemented'; engine bắt → stage `failed` + error file,
// chứng minh HALT end-to-end. Mọi stage đã có executor thật.
import type { StageId } from '@api/pipeline/graph'
import type { StageExecutor, StagePhaseError } from '@api/pipeline/engine'

export function notImplementedError(stageId: StageId): StagePhaseError {
	return Object.assign(new Error(`stage ${stageId} chưa được implement (ticket effort pipeline-backend)`), {
		phase: 'not-implemented'
	}) as StagePhaseError
}

export function notImplementedExecutor(stageId: StageId): StageExecutor {
	return {
		run: async () => {
			throw notImplementedError(stageId)
		}
	}
}
