// Line split + phân lớp word gap cho subtitles tiếng Việt (ticket 06 — spec
// pipeline-step-spec §4.6 + Phụ lục A; rationale: research/subtitle-line-split-algorithms.md
// — Netflix TTSG General + Vietnamese, SubtitleEdit TextSplit/GetBreakCost,
// BBC §3.4, Gerber-Morón & Szarkowska 2018; ticket 07c — golden 9 case review
// output thật project 08a61737: min-diff thuần cắt giữa compound/tên riêng).
//
// Split 2 dòng DETERMINISTIC — thứ tự ưu tiên tầng, dừng ở tầng đầu có ứng
// viên hợp lệ:
//   (1)   dòng 1 kết thúc clause punctuation `.?!…`
//   (2)   dòng 2 bắt đầu liên từ (liên từ đi cùng mệnh đề sau)
//   (2.5) dòng 1 kết thúc soft punctuation `,;:` — ranh giới mệnh đề bằng dấu
//         câu, ưu tiên trước word gap thường ("Lúc nguy nan, / …")
//   (3)   word gap thường — ít nhất 1 từ kề gap đa âm (từ mượn viết liền)
//   (3.5) word gap mono-pair — CẢ 2 từ liền kề đơn âm (1 syllable = 1 word
//         không dấu cách): đa số từ ghép Hán-Việt ghép từ đơn âm → gap ở đây
//         nghi phạm cắt giữa compound — penalty, không cấm absolute
//   (4)   last resort — sub-priority: vi phạm no-break list ('nobreak') →
//         cắt trong/ngay sau compound seed ('compound') → cắt trong termbase
//         term ('term'). Cấm cắt trong term kể cả khi imbalance — sub-pool
//         'term' chỉ dùng khi KHÔNG còn ứng viên nào khác.
// Trong tầng: min Σ|line − avg| (với 2 dòng = |len1 − len2|), tie-break
// bottom-heavy (line2 ≥ line1), CẤM để dòng trên 1–2 từ — RIÊNG tầng 2.5 cho
// phép 2 từ ("Phải biết," — lead marker sau dấu phẩy, golden case 5). Hard
// filter ≤ maxCharsPerLine (42) mỗi dòng trước khi chấm tầng.
//
// Term protection (07c cơ chế 1 — tên riêng đa token giờ nhận diện được QUA
// termbase, khác v1): splitCueLines nhận optional protected terms multi-word —
// call sites truyền vi của termbase hits (build_subtitles: hits theo segment
// zh; PATCH cue: đọc terms.json). Gap nằm TRONG 1 term match (cả 2 từ kề gap
// thuộc cùng 1 occurrence) → tầng 4 sub-pool 'term' — thua MỌI ứng viên tầng
// trên kể cả khi imbalance hơn. Terms thiếu/rỗng → không protection, không
// crash.
//
// Compound NGOÀI terms (07c cơ chế 3): seed list hardcode VI_KNOWN_COMPOUNDS
// ("phòng thủ", "đổ dồn", "bên cạnh", "huynh đệ"… — từ feedback review). Gap
// bên TRONG hoặc NGAY SAU 1 compound occurrence → tầng 4 sub-pool 'compound';
// occurrence bị term match phủ hoàn toàn thì nhường cho rule term (break SAU
// term là điểm mở — golden case 6/7/9). Danh sách seed tối thiểu, mở rộng dần
// theo review; project muốn chính xác hơn thêm term vào terms.json.
//
// Vietnamese no-break list TỰ DỰNG, hardcode trong source (spec chốt: "tự dựng
// hardcode trong source — v1 chỉ vi"): liên từ / trợ từ / giới từ / article +
// demonstrative / tên gọi — từ thuộc danh sách KHÔNG được đứng cuối dòng 1
// (tách khỏi từ theo sau) và particle KHÔNG được start dòng 2 (tách khỏi từ
// trước). Mọi phép đếm trên text NFC (research caveat 5.1).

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

// ── Compound seed list (ticket 07c — cơ chế 3) ──────────────────────────────

