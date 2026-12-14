import { Elysia } from 'elysia'
import { staticPlugin } from '@elysiajs/static'

import { api } from './api'
import { media } from './api/projects/media'
import { sweepInterruptedStages } from './api/pipeline/sweep'
import { ensureProjectsDir, sweepStaleUploading } from './api/projects/storage'
import { ensureFilesDir, sweepStaleParts } from './api/files/storage'
import { MAX_FILE_SIZE } from './api/shared/upload-limits'

const isProd = process.env.NODE_ENV === 'production'

// SPA fallback (review round 11): @elysiajs/static 1.4.12 không có SPA fallback —
// direct load / refresh `/files` chỉ nhận 404 (catch-all chỉ resolve file thật
// dưới assets). Route tường minh `/files`, đăng ký TRƯỚC static plugin:
// - dev: Bun HTMLBundle — import index.html lúc khởi động, cùng cơ chế static
//   plugin dùng cho `/`: adapter Bun của Elysia nhặt handler có giá trị
//   HTMLBundle vào staticRoutes của Bun.serve lúc listen, Bun dev server tự
//   render + inject HMR script (`data-bun-dev-server-script`). Bun.file trần
//   KHÔNG được inject — phải đi qua HTMLBundle.
// - prod: trả file đã build (CWD chứa dist/web — deploy checklist).
// Import qua biến (không literal) để bundler không trace — `bun build --compile`
// prod không nhúng bundle frontend dev vào binary (đã đo: literal import làm
// binary ~1MB vì nhúng nhánh dev không dùng).
const devIndexSpecifier = './web/index.html'
const indexHandler = isProd
	? () => Bun.file('dist/web/index.html')
	: ((await import(devIndexSpecifier)).default as import('bun').HTMLBundle)

// Fail-fast trước .listen theo tinh thần DATABASE_URL ở src/db/index.ts:
// storage không ghi được → server không có lý gì chạy. Sweep xoá *.part stale
// (> 24h) — file dở dang từ crash không ăn disk mãi (spec: Storage layout).
// Projects: cùng nguyên tắc — ensure PROJECTS_DIR ghi được + sweep projects
// kẹt status 'uploading' quá 24h (create-projects spec: Startup wiring).
try {
	await ensureFilesDir()
	const swept = await sweepStaleParts(24 * 60 * 60 * 1000)
	if (swept > 0) console.log(`swept ${swept} stale .part file(s)`)

	await ensureProjectsDir()
	const sweptProjects = await sweepStaleUploading(24 * 60 * 60 * 1000)
	if (sweptProjects > 0) console.log(`swept ${sweptProjects} stale uploading project(s)`)

	// Pipeline (spec effort §8): stage_states 'running' từ lần chạy trước là mồ côi
	// sau restart — kill pid còn sống (SIGTERM → 5s → SIGKILL), mark failed phase
	// 'interrupted' + ghi errors/<stageId>.json. Xong trước .listen để client nối
	// vào thấy trạng thái đã dọn.
	const sweptStages = await sweepInterruptedStages()
	if (sweptStages > 0) console.log(`swept ${sweptStages} interrupted stage run(s)`)
} catch (cause) {
	console.error('Storage không sẵn sàng:', cause instanceof Error ? cause.message : cause)
	process.exit(1)
}

const app = new Elysia()
	.use(api)
	// Route /media — bytes cho <img src> trực tiếp (ticket 04): instance Elysia
	// riêng không prefix, đăng ký TRƯỚC static plugin để không bị nhặt nhầm
	.use(media)
	.get('/files', indexHandler)
	// Route tường minh /settings — cùng lý do /files: trang quản lý global config
	// (global-config reshape) direct load / refresh chỉ nhận 404 từ static
	// catch-all nếu không đăng ký trước static plugin
	.get('/settings', indexHandler)
	// Route tường minh /projects/:projectId — cùng lý do /files: direct load /
	// refresh route detail (pipeline-ui ticket 04) chỉ nhận 404 từ static
	// catch-all nếu không đăng ký trước static plugin
	.get('/projects/:projectId', indexHandler)
	.use(
		await staticPlugin({
			// dev: serve frontend source trực tiếp qua Bun fullstack dev server (HMR)
			// prod: serve frontend đã pre-build ra JS thuần (bundle runtime trong binary đã verify là hỏng)
			assets: isProd ? 'dist/web' : 'src/web',
			prefix: '/',
			// Bắt buộc true với @elysiajs/static >= 1.4.9 để có HTML bundling + HMR ở dev
			bunFullstack: !isProd
		})
	)
	// maxRequestBodySize: Bun.serve mặc định chặn body > 128 MiB và tự trả
	// "413 Request Entity Too Large" TRƯỚC khi request chạm handler — cap 4 GiB
	// của projects-create/files-upload (kiểm Content-Length + đếm lúc stream)
	// vô hình với file > 128 MiB. Nới đúng MAX_FILE_SIZE: body upload là bytes
	// file trần (không multipart overhead) nên đúng hằng số là đủ, một nguồn duy nhất.
	.listen({ port: 3000, maxRequestBodySize: MAX_FILE_SIZE })

console.log(`hypercut running at http://localhost:${app.server?.port}`)
