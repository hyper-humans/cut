// Stage dub_plan (pipeline-step-spec §4.8 — ticket 07): subtitles.json approved
// + transcript.json (word timestamps) → dub/plan.json. Phase 'plan'. Pure
// compute — thuật toán nằm ở pipeline/dub-plan.ts (test độc lập); executor chỉ
// IO + contract: fail khi input thiếu → HALT + errors/dub_plan.json (engine).
// Điều kiện chạy (subs gate approved + outputs.dub) là việc engine dominance +
// permitsSkip (graph.ts) — executor không tự check.
import { stageError } from '../spawn'
import { readSubtitles, readTranscript, writeDubPlan } from '../artifacts'
import type { StageExecutor, StageContext } from '../engine'
import { planConfigOf, planDubUnits } from '../pure/dub-plan'

export const dubPlanStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		await ctx.setPhase('plan')

		const subtitles = await readSubtitles(ctx.projectId)
		if (!subtitles) {
			throw stageError('plan', 'subtitles.json không đọc được — build_subtitles + subs gate approve trước', {
				stageId: 'dub_plan'
			})
		}
		const transcript = await readTranscript(ctx.projectId)
		if (!transcript) {
			throw stageError('plan', 'transcript.json không đọc được — transcribe phải done trước', {
				stageId: 'dub_plan'
			})
		}

		let plan
		try {
			plan = planDubUnits({
				segments: subtitles.segments,
				cues: subtitles.cues,
				transcriptSegments: transcript.segments,
				config: planConfigOf(ctx.config) // ticket 05 — project config
			})
		} catch (error) {
			throw stageError('plan', error instanceof Error ? error.message : String(error), {
				stageId: 'dub_plan',
				segments: subtitles.segments.length
			})
		}

		await writeDubPlan(ctx.projectId, plan)
	}
}