// Từ ghép song âm tiết phổ thông KHÔNG có trong termbase — seed từ feedback
// review output thật (cắt "phòng|thủ", "đổ|dồn", "bên|cạnh", "huynh|đệ").
// Gap bên trong hoặc ngay sau occurrence → tầng 4 sub-pool 'compound' (thua
// mọi tầng 1–3.5 và thua 'nobreak', chỉ thắng 'term'). KHÔNG chứa sub-span
// của termbase term (break sau term là điểm mở — "Chiến Vương | Ám Tộc").
export const VI_KNOWN_COMPOUNDS: ReadonlyArray<string> = [
	'phòng thủ', 'đổ dồn', 'bên cạnh', 'huynh đệ',
	'sát cánh', 'chiến đấu', 'chi chít', 'ôm chặt',
	'mặt mày', 'vặn vẹo', 'tích tụ', 'thân ảnh',
	// dub-quality 10 vòng verify — user review 254 cues project 833893c4: wrap
	// cắt giữa từ ghép (23 cue). 'pháp tắc'/'viên mãn' phủ biến thể ĐẢO trật tự
	// thuật ngữ ('Viên Mãn Pháp Tắc' — exact term 'Pháp Tắc Viên Mãn' miss match;
	// occurrence bị term phủ vẫn được skip như cũ)
	'ánh sáng', 'khổng lồ', 'điên cuồng', 'lặng lẽ', 'lập tức',
	'tung hoành', 'trái tim', 'cường giả', 'đồng loạt', 'gắng gượng',
	'cấp thấp', 'bản nguyên', 'thoáng chốc', 'nối nhau', 'rực cháy',
	'tóc gáy', 'càng lúc', 'pháp tắc', 'viên mãn',
	// vòng verify 2 (run 6 — 19 case còn lại do compound seed coverage): các cue
	// này wrap khi compound là ĐIỂM CẮT DUY NHẤT khả thi ≤ 42/dòng (protection
	// là penalty tier, không absolute) — seed mới giúp các run variance sau
	'tranh giành', 'sinh vật', 'bấy lâu', 'đặc quánh', 'rực rỡ',
	'hào quang', 'tinh tú', 'lan tỏa', 'bất ngờ', 'bốn phía',
	'nối tiếp', 'kịch chiến', 'vật thể', 'đậm đặc', 'năng lượng',
	'quỷ dị'
]

// ── Đơn âm (ticket 07c — cơ chế 3) ──────────────────────────────────────────

// Nguyên âm quốc ngữ lowercase (bareWord đã lowercase) gồm cả dấu
const VI_VOWELS = new Set(
	'aàáảãạăằắẳẵặâầấẩẫậeèéẻẽẹêềếểễệiìíỉĩịoòóỏõọôồốổỗộơờớởỡợuùúủũụưừứửữựyỳýỷỹỵ'
)

// Token đơn âm = 1 word không dấu cách (định nghĩa spec §4.6 — tiếng Việt viết
// mỗi âm tiết 1 token). Token đa âm viết liền thực tế chỉ còn từ mượn ("wifi",
// "karaoke", tên riêng Latin) — đếm run nguyên âm: mỗi âm tiết tiếng Việt có
// đúng 1 nucleus, glide y/o/u kề nucleus tự nhập cùng run ("quyền" 1 run —
// đơn âm; "wifi" 2 run — đa âm).
function isMonosyllabic(word: string): boolean {
	let runs = 0
	let inRun = false
	for (const ch of word) {
		if (VI_VOWELS.has(ch)) {
			if (!inRun) {
				runs++
				inRun = true
			}
		} else {
			inRun = false
		}
	}
	return runs <= 1
}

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

