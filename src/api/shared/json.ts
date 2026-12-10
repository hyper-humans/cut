// Generic JSON helpers — không thuộc domain nào, ≥ 2 module dùng (06 §4: tách
// khỏi terms-validate service tan rã + pipeline/types.ts).
// isPlainObject bắt buộc rời pipeline/types: config core import nó mà pipeline
// core lại import config = module cycle — về shared là hướng hợp lệ duy nhất.

// Body JSON từ Request — hỏng → null (caller trả 400)
export async function readJsonBody(request: Request): Promise<unknown> {
	try {
		return await request.json()
	} catch {
		return null
	}
}

// Type guard JSON object thuần (không array/null) — dùng bởi validate config
// (config/global-config.ts, config/project-config.ts, gates/termbase/validate.ts)
// + parse structured output (pipeline/stages/extract-terms.ts).
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
