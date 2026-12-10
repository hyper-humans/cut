// Tests module Free Translation Rules (translate-quality 05 — port verbatim
// 3-rule benchmark C2 từ creator app/steps/prompts.py): target vi trả nguyên
// văn hằng (không replace — byte-identical benchmark), target khác replace
// "Vietnamese" → display name ngôn ngữ đích (generalize creator
// prompts.py:304-312).
import { describe, expect, test } from 'bun:test'

import { languageDisplayName } from '@api/pipeline/pure/language-display-name'
import { getFreeTranslationRules } from '@api/pipeline/pure/free-translation-rules'

describe('languageDisplayName', () => {
	test('map ISO → tên ngôn ngữ tự nhiên (port creator prompts.py:56-65)', () => {
		expect(languageDisplayName('zh')).toBe('Chinese')
		expect(languageDisplayName('vi')).toBe('Vietnamese')
		expect(languageDisplayName('en')).toBe('English')
		expect(languageDisplayName('ja')).toBe('Japanese')
		expect(languageDisplayName('yue')).toBe('Cantonese')
	})

	test('strip + lowercase trước lookup; mã lạ → trả nguyên mã (giống creator)', () => {
		expect(languageDisplayName(' VI ')).toBe('Vietnamese')
		expect(languageDisplayName('EN')).toBe('English')
		expect(languageDisplayName('xx')).toBe('xx')
		expect(languageDisplayName('')).toBe('')
	})
})

describe('getFreeTranslationRules', () => {
	test('trả đủ 3 rule verbatim benchmark (header + marker từng rule)', () => {
		const rules = getFreeTranslationRules('vi')
		expect(rules).toContain('### Rules for the Free Translation')
		// rule 1 — không xê dịch nội dung giữa các câu
		expect(rules).toContain("1. Keep each line's content within its own translation")
		expect(rules).toContain('never import content from a neighbouring line')
		expect(rules).toContain('translate exactly that fragment and nothing more')
		// rule 2 — không bịa/hoàn thiện thay nội dung nguyên văn không có
		expect(rules).toContain('2. Never invent, add, or "repair" content')
		expect(rules).toContain('do not complete the sentence or smooth it over')
		// rule 3 — giữ liên từ + intensifier nhẹ, ưu tiên tự nhiên hơn nén
		expect(rules).toContain('3. Prefer natural, fluent Vietnamese over compression')
		expect(rules).toContain('keep connectives and mild intensifiers')
		expect(rules).toContain('A slightly longer rendering that reads naturally is better than a shortened one')
	})

	test('target vi → nguyên văn hằng, KHÔNG replace (byte-identical benchmark)', () => {
		expect(getFreeTranslationRules('vi')).toBe(getFreeTranslationRules('VI'))
		expect(getFreeTranslationRules('vi')).toBe(getFreeTranslationRules(' vi '))
		// "Vietnamese" xuất hiện đúng 1 lần (rule 3) — gate khớp display name
		// nên replace không chạy, chữ không bị đụng
		expect(getFreeTranslationRules('vi').match(/Vietnamese/g)).toHaveLength(1)
	})

	test('target khác → replace "Vietnamese" → display name (generalize theo target)', () => {
		expect(getFreeTranslationRules('en')).toContain('Prefer natural, fluent English over compression')
		expect(getFreeTranslationRules('en')).not.toContain('Vietnamese')
		expect(getFreeTranslationRules('ja')).toContain('fluent Japanese')
		// mã lạ → display name = mã (languageDisplayName fallback)
		expect(getFreeTranslationRules('xx')).toContain('fluent xx')
	})
})
