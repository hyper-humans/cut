// Bump backgroundVolume của 1 project ĐÃ materialize (ticket 05) — global
// default mới (0.35, dub-sync) không chảy vào row cũ nên sửa thẳng row.
// Reversible: giá trị cũ in ra trước khi ghi. Chạy từ repo root:
//   bun .scratch/dub-sync/bump-duck.ts <projectId> [backgroundVolume=0.35]
import { eq } from 'drizzle-orm'

import { db } from '../../src/db'
import { projects } from '../../src/db/schema'

const projectId = process.argv[2]
const volume = Number(process.argv[3] ?? 0.35)
if (!projectId || !Number.isFinite(volume)) {
	console.error('dùng: bun .scratch/dub-sync/bump-duck.ts <projectId> [backgroundVolume=0.35]')
	process.exit(1)
}

const [row] = await db.select().from(projects).where(eq(projects.id, projectId))
if (!row) {
	console.error(`project ${projectId} không tồn tại`)
	process.exit(1)
}
const old = row.config?.backgroundVolume
console.log('trước:', old)
const config = { ...row.config, backgroundVolume: volume }
await db.update(projects).set({ config }).where(eq(projects.id, projectId))
console.log('sau:  ', volume)
console.log('done — re-run mux_dub để mix lại với duck mới')
process.exit(0)
