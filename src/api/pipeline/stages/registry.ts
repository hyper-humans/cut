// Registry StageExecutor của 11 stage (spec effort §2 module layout). Object
// MUTABLE có chủ ý — test seam: test thay entry để giả lập stage thật mà
// không đụng executor khác; production không bao giờ ghi vào này sau init.
import type { StageExecutor } from '../engine'
import type { StageId } from '../graph'

import { demuxStage } from './demux'
import { separateStage } from './separate'
import { transcribeStage } from './transcribe'
import { extractTermsStage } from './extract-terms'
import { translateStage } from './translate'
import { buildSubtitlesStage } from './build-subtitles'
import { muxSubStage } from './mux-sub'
import { dubPlanStage } from './dub-plan'
import { dubTtsStage } from './dub-tts'
import { dubFitStage } from './dub-fit'
import { muxDubStage } from './mux-dub'

export const STAGE_EXECUTORS: Record<StageId, StageExecutor> = {
	demux: demuxStage,
	separate: separateStage,
	transcribe: transcribeStage,
	extract_terms: extractTermsStage,
	translate: translateStage,
	build_subtitles: buildSubtitlesStage,
	mux_sub: muxSubStage,
	dub_plan: dubPlanStage,
	dub_tts: dubTtsStage,
	dub_fit: dubFitStage,
	mux_dub: muxDubStage
}
