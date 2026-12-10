// Tests cue split DP (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A):
// n = max(ceil(len/84), ceil(window/7)); DP trên word gaps minimize
// Σ(len(cue) − target)² + breakCost — breakCost clause −50 / connector·phẩy
// −20 / thường 0 / vi phạm no-break +10⁶; SYNTAX THẮNG CÂN BẰNG khi mâu thuẫn
// (Netflix TTSG; Gerber-Morón & Szarkowska 2018) → DP so lexicographic tuple
// (no-break violations, −clause, −connector, balance) — thứ tự lớp breakCost
// đúng spec, balance chỉ định hạng cuối. Capacity cứng len(cue) ≤ 84 (trừ từ
// đơn lẻ dài hơn). Table-driven với độ dài codepoint NFC verify tay.
import { describe, expect, test } from 'bun:test'

import { cueCount, splitCueTexts, validateCueMarks } from '@api/pipeline/pure/cue-split'

describe('cueCount — n = max(ceil(len/84), ceil(window/7))', () => {
	test('bảng theo ceiling 84 + window 7s', () => {
		expect(cueCount(84, 2, 84, 7)).toBe(1)
		expect(cueCount(85, 2, 84, 7)).toBe(2) // vượt 84 → 2 cue
		expect(cueCount(40, 14.2, 84, 7)).toBe(3) // window 14.2s → ceil(14.2/7) = 3
		expect(cueCount(85, 14.2, 84, 7)).toBe(3) // max(2, 3)
		expect(cueCount(168, 2, 84, 7)).toBe(2)
		expect(cueCount(0, 0.5, 84, 7)).toBe(1) // tối thiểu 1 cue
	})

	test('ceiling theo constraints (2 × maxCharsPerLine), không hardcode 84', () => {
		expect(cueCount(100, 2, 50, 7)).toBe(2)
		expect(cueCount(49, 2, 24, 7)).toBe(3) // ceil(49/24) = 3
	})
})

describe('splitCueTexts — DP trên word gaps', () => {
	test('n = 1 → nguyên văn 1 cue', () => {
		expect(splitCueTexts('va mai hoa song', 1, 84)).toEqual(['va mai hoa song'])
	})

	test('clause −50 thắng word gap cân bằng hoàn hảo (syntax thắng balance)', () => {
		// total 40, target 20: cut [rồi.|song] (15/24, balance 41, −50 → −9) thắng
		// cut [song|bien] (20/20, balance 0) — syntax thắng khi mâu thuẫn
		const out = splitCueTexts('va mai hoa rồi. song bien rung bien song', 2, 84)
		expect(out).toEqual(['va mai hoa rồi.', 'song bien rung bien song'])
	})

	test('connector −20 thắng word gap (break trước liên từ, liên từ theo mệnh đề sau)', () => {
		// cut [bien|và] (9/15, balance 18.5, −20 → −1.5) thắng cut [mai|hoa] (14/10, 8.5)
		const out = splitCueTexts('song bien và mai hoa rung', 2, 84)
		expect(out).toEqual(['song bien', 'và mai hoa rung'])
	})

	test('no-break +10⁶ bị né khi còn lựa chọn — dù gap đó cân bằng hơn', () => {
		// cut [và|song] vi phạm (10/9, balance 1) thua cut [hoa|và] connector (7/12, −20)
		const out = splitCueTexts('mai hoa và song bien', 2, 84)
		expect(out).toEqual(['mai hoa', 'và song bien'])
	})

	test('no-break +10⁶ last resort: mọi gap đều vi phạm vẫn chia (chọn min balance)', () => {
		// cut0 [đã|của] balance 25 vs cut1 [của|trong] balance 1 — cùng +10⁶ → cut1
		const out = splitCueTexts('đã của trong', 2, 84)
		expect(out).toEqual(['đã của', 'trong'])
	})

	test('balance trong cùng lớp: mọi gap thường → min Σ(len − target)²', () => {
		// total 22, target 11: cut1 [9|12] balance 5 thắng cut2 [14|7] balance 25
		const out = splitCueTexts('song bien rung mai hoa', 2, 84)
		expect(out).toEqual(['song bien', 'rung mai hoa'])
	})

	test('n = 3: 2 dấu clause đều được chọn (−100 tối ưu toàn cục)', () => {
		const out = splitCueTexts('song bien. va mai hoa. rung bien', 3, 84)
		expect(out).toEqual(['song bien.', 'va mai hoa.', 'rung bien'])
	})

	test('capacity cứng ≤ maxCueChars: split cân nhất khả thi được chọn (26|26 d0)', () => {
		// 12 từ, total 53, n = 2, capacity 34: cut5 [26|26] d0 khả thi và tối ưu
		const out = splitCueTexts('mai hoa song bien rung sen mai hoa song bien rung sen', 2, 34)
		for (const cue of out) expect([...cue].length).toBeLessThanOrEqual(34)
		expect(out).toEqual(['mai hoa song bien rung sen', 'mai hoa song bien rung sen'])
	})

	test('từ đơn lẻ dài hơn capacity được phép (nghiên cứu: unbreakable word)', () => {
		const long = 'q'.repeat(90)
		const out = splitCueTexts(`${long} x`, 2, 84)
		expect(out).toEqual([long, 'x'])
	})

	test('n > số từ → clamp bằng số từ', () => {
		const out = splitCueTexts('a b', 5, 84)
		expect(out).toEqual(['a', 'b'])
	})
})

describe('validateCueMarks — split LLM đánh dấu: đúng số lượng + mỗi cue ≤ ceiling', () => {
	test('đúng n + mọi part ≤ ceiling → trả cue texts đã trim/NFC', () => {
		expect(validateCueMarks([' hoa sen ', 'mài'.normalize('NFD')], 2, 84)).toEqual(['hoa sen', 'mài'])
	})

	test('hụt/dư marks (count ≠ n) → null (DP repair)', () => {
		expect(validateCueMarks(['a', 'b', 'c'], 2, 84)).toBeNull()
		expect(validateCueMarks(['a b c'], 2, 84)).toBeNull() // không đánh dấu → 1 part
	})

	test('part vượt ceiling → null', () => {
		expect(validateCueMarks(['q'.repeat(85), 'x'], 2, 84)).toBeNull()
	})

	test('part rỗng sau trim → null (marks lỗi)', () => {
		expect(validateCueMarks(['a', '   '], 2, 84)).toBeNull()
	})
})
