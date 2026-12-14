// Re-run mux_sub → mux_dub trên 1 project DÙNG PROJECT CONFIG thật từ DB
// (khác rerun-dub.ts dùng CODE defaults — cần khi verify project đã materialize).
// Chạy từ repo root:
//   bun .scratch/dub-sync/rerun-mux.ts <projectId>
import * as path from 'node:path'
import { eq } from 'drizzle-orm'

import { db } from '../../src/db'
import { projects } from '../../src/db/schema'
import { getGlobalConfig, resolveProjectConfig, type GlobalConfig } from '../../src/api/config/global-config'
import { muxDubStage } from '../../src/api/pipeline/stages/mux-dub'
import { muxSubStage } from '../../src/api/pipeline/stages/mux-sub'
import { dubFitStage } from '../../src/api/pipeline/stages/dub-fit'
import type { StageContext } from '../../src/api/pipeline/engine'
import type { StageId } from '../../src/api/pipeline/graph'

const projectId = process.argv[2]
if (!projectId) {
	console.error('dùng: bun .scratch/dub-sync/rerun-mux.ts <projectId>')
	process.exit(1)
}

const projectDir = path.join(process.cwd(), '.data', 'projects', projectId)
const [row] = await db.select().from(projects).where(eq(projects.id, projectId))
if (!row) {
	console.error(`project ${projectId} không tồn tại`)
	process.exit(1)
}
const global: GlobalConfig = await getGlobalConfig()
const config = resolveProjectConfig(global, row)

function makeCtx(stageId: StageId): StageContext {
	return {
		projectId,
		stageId,
		projectDir,
		global: structuredClone(global),
		config,
		publishLog: (l) => console.log(`  ${l}`),
		publishProgress: (p) => process.stdout.write(`    progress ${p}%\r`),
		setPhase: async (p) => console.log(`» phase ${p}`),
		setPid: async () => {}
	}
}

console.log(`config: backgroundVolume=${config.backgroundVolume} outputs=${JSON.stringify(config.outputs)}`)
await dubFitStage.run(makeCtx('dub_fit'))
await muxSubStage.run(makeCtx('mux_sub'))
await muxDubStage.run(makeCtx('mux_dub'))
console.log('\nDONE — fit-report + sub.mp4 + dub.mp4 đã regenerate')
process.exit(0)
