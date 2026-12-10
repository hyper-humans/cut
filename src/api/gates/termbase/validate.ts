// Validate body cho gate API termbase (spec pipeline-step-spec §4.4): entries
// người dùng sửa thoải mái (thêm/bớt/gộp biến thể/sửa vi) — shape [{word, vi}].
// Validate thủ công (không qua pipeline TypeBox của Elysia — lý do xem
// config/project-config.ts: Elysia 1.4 Clean/lenient chạy trước handler, không
// thể 400 chính xác). Nằm gates/termbase — không shared: import TermEntry từ
// pipeline/types, shared→pipeline là ngược direction.
import { isPlainObject } from '../../shared/json'
import type { TermEntry } from '../../pipeline/types'

export type ValidateTermsResult = { ok: true; value: TermEntry[] } | { ok: false; error: string }

// Body nhận CẢ {entries: [...]} lẫn array trực tiếp [{word, vi}] (lenient input,
// strict item): word + vi đều string không rỗng (trim); key lạ của item bỏ qua.
// entries: [] hợp lệ — termbase trống → translate dịch tự do (spec §4.4).
export function validateTermsEntries(raw: unknown): ValidateTermsResult {
	const list = Array.isArray(raw) ? raw : isPlainObject(raw) ? raw.entries : undefined
	if (!Array.isArray(list)) return { ok: false, error: 'body phải là {entries: [...]} hoặc array [{word, vi}]' }
	const out: TermEntry[] = []
	for (const [i, item] of list.entries()) {
		if (!isPlainObject(item)) return { ok: false, error: `entries[${i}] phải là object {word, vi}` }
		const { word, vi } = item
		if (typeof word !== 'string' || word.trim().length === 0) {
			return { ok: false, error: `entries[${i}].word phải là string không rỗng` }
		}
		if (typeof vi !== 'string' || vi.trim().length === 0) {
			return { ok: false, error: `entries[${i}].vi phải là string không rỗng` }
		}
		out.push({ word: word.trim(), vi: vi.trim() })
	}
	return { ok: true, value: out }
}
