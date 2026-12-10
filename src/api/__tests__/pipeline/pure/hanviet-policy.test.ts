// Tests module Hán Việt Policy (translate-quality 03 — port verbatim 4-rule
// benchmark C2 từ creator app/steps/prompts.py): active CHỈ khi zh→vi, cặp
// khác trả ''; text policy giữ nguyên văn benchmark (không sửa chữ).
import { describe, expect, test } from 'bun:test'

import { getHanVietPolicyPrompt } from '@api/pipeline/pure/hanviet-policy'

describe('getHanVietPolicyPrompt', () => {
	test('zh→vi → trả policy đủ 4 rule verbatim benchmark', () => {
		const policy = getHanVietPolicyPrompt('zh', 'vi')
		// Header + từng rule — marker verbatim từ creator prompts.py:278-283
		expect(policy).toContain('### Hán Việt (Sino-Vietnamese) Rendering Policy')
		expect(policy).toContain('1. Proper nouns')
		expect(policy).toContain('standard Sino-Vietnamese (Hán Việt) reading')
		expect(policy).toContain('kept as one compound')
		expect(policy).toContain('2. Ranks, titles, techniques')
		expect(policy).toContain('3. Ordinary words')
		expect(policy).toContain('normal Vietnamese meaning')
		expect(policy).toContain('4. Do not invent new Sino-Vietnamese renderings')
	})

	test('gate strip + lowercase mã ngôn ngữ: "ZH "/" vi" vẫn active', () => {
		expect(getHanVietPolicyPrompt('ZH', 'VI')).toBe(getHanVietPolicyPrompt('zh', 'vi'))
		expect(getHanVietPolicyPrompt(' zh ', ' vi ')).toBe(getHanVietPolicyPrompt('zh', 'vi'))
	})

	test('cặp khác zh→vi → trả chuỗi rỗng (module không áp dụng)', () => {
		expect(getHanVietPolicyPrompt('zh', 'en')).toBe('')
		expect(getHanVietPolicyPrompt('en', 'vi')).toBe('')
		expect(getHanVietPolicyPrompt('yue', 'vi')).toBe('') // Cantonese ≠ zh (gate exact)
		expect(getHanVietPolicyPrompt('', '')).toBe('')
		expect(getHanVietPolicyPrompt('zh', '')).toBe('')
	})
})
