// Tests line split (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A):
// deterministic 4 tầng — (1) dòng 1 kết thúc clause punctuation .?!… → (2)
// dòng 2 bắt đầu liên từ → (3) word gap → (4) last resort vi phạm no-break;
// trong tầng: min Σ|line − avg| (= |len1 − len2| với 2 dòng), tie-break
// bottom-heavy (line2 ≥ line1), cấm dòng trên chỉ 1–2 từ; hard filter ≤ 42
// ký tự/dòng; mọi đếm trên NFC. Vietnamese no-break list hardcode trong source.
// Kỳ vọng là literal tính tay trên SỐ CODEPOINT NFC đã verify độc lập
// (bun -e [...s].length) — không recompute bằng code của impl.
import { describe, expect, test } from 'bun:test'

import {
	breakCostOf,
	charLen,
	classifyGap,
	endsWithClausePunct,
	isConnector,
	normalizeText,
	splitCueLines
} from '@api/pipeline/pure/line-split'

const MAX = 42

describe('normalizeText + charLen — NFC mọi phép đếm', () => {
	test('NFD → NFC: dấu combining gộp thành 1 codepoint', () => {
		const nfc = 'Tr\u1EC7t li\u1EC7t' // "Trệt liệt" — 4+1+4 = 9 codepoints
		const out = normalizeText(nfc.normalize('NFD'))
		expect(out).toBe(nfc)
		expect(charLen(out)).toBe(9)
	})

	test('collapse whitespace + trim', () => {
		expect(normalizeText('  a   b\tc\n ')).toBe('a b c')
	})
})

describe('classifyGap / breakCostOf — bảng giá trị spec', () => {
	test('tầng theo thứ tự: clause > violation > connector > gap thường', () => {
		expect(classifyGap('rồi.', 'Ta')).toBe(1) // dòng 1 kết thúc .?!…
		expect(classifyGap('đã', 'ăn')).toBe(4) // trợ từ cấm tách
		expect(classifyGap('đi', 'và')).toBe(2) // dòng 2 bắt đầu liên từ
		expect(classifyGap('nói', 'rồi.')).toBe(2) // bare('rồi.') = 'rồi' — liên từ
		expect(classifyGap('nhà', 'thôi')).toBe(4) // particle cấm start dòng 2
		expect(classifyGap('ăn', 'ngon')).toBe(3) // word gap thường
	})

	test('breakCost: clause −50 / connector·phẩy −20 / thường 0 / no-break +10⁶', () => {
		expect(breakCostOf('rồi.', 'Ta')).toBe(-50)
		expect(breakCostOf('đi', 'và')).toBe(-20)
		expect(breakCostOf('xong,', 'Ta')).toBe(-20) // sau phẩy
		expect(breakCostOf('ăn', 'ngon')).toBe(0)
		expect(breakCostOf('đã', 'ăn')).toBe(1_000_000)
	})

	test('predicate đơn: endsWithClausePunct / isConnector', () => {
		expect(endsWithClausePunct('rồi.')).toBe(true)
		expect(endsWithClausePunct('đi?!')).toBe(true)
		expect(endsWithClausePunct('"Ôi."')).toBe(true) // đóng quote sau dấu vẫn tính
		expect(endsWithClausePunct('và,')).toBe(false) // phẩy không phải clause
		expect(isConnector('và')).toBe(true)
		expect(isConnector('nhưng')).toBe(true)
		expect(isConnector('bàn')).toBe(false)
	})
})

