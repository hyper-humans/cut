// GET/PATCH /api/projects/:id/config (spec effort §9): GET trả resolved
// (field nullable → default global); PATCH chỉ nhận fields định sẵn — key lạ →
// 400. PATCH ĐỔI giá trị → evaluate lại project (chỉ recompute skipped/integrity
// — KHÔNG tự re-run, re-run tay là con đường duy nhất); GIỐNG giá trị → no-op.
// Validate + merge là service `config/project-config.ts` (boundary ticket 06 §1)
// — route chỉ orchestration HTTP, đối xứng config-put.
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'

import { db } from '../../db'
import { projects, type ProjectConfigData } from '../../db/schema'
import { findProjectRow } from '../shared/project-storage'
import { readJsonBody } from '../shared/json'
import { mergeProjectConfig, validateProjectConfigPatch } from '../config/project-config'
import { getGlobalConfig, resolveProjectConfig } from '../config/global-config'
import { queueEvaluateAndDispatch } from '../pipeline/engine'

export const projectConfig = new Elysia({ name: 'project-config' })
	.get('/projects/:id/config', async ({ params, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
		// Lenient provider: GET hiển thị resolved state kể cả khi providerName hiện
		// tại đã lạ (entry bị xoá khỏi global) — provider null; lỗi cấu hình sẽ
		// surface ở runtime stage (error file), không chặn đọc config
		const global = await getGlobalConfig()
		return resolveProjectConfig(global, { config: row?.config ?? null }, { lenientProvider: true })
	})
	.patch('/projects/:id/config', async ({ params, request, status }) => {
		if (!(await findProjectRow(params.id))) return status(404)
		const raw = await readJsonBody(request)
		const result = validateProjectConfigPatch(raw)
		if (!result.ok) return status(400, { error: result.error })

		// providerName/asrProviderName lạ → 400 (lỗi cấu hình tường minh — không
		// đợi runtime resolve mới throw khi stage chạy)
		const global = await getGlobalConfig()
		if (result.value.providerName !== undefined && result.value.providerName !== null) {
			const known = global.llmProviders.entries.some((e) => e.name === result.value.providerName)
			if (!known) {
				return status(400, {
					error: `providerName "${result.value.providerName}" không tồn tại trong llmProviders.entries`
				})
			}
		}
		if (result.value.asrProviderName !== undefined && result.value.asrProviderName !== null) {
			const known = global.asrProviders.entries.some((e) => e.name === result.value.asrProviderName)
			if (!known) {
				return status(400, {
					error: `asrProviderName "${result.value.asrProviderName}" không tồn tại trong asrProviders.entries`
				})
			}
		}
		// modelName phải ∈ models của entry sẽ resolve (patch providerName nếu có,
		// không → providerName hiện tại của row, legacy → defaultName global)
		if (result.value.modelName !== undefined && result.value.modelName !== null) {
			const [rowForProvider] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
			const current: ProjectConfigData = rowForProvider?.config ?? {}
			const providerName =
				result.value.providerName !== undefined ? result.value.providerName : (current.providerName ?? global.llmProviders.defaultName)
			const entry =
				providerName !== null && providerName.length > 0
					? global.llmProviders.entries.find((e) => e.name === providerName)
					: undefined
			if (entry && !entry.models.includes(result.value.modelName)) {
				return status(400, {
					error: `modelName "${result.value.modelName}" không có trong models của LLM entry "${entry.name}" (${entry.models.join(', ') || 'trống'})`
				})
			}
		}

		const [row] = await db.select({ config: projects.config }).from(projects).where(eq(projects.id, params.id))
		const merged = mergeProjectConfig(row?.config, result.value)
		// Story 21: patch GIỐNG HỆT merged config hiện có → no-op — không ghi DB,
		// không evaluate, không event (tránh recompute integrity vô nghĩa + spam
		// khi UI gửi lại form nguyên vẹn). So sánh stringify đủ dùng ở cỡ này:
		// merge giữ thứ tự key của current rồi mới append key mới nên 2 lần merge
		// cùng patch ra cùng chuỗi.
		if (JSON.stringify(row?.config ?? null) === JSON.stringify(merged)) {
			return resolveProjectConfig(global, { config: merged }, { lenientProvider: true })
		}
		await db.update(projects).set({ config: merged }).where(eq(projects.id, params.id))
		// Đổi config → evaluate lại: run đang active → dispatch NGAY các stage
		// dispatchable mới; idle → chỉ recompute skipped/pending, KHÔNG tự mở run
		await queueEvaluateAndDispatch(params.id)
		return resolveProjectConfig(global, { config: merged }, { lenientProvider: true })
	})
