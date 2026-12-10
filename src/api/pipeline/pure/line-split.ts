// Line split + phân lớp word gap cho subtitles tiếng Việt (ticket 06 — spec
// pipeline-step-spec §4.6 + Phụ lục A; rationale: research/subtitle-line-split-algorithms.md
// — Netflix TTSG General + Vietnamese, SubtitleEdit TextSplit/GetBreakCost,
// BBC §3.4, Gerber-Morón & Szarkowska 2018).
//
// Split 2 dòng DETERMINISTIC 4 tầng (mỗi tầng dừng ở tầng đầu có ứng viên):
//   (1) dòng 1 kết thúc clause punctuation `.?!…`
//   (2) dòng 2 bắt đầu liên từ (liên từ đi cùng mệnh đề sau)
//   (3) word gap thường
//   (4) last resort — vi phạm no-break list
// Trong tầng: min Σ|line − avg| (với 2 dòng = |len1 − len2|), tie-break
// bottom-heavy (line2 ≥ line1), CẤM để dòng trên chỉ 1–2 từ. Hard filter
// ≤ maxCharsPerLine (42) mỗi dòng trước khi chấm tầng.
//
// Vietnamese no-break list TỰ DỰNG, hardcode trong source (spec chốt: "tự dựng
// hardcode trong source — v1 chỉ vi"): liên từ / trợ từ / giới từ / article +
// demonstrative / tên gọi — từ thuộc danh sách KHÔNG được đứng cuối dòng 1
// (tách khỏi từ theo sau) và particle KHÔNG được start dòng 2 (tách khỏi từ
// trước). Tên riêng đa token không nhận diện được v1 — chỉ có danh xưng/title.
// Mọi phép đếm trên text NFC (research caveat 5.1).

// ── NFC helpers ─────────────────────────────────────────────────────────────

// NFC + collapse khoảng trắng thành 1 space + trim — chuẩn hoá trước mọi phép
// đếm/split (spec: "mọi phép đếm trên text NFC")
export function normalizeText(text: string): string {
	return text.normalize('NFC').replace(/\s+/g, ' ').trim()
}

// Số codepoint sau NFC (không đếm UTF-16 surrogate pair gấp đôi)
export function charLen(text: string): number {
	return [...text.normalize('NFC')].length
}

// ── Vietnamese no-break list (hardcode v1 — spec §4.6) ──────────────────────

// Liên từ — break trước liên từ là ĐIỂM MỞ (tier 2 / −20), nhưng liên từ không
// được đứng cuối dòng 1 (tách khỏi mệnh đề sau) → vi phạm nếu gap nằm SAU nó
export const VI_CONNECTORS: ReadonlySet<string> = new Set([
	'và', 'hoặc', 'hay', 'nhưng', 'mà', 'vì', 'nên', 'nếu', 'dù', 'tuy',
	'rồi', 'còn', 'thì', 'là', 'bởi', 'do', 'cho'
])

// Từ KHÔNG được đứng cuối dòng 1 (gap ngay sau nó = vi phạm no-break, +10⁶):
const VI_NO_BREAK_AFTER: ReadonlySet<string> = new Set([
	// liên từ (orphan liên từ khỏi mệnh đề sau)
	...VI_CONNECTORS,
	// trợ từ / phó từ trước động từ-tính từ (Netflix: verb from auxiliary/negation)
	'đã', 'đang', 'sẽ', 'sắp', 'không', 'chưa', 'được', 'bị', 'vẫn', 'cũng',
	'phải', 'cần', 'mới', 'đều', 'chỉ', 'cứ', 'rất', 'quá', 'hơi', 'khá',
	// giới từ + cụm theo sau (BBC: preposition and following phrase)
	'của', 'trong', 'với', 'để', 'cho', 'ở', 'từ', 'đến', 'tới', 'về', 'bằng',
	'trên', 'dưới', 'ngoài', 'giữa', 'trước', 'sau', 'tại', 'theo', 'qua',
	'dọc', 'ngang', 'quanh',
	// article / lượng từ trước danh từ (Netflix: noun from article)
	'một', 'những', 'các', 'mỗi', 'mọi', 'vài', 'mấy', 'cái',
	// đại từ / danh xưng — tên gọi đi kèm (Netflix: subject pronoun; tên riêng)
	'tôi', 'bạn', 'ông', 'bà', 'anh', 'chị', 'em', 'cô', 'chú', 'bác', 'cậu',
	'hắn', 'nó', 'ta', 'họ', 'chúng', 'y', 'mình', 'ngài', 'thưa', 'tiểu'
])

// Từ KHÔNG được start dòng 2 (tách khỏi từ đứng trước — gap ngay trước nó =
// vi phạm): demonstrative đứng sau danh từ + particle cuối câu
const VI_NO_BREAK_BEFORE: ReadonlySet<string> = new Set([
	'này', 'kia', 'đó', 'nọ', 'ấy', 'nào',
	'đi', 'thôi', 'nhé', 'nhỉ', 'đấy', 'ạ', 'à', 'hả', 'hử', 'chứ', 'cơ'
])

// ── Phân lớp punctuation ────────────────────────────────────────────────────

const CLAUSE_PUNCT = new Set(['.', '!', '?', '…'])
const SOFT_PUNCT = new Set([',', ';', ':'])
// quote/bracket đóng có thể bám sau dấu câu — strip trước khi nhìn ký tự cuối
const TRAILING_NOISE = new Set(['"', "'", '\u201D', '\u2019', ')', ']', '\u300B', '\u300F'])