// Dòng/từ kết thúc soft punctuation `,;:` (kể cả đóng quote bám sau)
function endsWithSoftPunct(word: string): boolean {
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

// ── Protected phrases — termbase terms + compound seed (ticket 07c) ─────────

// Occurrence của 1 phrase multi-word trong dãy từ — word indexes [start, end]
// (inclusive)
interface PhraseOccurrence {
	start: number
	end: number
}

// So khớp exact token (bareWord: lowercase + strip punct bám) — "Ám Tộc," khớp
// term "Ám Tộc". Phrase < 2 từ bỏ qua (không thể straddle 1 gap). Mọi
// occurrence chồng lấp đều tính — gap nằm trong BẤT KỲ occurrence nào là
// protected.
function findPhraseOccurrences(words: string[], phrases: readonly string[]): PhraseOccurrence[] {
	const occurrences: PhraseOccurrence[] = []
	for (const phrase of phrases) {
		const tokens = normalizeText(phrase)
			.split(' ')
			.map((t) => bareWord(t))
			.filter((t) => t.length > 0)
		if (tokens.length < 2) continue
		for (let s = 0; s + tokens.length <= words.length; s++) {
			let match = true
			for (let k = 0; k < tokens.length; k++) {
				if (bareWord(words[s + k]) !== tokens[k]) {
					match = false
					break
				}
			}
			if (match) occurrences.push({ start: s, end: s + tokens.length - 1 })
		}
	}
	return occurrences
}

// Cut indexes protected theo loại: termCuts — gap nằm TRONG term occurrence
// (cả 2 từ kề gap thuộc cùng 1 match); compoundCuts — gap nằm trong occurrence
// compound seed; compoundTailCuts — gap NGAY SAU occurrence compound (compound
// còn nguyên nhưng bị tách khỏi phần theo sau). Compound occurrence bị term
// match phủ hoàn toàn → bỏ qua (rule term thắng — break sau term là điểm mở).
function protectedCuts(
	words: string[],
	terms: readonly string[]
): { termCuts: Set<number>; compoundCuts: Set<number>; compoundTailCuts: Set<number> } {
	const termOccs = findPhraseOccurrences(words, terms)
	const compoundOccs = findPhraseOccurrences(words, VI_KNOWN_COMPOUNDS)
	const termCuts = new Set<number>()
	for (const o of termOccs) {
		for (let cut = o.start; cut < o.end; cut++) termCuts.add(cut)
	}
	const compoundCuts = new Set<number>()
	const compoundTailCuts = new Set<number>()
	for (const o of compoundOccs) {
		if (termOccs.some((t) => t.start <= o.start && o.end <= t.end)) continue
		for (let cut = o.start; cut < o.end; cut++) compoundCuts.add(cut)
		if (o.end < words.length - 1) compoundTailCuts.add(o.end)
	}
	return { termCuts, compoundCuts, compoundTailCuts }
}

// ── Tầng của 1 gap (line split — thứ tự ưu tiên trong 1 gap) ─────────────────

export type GapTier = 1 | 2 | 2.5 | 3 | 3.5 | 4

// Loại vi phạm tầng 4 (sub-priority khi last resort): 'nobreak' — vi phạm
// no-break list; 'compound' — cắt trong/ngay sau compound seed; 'term' — cắt
// trong termbase term (cấm tuyệt đối trừ khi không còn lựa chọn nào)
export type ViolationKind = 'none' | 'nobreak' | 'compound' | 'term'

export function classifyGap(left: string, right: string): GapTier {
	if (endsWithClausePunct(left)) return 1
	if (isNoBreakViolation(left, right)) return 4
	if (isConnector(right)) return 2
	if (endsWithSoftPunct(left)) return 2.5
	if (isMonosyllabic(bareWord(left)) && isMonosyllabic(bareWord(right))) return 3.5
	return 3
}

// ── splitCueLines — chia cue text thành ≤ 2 dòng ≤ maxCharsPerLine ──────────

interface Candidate {
	line1: string
	line2: string
	diff: number // |len1 − len2| = Σ|line − avg| với 2 dòng
	bottomHeavy: boolean
	topWords: number // số từ dòng trên — cấm 1–2 từ (riêng tầng 2.5 cho phép 2)
	tier: GapTier
	violation: ViolationKind // chỉ meaningful ở tier 4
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
		tier: classifyGap(words[cut], words[cut + 1]),
		violation: 'none'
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

export function splitCueLines(
	text: string,
	maxCharsPerLine = 42,
	protectedTerms: readonly string[] = []
): string[] {
	const normalized = normalizeText(text)
	if (charLen(normalized) <= maxCharsPerLine) return [normalized]
	const words = normalized.split(' ')
	const { termCuts, compoundCuts, compoundTailCuts } = protectedCuts(words, protectedTerms)

	// Mọi word gap → ứng viên; hard filter ≤ max mỗi dòng (research B2).
	// Protection override (07c): gap trong term → sub-pool 'term'; gap trong /
	// ngay sau compound → sub-pool 'compound' — cả hai rớt xuống tầng 4, thua
	// MỌI ứng viên tầng 1–3.5 kể cả khi imbalance hơn.
	const candidates: Candidate[] = []
	for (let cut = 0; cut < words.length - 1; cut++) {
		const c = toCandidate(words, cut)
		if (charLen(c.line1) > maxCharsPerLine || charLen(c.line2) > maxCharsPerLine) continue
		if (termCuts.has(cut)) {
			c.tier = 4
			c.violation = 'term'
		} else if (
			(c.tier === 2.5 || c.tier === 3 || c.tier === 3.5) &&
			(compoundCuts.has(cut) || compoundTailCuts.has(cut))
		) {
			c.tier = 4
			c.violation = 'compound'
		} else if (c.tier === 4) {
			c.violation = 'nobreak'
		}
		candidates.push(c)
	}
	// Không còn cách break trong từ (BBC: line break within word cấm) → 1 dòng dài
	if (candidates.length === 0) return [normalized]

	// Tầng 1→3.5: pool của tầng, bỏ ứng viên dòng trên dưới ngưỡng ("cấm" —
	// riêng tầng 2.5 cho phép 2 từ: lead marker sau dấu phẩy); tầng rỗng →
	// tầng kế (research B3/B4)
	for (const tier of [1, 2, 2.5, 3, 3.5] as const) {
		const minTopWords = tier === 2.5 ? 2 : MIN_TOP_WORDS
		const pool = candidates.filter((c) => c.tier === tier && c.topWords >= minTopWords)
		if (pool.length > 0) {
			const best = pickBest(pool)
			return [best.line1, best.line2]
		}
	}
	// Tầng 4 last resort — sub-priority 'nobreak' → 'compound' → 'term': cắt
	// trong tên riêng (term) là lựa chọn cuối cùng tuyệt đối; vẫn ưu tiên ≥ 3 từ
	// dòng trên
	for (const kind of ['nobreak', 'compound', 'term'] as const) {
		const pool = candidates.filter((c) => c.violation === kind && c.topWords >= MIN_TOP_WORDS)
		if (pool.length > 0) {
			const best = pickBest(pool)
			return [best.line1, best.line2]
		}
	}
	// Cùng lúc vi phạm + 1–2 từ dòng trên → chọn ứng viên balanced bất kỳ
	const best = pickBest(candidates)
	return [best.line1, best.line2]
}
