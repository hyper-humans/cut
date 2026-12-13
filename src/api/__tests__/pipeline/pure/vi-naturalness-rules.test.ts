// Tests module VI Naturalness Rules (dub-quality 09 — 3 pattern calque zh→vi
// thật lọt qua polish, ví dụ before→after từ data project 08a61737): gate
// zh→vi giống hanviet-policy, cặp khác trả ''.
import { describe, expect, test } from 'bun:test'

import { getViNaturalnessRulesPrompt } from '@api/pipeline/pure/vi-naturalness-rules'

describe('getViNaturalnessRulesPrompt', () => {
	test('zh→vi → trả rules đủ 3 pattern + ví dụ before→after từ data thật', () => {
		const rules = getViNaturalnessRulesPrompt('zh', 'vi')
		expect(rules).toContain('### Vietnamese Naturalness Rules')
		// pattern 1 — collocation (配合无间 dịch "khít khao")
		expect(rules).toContain('"phối hợp khít khao" ✗')
		expect(rules).toContain('"phối hợp ăn ý" ✓')
		// pattern 2 — danh từ đa nghĩa theo ngữ cảnh (组织 → "mô" trong chiến giáp)
		expect(rules).toContain('"các mảng tổ chức đen kịt" ✗')
		expect(rules).toContain('"các mảng mô đen kịt" ✓')
		// pattern 3 — sau "thật" phải là tính từ (好狠的手段 dịch word-by-word)
		expect(rules).toContain('"tên này thật thủ đoạn tàn nhẫn" ✗')
		expect(rules).toContain('"thủ đoạn của tên này thật tàn nhẫn" ✓')
	})

	test('gate strip + lowercase mã ngôn ngữ: "ZH "/" vi" vẫn active', () => {
		expect(getViNaturalnessRulesPrompt('ZH', 'VI')).toBe(getViNaturalnessRulesPrompt('zh', 'vi'))
		expect(getViNaturalnessRulesPrompt(' zh ', ' vi ')).toBe(getViNaturalnessRulesPrompt('zh', 'vi'))
	})

	test('cặp khác zh→vi → trả chuỗi rỗng (module không áp dụng)', () => {
		expect(getViNaturalnessRulesPrompt('zh', 'en')).toBe('')
		expect(getViNaturalnessRulesPrompt('en', 'vi')).toBe('')
		expect(getViNaturalnessRulesPrompt('yue', 'vi')).toBe('') // Cantonese ≠ zh (gate exact)
		expect(getViNaturalnessRulesPrompt('', '')).toBe('')
	})
})
