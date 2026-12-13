// Lab re-run dub chain THẬT trên 1 project (dub-rhythm 04 — verify A/B):
// dub_plan → dub_tts (Piper thật) → dub_fit → mux_dub chạy trực tiếp qua
// executors (bypass engine/gates — subtitles đã approved sẵn trong
// subtitles.json). Chạy từ repo root:
//   bun .scratch/dub-rhythm/rerun-dub.ts 08a61737-f1bd-438e-8bf5-a6fcd0cf0d66
import * as path from 'node:path'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig } from '../../src/api/config/global-config'
import { muxDubStage } from '../../src/api/pipeline/stages/mux-dub'
import { dubFitStage } from '../../src/api/pipeline/stages/dub-fit'
import { dubPlanStage } from '../../src/api/pipeline/stages/dub-plan'
import { dubTtsStage } from '../../src/api/pipeline/stages/dub-tts'
import type { StageContext } from '../../src/api/pipeline/engine'
import type { StageId } from '../../src/api/pipeline/graph'

const projectId = process.argv[2]
if (!projectId) {
	console.error('dùng: bun .scratch/dub-rhythm/rerun-dub.ts <projectId>')
	process.exit(1)
}

const projectDir = path.join(process.cwd(), '.data', 'projects', projectId)

function makeCtx(stageId: StageId): StageContext {
	return {
		projectId,
		stageId,
		projectDir,
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
		publishLog: (l) => console.log(`  ${l}`),
		publishProgress: (p) => process.stdout.write(`    progress ${p}%\r`),
		setPhase: async (p) => console.log(`» phase ${p}`),
		setPid: async () => {}
	}
}

await dubPlanStage.run(makeCtx('dub_plan'))
await dubTtsStage.run(makeCtx('dub_tts'))
await dubFitStage.run(makeCtx('dub_fit'))
await muxDubStage.run(makeCtx('mux_dub'))
console.log('\nDONE — dub.mp4 đã regenerate theo dub-rhythm')
