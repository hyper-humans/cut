// Tests line split (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A;
// ticket 07c — golden 9 case review output thật project 08a61737):
// deterministic tầng — (1) dòng 1 kết thúc clause punctuation .?!… → (2) dòng
// 2 bắt đầu liên từ → (2.5) dòng 1 kết thúc soft punctuation ,;: → (3) word
// gap đa âm → (3.5) word gap mono-pair (cả 2 từ đơn âm) → (4) last resort
// sub-priority nobreak → compound seed → termbase term; trong tầng: min
// Σ|line − avg| (= |len1 − len2| với 2 dòng), tie-break bottom-heavy (line2 ≥
// line1), cấm dòng trên chỉ 1–2 từ (riêng tầng 2.5 cho phép 2 từ); hard filter
// ≤ 42 ký tự/dòng; mọi đếm trên NFC. Vietnamese no-break list + compound seed
// list hardcode trong source; term protection qua param (termbase).
// Kỳ vọng là literal tính tay trên SỐ CODEPOINT NFC đã verify độc lập
// (bun -e [...s].length) — không recompute bằng code của impl.
import { describe, expect, test } from 'bun:test'

import {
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

describe('classifyGap — bảng giá trị spec', () => {
	test('tầng theo thứ tự: clause > violation > connector > soft punct > gap thường', () => {
		expect(classifyGap('rồi.', 'Ta')).toBe(1) // dòng 1 kết thúc .?!…
		expect(classifyGap('đã', 'ăn')).toBe(4) // trợ từ cấm tách
		expect(classifyGap('đi', 'và')).toBe(2) // dòng 2 bắt đầu liên từ
		expect(classifyGap('nói', 'rồi.')).toBe(2) // bare('rồi.') = 'rồi' — liên từ
		expect(classifyGap('nhà', 'thôi')).toBe(4) // particle cấm start dòng 2
		expect(classifyGap('bàn,', 'tròn')).toBe(2.5) // soft punct ,;: — tier riêng trước gap thường (07c)
		expect(classifyGap('ăn', 'ngon')).toBe(3.5) // mono-pair — cả 2 từ đơn âm (07c; trước đây là 3)
		expect(classifyGap('karaoke', 'nhạc')).toBe(3) // token đa âm (từ mượn viết liền) — gap thường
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

describe('splitCueLines — deterministic tầng 1 → 2 → 2.5 → 3 → 3.5 → 4', () => {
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

// ── Golden review 07c — 9 cue cắt xấu từ output thật (project 08a61737) ─────
// Break mong muốn = cột "mong muốn" trong review; terms = termbase thật của
// project (call sites truyền vi của termbase hits theo segment/cue).

const TERMBASE_08A = [
	'Tinh Nguyên Cổ Khư',
	'Ô Nha',
	'Tứ Tộc',
	'Chiến Vương',
	'Ám Tộc',
	'Sát Ý Quy Nhất',
	'Pháp Tắc Viên Mãn',
	'Nhục Thân Vô Hà',
	'Bán Bộ Tinh Chủ',
	'Tứ Tộc Chiến Trường',
	'Đệ Nhất Chiến Vương',
	'Sinh Vật Chiến Giáp'
]

describe('splitCueLines — golden 9 case review output thật (ticket 07c)', () => {
	test('1 — break tại comma (tier 2.5), không cắt "huynh đệ"', () => {
		expect(splitCueLines('Lúc nguy nan, hai huynh đệ sát cánh chiến đấu,', MAX, TERMBASE_08A)).toEqual([
			'Lúc nguy nan,',
			'hai huynh đệ sát cánh chiến đấu,'
		])
	})

	test('2 — break trước "phòng thủ" (compound ngoài terms), không cắt "Chiến Vương"', () => {
		expect(splitCueLines('Ta một quyền đập nát phòng thủ ba Chiến Vương Ám Tộc,', MAX, TERMBASE_08A)).toEqual([
			'Ta một quyền đập nát',
			'phòng thủ ba Chiến Vương Ám Tộc,'
		])
	})

	test('3 — term "Ô Nha" chặn cắt giữa tên riêng, break trước "của Ô Nha"', () => {
		expect(splitCueLines('thì sát chiêu mạnh nhất của Ô Nha đã tích tụ thành hình.', MAX, TERMBASE_08A)).toEqual([
			'thì sát chiêu mạnh nhất',
			'của Ô Nha đã tích tụ thành hình.'
		])
	})

	test('4 — break sau term "Chiến Vương", giữ "đổ dồn" nguyên', () => {
		expect(splitCueLines('ánh mắt mọi Chiến Vương đổ dồn về ba thân ảnh cụt tay ấy,', MAX, TERMBASE_08A)).toEqual([
			'ánh mắt mọi Chiến Vương',
			'đổ dồn về ba thân ảnh cụt tay ấy,'
		])
	})

	test('5 — break tại comma với dòng trên 2 từ ("Phải biết,") — tầng 2.5 cho phép', () => {
		expect(splitCueLines('Phải biết, cả ba người họ đều là Pháp Tắc Viên Mãn,', MAX, TERMBASE_08A)).toEqual([
			'Phải biết,',
			'cả ba người họ đều là Pháp Tắc Viên Mãn,'
		])
	})

	test('6 — break tại ranh giới 2 term ("Đệ Nhất Chiến Vương" | "Ám Tộc")', () => {
		expect(splitCueLines('Đệ Nhất Chiến Vương Ám Tộc ôm chặt vai phải,', MAX, TERMBASE_08A)).toEqual([
			'Đệ Nhất Chiến Vương',
			'Ám Tộc ôm chặt vai phải,'
		])
	})

	test('7 — break sau term "Ám Tộc", không cắt "bên cạnh"', () => {
		expect(splitCueLines('Hai Chiến Vương Ám Tộc bên cạnh cũng mặt mày vặn vẹo,', MAX, TERMBASE_08A)).toEqual([
			'Hai Chiến Vương Ám Tộc',
			'bên cạnh cũng mặt mày vặn vẹo,'
		])
	})

	test('8 — break tại comma trước "ta và Ô Nha"', () => {
		expect(splitCueLines('Còn phía bên kia, ta và Ô Nha cũng chẳng khá hơn,', MAX, TERMBASE_08A)).toEqual([
			'Còn phía bên kia,',
			'ta và Ô Nha cũng chẳng khá hơn,'
		])
	})

	test('9 — break sau term "Sinh Vật Chiến Giáp", không cắt "chi chít"', () => {
		expect(splitCueLines('bề mặt Sinh Vật Chiến Giáp chi chít vết nứt,', MAX, TERMBASE_08A)).toEqual([
			'bề mặt Sinh Vật Chiến Giáp',
			'chi chít vết nứt,'
		])
	})
})

describe('splitCueLines — term protection: âm tính + fallback (ticket 07c)', () => {
	// 56 codepoints; cut6 [29|26] d3 là min-diff toàn pool khi "Ô Nha" không
	// protected — đúng break xấu trong review; có terms → cut6 rớt tier 4
	const CASE_3 = 'thì sát chiêu mạnh nhất của Ô Nha đã tích tụ thành hình.'

	test('không có terms → cắt giữa "Ô Nha" như behavior cũ (min-diff tier 3.5)', () => {
		expect(splitCueLines(CASE_3, MAX)).toEqual(['thì sát chiêu mạnh nhất của Ô', 'Nha đã tích tụ thành hình.'])
	})

	test('terms rỗng / term 1 từ → không protection (giống không có terms, không crash)', () => {
		expect(splitCueLines(CASE_3, MAX, [])).toEqual(['thì sát chiêu mạnh nhất của Ô', 'Nha đã tích tụ thành hình.'])
		expect(splitCueLines(CASE_3, MAX, ['Ô'])).toEqual(['thì sát chiêu mạnh nhất của Ô', 'Nha đã tích tụ thành hình.'])
	})

	test('compound seed list hoạt động KHÔNG cần terms: "phòng thủ" không bị cắt', () => {
		// cut5 phòng|thủ (d0, trong compound) + cut6 thủ|ba (d8, ngay sau
		// compound) rớt tier 4 compound → min-diff pool còn lại = cut4 (d12)
		expect(splitCueLines('Ta một quyền đập nát phòng thủ ba Chiến Vương Ám Tộc,', MAX)).toEqual([
			'Ta một quyền đập nát',
			'phòng thủ ba Chiến Vương Ám Tộc,'
		])
	})

	test('cue ≤ 42 ký tự có terms → 1 dòng (protection không đụng short-circuit)', () => {
		expect(splitCueLines('Ô Nha gật đầu quay lưng rời đi', MAX, TERMBASE_08A)).toEqual(['Ô Nha gật đầu quay lưng rời đi'])
	})

	test('mọi break đều nằm trong term → last resort sub-pool term — 2 dòng ≤ 42, không crash', () => {
		// 59 codepoints, 10 từ; term 5 từ chồng lấp phủ mọi gap → tất cả tier 4
		// 'term' → min-diff cut5 (29|29) — cắt trong term là lựa chọn cuối cùng
		const text = 'mười mười mười mười mười mười mười mười mười mười'
		const out = splitCueLines(text, MAX, ['mười mười mười mười mười'])
		expect(out.length).toBe(2)
		for (const line of out) expect(charLen(line)).toBeLessThanOrEqual(MAX)
		expect(out).toEqual(['mười mười mười mười mười', 'mười mười mười mười mười'])
	})
})