describe('splitCueLines — deterministic 4 tầng', () => {
	test('≤ 42 ký tự → 1 dòng', () => {
		expect(splitCueLines('Câu ngắn dưới giới hạn', MAX)).toEqual(['Câu ngắn dưới giới hạn'])
	})

	test('tầng 1: dòng 1 kết thúc dấu câu thắng dù word gap cân bằng hơn', () => {
		// tổng 54; tier1 duy nhất cut3 [15|38]; tier3 cut6 [29|24] d5 cân hơn nhưng thua syntax
		const out = splitCueLines('Tôi đã nói rồi. Ngươi cứ việc làm như vậy đi cho xong.', MAX)
		expect(out).toEqual(['Tôi đã nói rồi.', 'Ngươi cứ việc làm như vậy đi cho xong.'])
	})

	test('tầng 2: break trước liên từ — liên từ đi cùng mệnh đề sau, thắng word gap cân hơn', () => {
		// [đi|và] là tier2 duy nhất (12/34); tier3 [bao|giờ] (25/21) d4 cân hơn nhưng thua
		const out = splitCueLines('Cô ấy rời đi và không bao giờ quay trở lại nữa.', MAX)
		expect(out).toEqual(['Cô ấy rời đi', 'và không bao giờ quay trở lại nữa.'])
	})

	test('tầng 3: word gap — min |len1 − len2| (Σ|line − avg|)', () => {
		// tổng 45; min diff tại cut5 [22|22] d0
		const out = splitCueLines('một hai ba bốn năm sáu bảy tám chín mười mười', MAX)
		expect(out).toEqual(['một hai ba bốn năm sáu', 'bảy tám chín mười mười'])
	})

	test('tie-break bottom-heavy: diff bằng nhau → chọn line2 ≥ line1', () => {
		// 11 từ 4 ký tự (54); cut4 (24/29) vs cut5 (29/24) cùng diff 5 → bottom-heavy
		const out = splitCueLines('sông biển rừng sông biển rừng sông biển rừng sông biển', MAX)
		expect(out).toEqual(['sông biển rừng sông biển', 'rừng sông biển rừng sông biển'])
	})

	test('cấm dòng trên 1–2 từ: tier1 chỉ có ứng viên 2 từ đầu dòng → bỏ, chọn tier3', () => {
		// "Hết rồi." là tier1 duy nhất nhưng 2 từ đầu dòng → cấm; tier2 [Hết|rồi.]
		// 1 từ → cấm; tier3 cut5 [23|21] thắng
		const out = splitCueLines('Hết rồi. Ta về nhà thôi em nhé hôm nay vậy đó', MAX)
		expect(out).toEqual(['Hết rồi. Ta về nhà thôi', 'em nhé hôm nay vậy đó'])
	})

	test('tie + bottom-heavy ở 9 từ bằng độ dài: cut3 (19/24) thắng cut4 (24/19)', () => {
		const out = splitCueLines('mười mười mười mười mười mười mười mười mười', MAX)
		expect(out).toEqual(['mười mười mười mười', 'mười mười mười mười mười'])
	})

	test('hard filter ≤ 42: ứng viên vượt giới hạn bị loại (token dài bất khả chia)', () => {
		// token 40 ký tự + 'hai mười': cut1 [44|4] vượt 42 trên dòng 1 → bị loại dù tie-break;
		// kết quả chia tại [40|8] — cả 2 dòng ≤ 42
		const long = 'q'.repeat(40)
		const out = splitCueLines(`${long} hai mười`, MAX)
		expect(out).toEqual([long, 'hai mười'])
		for (const line of out) expect(charLen(line)).toBeLessThanOrEqual(MAX)
	})

	test('tầng 4 last resort: mọi gap đều vi phạm no-break vẫn chia 2 dòng', () => {
		// 11 từ, mọi từ trái gap đều trong no-break list (tổng 44); min diff cut5 [22|21]
		const out = splitCueLines('đã của trong với về từ cho bằng tại qua trên', MAX)
		expect(out).toEqual(['đã của trong với về từ', 'cho bằng tại qua trên'])
	})

	test('không có word gap (text không khoảng trắng, > 42) → 1 dòng duy nhất', () => {
		const zh = '好'.repeat(50) // zh-leak — không có space để break trong từ
		expect(charLen(zh)).toBeGreaterThan(MAX)
		expect(splitCueLines(zh, MAX)).toEqual([zh])
	})
})
