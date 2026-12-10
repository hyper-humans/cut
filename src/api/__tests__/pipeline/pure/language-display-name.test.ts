// Tests pure module language-display-name (translate-quality 04) — port
// `language_display_name` từ creator (app/steps/prompts.py:56-71): ISO code →
// tên ngôn ngữ tự nhiên cho prompt mandate (persona benchmark dùng display
// name trong câu chữ — "fluent in both Chinese and Vietnamese"). Pure string
// map — không state, không import config/db.
import { describe, expect, test } from 'bun:test'

import { languageDisplayName } from '@api/pipeline/pure/language-display-name'

describe('languageDisplayName', () => {
	test('map chuẩn creator: zh → Chinese, vi → Vietnamese, en → English', () => {
		expect(languageDisplayName('zh')).toBe('Chinese')
		expect(languageDisplayName('vi')).toBe('Vietnamese')
		expect(languageDisplayName('en')).toBe('English')
		expect(languageDisplayName('ja')).toBe('Japanese')
		expect(languageDisplayName('ko')).toBe('Korean')
	})

	test('strip + lowercase trước khi lookup (giống creator prompts.py:93-94)', () => {
		expect(languageDisplayName(' ZH ')).toBe('Chinese')
		expect(languageDisplayName('Vi')).toBe('Vietnamese')
	})

	test('mã lạ không có trong map → trả nguyên mã (đã strip/lowercase)', () => {
		expect(languageDisplayName('qy')).toBe('qy')
		expect(languageDisplayName(' XX ')).toBe('xx')
	})

	test('rỗng/null-ish → chuỗi rỗng (không crash)', () => {
		expect(languageDisplayName('')).toBe('')
	})
})
