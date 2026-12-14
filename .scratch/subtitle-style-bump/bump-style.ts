// Bump subtitles.style của 1 project ĐÃ materialize (ticket 05) — global
// default mới không chảy vào row cũ nên sửa thẳng row. Reversible: giá trị cũ
// in ra trước khi ghi. Chạy từ repo root:
//   bun .scratch/subtitle-style-bump/bump-style.ts <projectId> [fontSize=17] [marginV=4]
import { eq } from 'drizzle-orm'

import { db } from '../../src/db'
import { projects } from '../../src/db/schema'

const projectId = process.argv[2]
const fontSize = Number(process.argv[3] ?? 17)
const marginV = Number(process.argv[4] ?? 4)
if (!projectId || !Number.isFinite(fontSize) || !Number.isFinite(marginV)) {
	console.error('dùng: bun .scratch/subtitle-style-bump/bump-style.ts <projectId> [fontSize=17] [marginV=4]')
	process.exit(1)
}

const [row] = await db.select().from(projects).where(eq(projects.id, projectId))
if (!row) {
	console.error(`project ${projectId} không tồn tại`)
	process.exit(1)
}
const old = row.config?.subtitles?.style ?? {}
console.log('trước:', JSON.stringify(old))
const style = { ...old, fontSize, marginV }
const config = { ...row.config, subtitles: { ...row.config?.subtitles, style } }
await db.update(projects).set({ config }).where(eq(projects.id, projectId))
console.log('sau:  ', JSON.stringify(style))
console.log('done — re-run mux_sub để burn lại với style mới')
process.exit(0)
