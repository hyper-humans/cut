// PUT /api/config — partial object deep-merge vào singleton + trả full merged
// (spec effort §4). Validate thủ công qua validateGlobalConfigPatch — Elysia
// 1.4 Clean/lenient trước handler (Value.Clean thay giá trị sai kiểu bằng {})
// nên không thể 400 chính xác qua pipeline schema; schema vẫn là khai báo
// canonical trong global-config.ts. Ticket 05 (pipeline-run-controls): global
// config chỉ là DEFAULT TEMPLATE — PUT KHÔNG đụng bất kỳ project nào đã tồn
// tại (không config sweep — engine path đã xoá); chỉ project MỚI materialize
// defaults mới lúc tạo.
import { Elysia } from 'elysia'

import {
	deepMergeConfig,
	getGlobalConfig,
	saveGlobalConfig,
	validateGlobalConfigPatch,
	type GlobalConfig
} from './global-config'
import { readJsonBody } from '../shared/json'

export const configPut = new Elysia({ name: 'config-put' }).put('/config', async ({ request, status }) => {
	const raw = await readJsonBody(request)
	const result = validateGlobalConfigPatch(raw)
	if (!result.ok) return status(400, { error: result.error })

	// defaultName lạ → 400 (lỗi cấu hình tường minh) — chỉ kiểm khi PUT đụng
	// llmProviders, theo entries SAU merge (entries có thể nằm ở PUT này hoặc đã
	// lưu trước đó); state lạ tồn tại từ trước không chặn PUT section khác
	if (result.value.llmProviders !== undefined) {
		const merged = deepMergeConfig(await getGlobalConfig(), result.value as Partial<GlobalConfig>)
		const defaultName = merged.llmProviders.defaultName
		if (defaultName !== null && !merged.llmProviders.entries.some((e) => e.name === defaultName)) {
			return status(400, { error: `llmProviders.defaultName "${defaultName}" không tồn tại trong entries` })
		}
	}

	const saved: GlobalConfig = await saveGlobalConfig(result.value)
	// KHÔNG evaluate/dispatch project nào (ticket 05): pipeline resolve config
	// CHỈ từ project row materialized lúc tạo — đổi global sau tạo không đụng
	// project đang tồn tại; re-run vẫn là con đường duy nhất chạy lại.
	return saved
})