function bareWord(word: string): string {
	let w = word.toLowerCase()
	while (w.length > 1 && (TRAILING_NOISE.has(w[w.length - 1]) || CLAUSE_PUNCT.has(w[w.length - 1]) || SOFT_PUNCT.has(w[w.length - 1]))) {
		w = w.slice(0, -1)
	}
	return w
}

// Dòng/từ kết thúc clause punctuation `.?!…` (kể cả đóng quote bám sau)
export function endsWithClausePunct(word: string): boolean {
	let w = word
	while (w.length > 0 && TRAILING_NOISE.has(w[w.length - 1])) w = w.slice(0, -1)
	return w.length > 0 && CLAUSE_PUNCT.has(w[w.length - 1])
}

export function endsWithSoftPunct(word: string): boolean {
	let w = word
	while (w.length > 0 && TRAILING_NOISE.has(w[w.length - 1])) w = w.slice(0, -1)
	return w.length > 0 && SOFT_PUNCT.has(w[w.length - 1])
}

export function isConnector(word: string): boolean {
	return VI_CONNECTORS.has(bareWord(word))
}

// Gap giữa `left` và `right` có vi phạm no-break list không
export function isNoBreakViolation(left: string, right: string): boolean {
	return VI_NO_BREAK_AFTER.has(bareWord(left)) || VI_NO_BREAK_BEFORE.has(bareWord(right))
}

// ── breakCost cho cue-split DP (ticket: clause −50 / connector·phẩy −20 /
// thường 0 / vi phạm no-break +10⁶ — Phụ lục A). Ưu tiên: clause punct trên
// từ trái thắng mọi thứ (mệnh đề đã đóng — 'rồi.' không phải orphan 'rồi').
export function breakCostOf(left: string, right: string): number {
	if (endsWithClausePunct(left)) return -50
	if (isNoBreakViolation(left, right)) return 1_000_000
	if (endsWithSoftPunct(left) || isConnector(right)) return -20
	return 0
}

// ── Tầng của 1 gap (line split 4 tầng — thứ tự ưu tiên trong 1 gap) ─────────

export type GapTier = 1 | 2 | 3 | 4

export function classifyGap(left: string, right: string): GapTier {
	if (endsWithClausePunct(left)) return 1
	if (isNoBreakViolation(left, right)) return 4
	if (isConnector(right)) return 2
	return 3
}

// ── splitCueLines — chia cue text thành ≤ 2 dòng ≤ maxCharsPerLine ──────────

interface Candidate {
	line1: string
	line2: string
	diff: number // |len1 − len2| = Σ|line − avg| với 2 dòng
	bottomHeavy: boolean
	topWords: number // số từ dòng trên — cấm 1–2 từ
	tier: GapTier
}

function toCandidate(words: string[], cut: number): Candidate {
	const line1 = words.slice(0, cut + 1).join(' ')
	const line2 = words.slice(cut + 1).join(' ')
	const len1 = charLen(line1)
	const len2 = charLen(line2)
	return {
		line1,
		line2,
		diff: Math.abs(len1 - len2),
		bottomHeavy: len2 >= len1,
		topWords: cut + 1,
		tier: classifyGap(words[cut], words[cut + 1])
	}
}

// Chọn tốt nhất trong tầng: min diff, tie-break bottom-heavy, cuối cùng giữ
// thứ tự gap trái → phải (deterministic)
function pickBest(pool: Candidate[]): Candidate {
	let best = pool[0]
	for (const c of pool.slice(1)) {
		if (c.diff < best.diff) best = c
		else if (c.diff === best.diff && c.bottomHeavy && !best.bottomHeavy) best = c
	}
	return best
}

const MIN_TOP_WORDS = 3 // cấm dòng trên chỉ 1–2 từ (Netflix VN TTSG §11)

export function splitCueLines(text: string, maxCharsPerLine = 42): string[] {
	const normalized = normalizeText(text)
	if (charLen(normalized) <= maxCharsPerLine) return [normalized]
	const words = normalized.split(' ')

	// Mọi word gap → ứng viên; hard filter ≤ max mỗi dòng (research B2)
	const candidates: Candidate[] = []
	for (let cut = 0; cut < words.length - 1; cut++) {
		const c = toCandidate(words, cut)
		if (charLen(c.line1) > maxCharsPerLine || charLen(c.line2) > maxCharsPerLine) continue
		candidates.push(c)
	}
	// Không còn cách break trong từ (BBC: line break within word cấm) → 1 dòng dài
	if (candidates.length === 0) return [normalized]

	// Tầng 1→3: pool của tầng, bỏ ứng viên dòng trên 1–2 từ ("cấm"); tầng rỗng
	// → tầng kế (research B3/B4)
	for (const tier of [1, 2, 3] as const) {
		const pool = candidates.filter((c) => c.tier === tier && c.topWords >= MIN_TOP_WORDS)
		if (pool.length > 0) {
			const best = pickBest(pool)
			return [best.line1, best.line2]
		}
	}
	// Tầng 4 (last resort vi phạm no-break) — vẫn ưu tiên ≥ 3 từ dòng trên
	const clean = candidates.filter((c) => c.tier === 4 && c.topWords >= MIN_TOP_WORDS)
	if (clean.length > 0) {
		const best = pickBest(clean)
		return [best.line1, best.line2]
	}
	// Cùng lúc vi phạm + 1–2 từ dòng trên → chọn ứng viên balanced bất kỳ
	const best = pickBest(candidates)
	return [best.line1, best.line2]
}
