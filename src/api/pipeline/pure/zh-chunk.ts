// Chunker split-first (ticket build-subtitles-refactor 03 — spec chốt trong
// .scratch/build-subtitles-refactor/issues/03-chunking-spec.md; đối chiếu
// VideoLingo `main` @ d2d5a046 + OpenCreator). Cắt timeline tiếng nguồn zh
// thành chunks cue-sized TRƯỚC khi polish — 1 chunk = 1 cue, DP repair trên
// bản dịch (cue-split.ts) biến mất ở pipeline mới.
//
// Canonical zh = concat(word.text + word.punctuation) — punctuation ASR gắn
// sau word đứng trước, rebuild khớp 100% segment.text (data thật 08a61737).
// Chunker cắt trên canonical và giữ bookkeeping word index → mapping chunk →
// wordRange BY CONSTRUCTION (không substring matching + SequenceMatcher như VL
// get_sentence_timestamps — cắt và mapping cùng chỗ). Chưa khớp là bug chứ
// không phải guess: concat text các chunk phải == canonical.
//
// Caps (chunk sạch khi thỏa CẢ hai):
//   duration  words[iEnd].end − words[iStart].start ≤ maxCueDuration — hard
//             từ timestamps (VL không có cap duration ở subtitle stage; mình
//             thêm vì config đóng băng + timing sẽ clamp y vậy → by-construction)
//   chars     MAX_ZH_CHARS_PER_CUE ≈ ceiling vi 84 (2×maxCharsPerLine) / ratio
//             giãn nở zh→vi 4.5 — ratio đo trên literal project thật 08a61737
//             4.38 + buffer 3%. SỐ TUNE BẰNG GOLDEN TEST (ticket 08), không
//             config key — cùng pattern Phụ lục A.
//
// Ranh giới greedy (OpenCreator-style; VL cắt comma qua spacy parser S+V —
// không copy được vì cấm thêm dependency, điều kiện "cắt phải có nghĩa" chuyển
// vào LLM split): quét tích lũy words theo duration cap; over-cap chars → đóng
// tại punct gần nhất phía sau mà chunk đầu vẫn ≤ cap (tier nào cũng được —
// `。！？…` `，；` `、：`). Không punct dùng được → trả NGUYÊN chunk kèm flag
// overCapNoPunct: stage gọi LLM split (pattern [br] VL, map bằng word indices —
// applyLlmSplit), fail → mechanicalSplitChunk. Không cắt theo word-gap (data
// thật: 0 gap > 50ms). Không bao giờ cắt trong word — words là atom (median
// 2 chars), số/abbrev nguyên word được protect theo cách đó.
//
// Merge chunk ngắn (OpenCreator-style — khác VL-strict vốn không merge duration
// ở subtitle stage): duration < minCueDuration → merge sang chunk KẾ (chunk
// cuối lùi về trước) khi merged vẫn thỏa caps; chunk punctuation-only merge về
// chunk TRƯỚC (rule VL). Lý do không VL-strict: cap 18 tạo chunk cuối ngắn
// thường xuyên + words gap 0 nên extension-end cue giữa segment đè ngay cue kế
// (vi phạm anti-đè toàn cục — charting #3).
//
// Segment thiếu words[] → stage gọi synthesizeWords (cùng module — pattern VL
// _2_asr fallback: cắt text theo punctuation thành tokens, timing proportional
// theo ký tự trong segment window, spec 03 điểm 1) rồi gọi chunker — chunker
// chỉ làm việc trên words.
//
// charBudgetVi = floor(cps × chunkDur × CHAR_BUDGET_FACTOR) — budget polish
// per chunk (ticket 04 consume). Module PURE — LLM call do stage orchestrate.
// Mọi phép đếm NFC. Wire vào stage build_subtitles (ticket 07 — phase chunk).
import { charLen } from './line-split'
import type { TranscriptSegment, TranscriptWord } from '../types'

// ── Hằng số thuật toán (Phụ lục A — hardcode, không config) ─────────────────

// Ceiling zh chars/cue = floor(ceiling vi 84 / ratio giãn nở 4.38 đo trên
// literal data thật 08a61737) = 19. Khởi điểm 18 (ratio 4.5 + buffer) — golden
// test ticket 08 chứng minh 18 chặn mất 1 cắt comma có nghĩa (seg-006: comma
// tại cumulative 19 chars, expected vi 19×4.38 = 83 ≤ 84 vẫn an toàn) → tune
// lên 19. Cap này chỉ là driver granularity/rhythm; display ceiling 84 được
// polish budget (cps×dur×1.0, dur ≤ 4.2s ⟹ budget ≤ 84) re-enforce.
export const MAX_ZH_CHARS_PER_CUE = 19
// charBudgetVi = floor(cps × chunkDur × 1.0) — factor 1.0 (07b pivot
// quality-first: bỏ đệm 0.9 ép fit — prompt cấm đốt ý để vừa chữ, budget khớp
// cps 20 = ngưỡng flag ⟹ fit ⟺ đọc kịp SDH; charting update post-ship 2026-12-13)
export const CHAR_BUDGET_FACTOR = 1.0

// Fragment merge (dub-quality 10 — pattern VL fill-to-line): chunk zh mảnh là
// cue cụt ngữ nghĩa dù duration đạt minCueDuration ("可是现在。" 1.7s vẫn cụt —
// ASR cắt theo pause). Hardcode Phụ lục A, không config.
export const SHORT_CHUNK_CHARS = 8 // ≤ 8 ký tự zh (kể cả punctuation) = mảnh
// Cap ghép mảnh với neighbor — MỘT cap cho mọi vị trí (lead-in đầu segment hay
// mid/tail): 22/26 ban đầu còn chừa lại 3 fragment thật project 833893c4 (tổng
// 24–27: "轰的一声，"+19, "而另一边，"+22, lead 21+tail 5). 28 zh ≈ 123 vi
// pessimistic (ratio 4.38 term-dense) nhưng bản dịch cue này ngắn gọn hơn hẳn
// và budget polish (cps × dur) re-enforce hiển thị thật.
export const FRAG_MERGED_MAX_CHARS = 28

const EPS = 1e-9

// Tầng punct — dùng cho greedy cut eligibility + isPunctOnly (greedy đóng tại
// punct gần nhất bất kể tier — ticket 03 spec điểm 3)
const ZH_PUNCT = new Set(['。', '！', '？', '…', '，', '；', '、', '：'])

// ── Shapes ──────────────────────────────────────────────────────────────────

export interface ChunkConstraints {
	maxCueDuration: number
	minCueDuration: number
	cps: number
}

// 1 chunk = 1 cue tương lai — timing (ticket 05) lấy words[iStart].start →
// words[iEnd].end (punctuation không có timing, bám sau word)
export interface ZhChunk {
	text: string // canonical substring (gồm punctuation cuối —.semantic info cho polish prompt)
	wordRange: readonly [number, number] // inclusive — index vào segment.words
	window: { start: number; end: number }
	charBudgetVi: number // budget polish per chunk (ticket 04)
	overCapNoPunct: boolean // vi phạm caps, không có punct để cắt — stage PHẢI resolve
	// (LLM split → applyLlmSplit; fail → mechanicalSplitChunk) trước khi dùng
}

// ── Canvas — canonical text + prefix offsets (codepoint NFC) ────────────────

interface ZhCanvas {
	canonical: string
	charStart: number[] // offset ký tự ĐẦU của word i trong canonical
	lenAt: number[] // codepoint của word i (text + punctuation)
}

function canvasOf(words: readonly TranscriptWord[]): ZhCanvas {
	const charStart: number[] = []
	const lenAt: number[] = []
	let offset = 0
	for (const word of words) {
		const piece = word.text + (word.punctuation ?? '')
		charStart.push(offset)
		lenAt.push([...piece].length)
		offset += lenAt[lenAt.length - 1]
	}
	return { canonical: words.map((w) => w.text + (w.punctuation ?? '')).join(''), charStart, lenAt }
}

const chunkChars = (canvas: ZhCanvas, i: number, j: number): number =>
	canvas.charStart[j] + canvas.lenAt[j] - canvas.charStart[i]

const windowDur = (words: readonly TranscriptWord[], i: number, j: number): number =>
	words[j].end - words[i].start

function buildChunk(
	words: readonly TranscriptWord[],
	canvas: ZhCanvas,
	i: number,
	j: number,
	constraints: ChunkConstraints,
	overCapNoPunct: boolean,
): ZhChunk {
	const text = canvas.canonical.slice(canvas.charStart[i], canvas.charStart[j] + canvas.lenAt[j])
	const window = { start: words[i].start, end: words[j].end }
	const dur = Math.max(0, window.end - window.start)
	return {
		text,
		wordRange: [i, j],
		window,
		charBudgetVi: Math.floor(constraints.cps * dur * CHAR_BUDGET_FACTOR),
		overCapNoPunct,
	}
}

// ── Chunker — greedy punct tiers + caps kép ─────────────────────────────────

export function chunkZhSegment(segment: TranscriptSegment, constraints: ChunkConstraints): ZhChunk[] {
	const words = segment.words ?? []
	const n = words.length
	if (n === 0) return []
	const canvas = canvasOf(words)
	const chunks: ZhChunk[] = []
	let i = 0
	while (i < n) {
		// j = word cuối kéo được theo duration cap (chars có thể vượt — punct đóng sau)
		let j = i
		while (j + 1 < n && windowDur(words, i, j + 1) <= constraints.maxCueDuration + EPS) j++
		if (chunkChars(canvas, i, j) <= MAX_ZH_CHARS_PER_CUE) {
			// Duration-bound giữa segment (speech chậm) mà chars vừa — kéo cut về
			// punct gần nhất nếu cả 2 mảnh đều ≥ minCueDuration: tránh cắt giữa
			// clause ở ranh giới 7s khi có comma hợp lệ gần đó. Segment hết (j = n−1)
			// giữ nguyên — không fragment segment ngắn có punct dưới cap.
			let close = j
			if (j + 1 < n) {
				for (let k = j - 1; k >= i; k--) {
					if ((words[k].punctuation ?? '').length === 0) continue
					if (
						chunkChars(canvas, i, k) <= MAX_ZH_CHARS_PER_CUE &&
						windowDur(words, i, k) >= constraints.minCueDuration - EPS &&
						windowDur(words, k + 1, j) >= constraints.minCueDuration - EPS
					) {
						close = k
						break
					}
				}
			}
			chunks.push(buildChunk(words, canvas, i, close, constraints, false))
			i = close + 1
			continue
		}
		// over-cap chars → punct gần nhất phía sau mà chunk đầu vẫn ≤ cap (duyệt
		// từ trên xuống; chars(i..k) tăng theo k nên punct đầu đạt điều kiện là
		// punct cuối dùng được)
		let cut = -1
		for (let k = j - 1; k >= i; k--) {
			if ((words[k].punctuation ?? '').length === 0) continue
			if (chunkChars(canvas, i, k) <= MAX_ZH_CHARS_PER_CUE) {
				cut = k
				break
			}
		}
		if (cut >= 0) {
			chunks.push(buildChunk(words, canvas, i, cut, constraints, false))
			i = cut + 1
		} else {
			// không punct dùng được (punct đầu nằm sau cap boundary, hoặc word đơn
			// unbreakable) — nguyên chunk + flag; stage resolve (LLM → mechanical)
			chunks.push(buildChunk(words, canvas, i, j, constraints, true))
			i = j + 1
		}
	}
	return chunks
}

// ── LLM split — stage gọi LLM cho chunk flagged, map về bằng word indices ───

// cutBefore: word index cắt TRƯỚC word đó (piece trước kết thúc ở word
// cutBefore[k] − 1) — strictly increasing, mỗi cái trong (wordRange[0],
// wordRange[1]]. Mọi piece phải ≤ cap (single-word piece được miễn —
// unbreakable) else null → stage fallback mechanical. Piece duration ≤ chunk
// duration ≤ maxCueDuration by construction (contiguous sub-range). Ticket 07:
// bounds trước đây inclusive-end (cắt SAU word cuts[k]) — lệch doc comment và
// vỡ ở cut = wordRange[1] (piece rỗng); sửa về cut-before đúng contract.
export function applyLlmSplit(
	chunk: ZhChunk,
	words: readonly TranscriptWord[],
	cutBefore: readonly number[],
	constraints: ChunkConstraints,
): ZhChunk[] | null {
	if (!chunk.overCapNoPunct) return null
	const [i0, j0] = chunk.wordRange
	const cuts = [...cutBefore]
	for (let idx = 0; idx < cuts.length; idx++) {
		if (cuts[idx] <= i0 || cuts[idx] > j0) return null
		if (idx > 0 && cuts[idx] <= cuts[idx - 1]) return null
	}
	if (cuts.length === 0) return null
	const canvas = canvasOf(words)
	const ends = [cuts[0] - 1, ...cuts.slice(1).map((c) => c - 1), j0]
	const pieces: ZhChunk[] = []
	let a = i0
	for (const b of ends) {
		if (chunkChars(canvas, a, b) > MAX_ZH_CHARS_PER_CUE && b > a) return null
		pieces.push(buildChunk(words, canvas, a, b, constraints, false))
		a = b + 1
	}
	return pieces
}

// ── Mechanical fallback — cắt tại word boundary proportional ────────────────

// Chia đều theo parts = max(ceil(chars/cap), ceil(dur/maxDur)): đi tích lũy,
// đóng piece khi đạt target chars hoặc thêm word kế sẽ vượt cap. KHÔNG cần
// preference BREAK_MARKS của VL: chunk flag ⟺ không có punct dùng được dưới
// cap từ đầu chunk, nên mọi punct trong chunk đều nằm quá sâu để đóng hợp lệ
// — cắt proportional tại word boundary là lựa chọn duy nhất còn lại. Piece đơn
// word vượt cap (unbreakable — ASR anomaly) giữ nguyên flag. Nếu chunk không
// flag → trả nguyên (no-op an toàn cho stage gọi mù).
export function mechanicalSplitChunk(
	chunk: ZhChunk,
	words: readonly TranscriptWord[],
	constraints: ChunkConstraints,
): ZhChunk[] {
	if (!chunk.overCapNoPunct) return [chunk]
	const [i0, j0] = chunk.wordRange
	if (i0 === j0) return [chunk] // word đơn — không cắt được trong word
	const canvas = canvasOf(words)
	const total = chunkChars(canvas, i0, j0)
	const parts = Math.max(
		1,
		Math.ceil(total / MAX_ZH_CHARS_PER_CUE),
		Math.ceil(windowDur(words, i0, j0) / constraints.maxCueDuration),
	)
	const target = Math.ceil(total / parts)
	const pieces: ZhChunk[] = []
	let i = i0
	let acc = 0
	for (let j = i0; j <= j0; j++) {
		acc += canvas.lenAt[j]
		const isLast = j === j0
		const nextLen = isLast ? 0 : canvas.lenAt[j + 1]
		if (acc >= target || isLast || acc + nextLen > MAX_ZH_CHARS_PER_CUE) {
			const piece = buildChunk(words, canvas, i, j, constraints, acc > MAX_ZH_CHARS_PER_CUE)
			pieces.push(piece)
			i = j + 1
			acc = 0
		}
	}
	return pieces
}

// ── Merge chunk ngắn ────────────────────────────────────────────────────────

const isTiny = (chunk: ZhChunk, constraints: ChunkConstraints): boolean =>
	chunk.window.end - chunk.window.start < constraints.minCueDuration - EPS

// Chunk mảnh về chars — độc lập với duration (khác isTiny): cue cụt ngữ nghĩa
// dù speech đủ chậm ("可是现在。" 1.7s vẫn cụt)
const isShort = (chunk: ZhChunk): boolean => charLen(chunk.text) <= SHORT_CHUNK_CHARS

const isPunctOnly = (text: string): boolean =>
	[...text.normalize('NFC')].length > 0 && [...text.normalize('NFC')].every((ch) => ZH_PUNCT.has(ch))

function mergeTwo(a: ZhChunk, b: ZhChunk, constraints: ChunkConstraints): ZhChunk {
	return {
		text: a.text + b.text,
		wordRange: [a.wordRange[0], b.wordRange[1]],
		window: { start: a.window.start, end: b.window.end },
		charBudgetVi: Math.floor(
			constraints.cps * Math.max(0, b.window.end - a.window.start) * CHAR_BUDGET_FACTOR,
		),
		overCapNoPunct: a.overCapNoPunct || b.overCapNoPunct,
	}
}

const mergedOk = (a: ZhChunk, b: ZhChunk, constraints: ChunkConstraints): boolean => {
	if (b.window.end - a.window.start > constraints.maxCueDuration + EPS) return false
	const total = charLen(a.text) + charLen(b.text)
	if (total <= MAX_ZH_CHARS_PER_CUE) return true
	// Fragment slack (dub-quality 10): 1 trong 2 chunk mảnh (≤ SHORT_CHUNK_CHARS)
	// được ghép tới FRAG_MERGED_MAX_CHARS. Merge không làm cps vượt quá trung
	// bình trọng số theo duration của 2 chunk gốc, và budget merged = cps × dur
	// (mergeTwo) re-enforce hiển thị.
	return (
		Math.min(charLen(a.text), charLen(b.text)) <= SHORT_CHUNK_CHARS &&
		total <= FRAG_MERGED_MAX_CHARS
	)
}

export function mergeShortChunks(chunks: readonly ZhChunk[], constraints: ChunkConstraints): ZhChunk[] {
	const result: ZhChunk[] = []
	for (let idx = 0; idx < chunks.length; idx++) {
		let c = chunks[idx]
		// punctuation-only → merge về chunk TRƯỚC (rule VL "nối vào dòng trước")
		while (isPunctOnly(c.text) && result.length > 0) {
			const prev = result[result.length - 1]
			if (!mergedOk(prev, c, constraints)) break
			result[result.length - 1] = mergeTwo(prev, c, constraints)
			c = result[result.length - 1]
		}
		// duration-tiny → merge sang KẾ (OpenCreator forward)
		while (isTiny(c, constraints) && idx + 1 < chunks.length) {
			const next = chunks[idx + 1]
			if (!mergedOk(c, next, constraints)) break
			c = mergeTwo(c, next, constraints)
			idx++
		}
		// vẫn tiny (chunk cuối, hoặc merge kế thất bại vì caps) → lùi về trước
		if (isTiny(c, constraints) && result.length > 0) {
			const prev = result[result.length - 1]
			if (mergedOk(prev, c, constraints)) {
				result[result.length - 1] = mergeTwo(prev, c, constraints)
				continue
			}
		}
		// Fragment merge (dub-quality 10): chunk mảnh về chars → merge KẾ trước
		// (đọc tiếp tự nhiên — VL fill-to-line), hết → lùi về TRƯỚC
		while (isShort(c) && idx + 1 < chunks.length) {
			if (!mergedOk(c, chunks[idx + 1], constraints)) break
			c = mergeTwo(c, chunks[idx + 1], constraints)
			idx++
		}
		if (isShort(c) && result.length > 0) {
			const prev = result[result.length - 1]
			if (mergedOk(prev, c, constraints)) {
				result[result.length - 1] = mergeTwo(prev, c, constraints)
				continue
			}
		}
		result.push(c)
	}
	return result
}

// ── Synthesize words — fallback segment thiếu words[] (spec 03 điểm 1) ──────

// Pattern VL _2_asr fallback: cắt segment.text theo punctuation thành tokens
// (punctuation gắn sau token đứng trước — cùng convention ASR words), timing
// PROPORTIONAL THEO KÝ TỰ trong segment window [start, end] — words kế tiếp
// dùng chung biên (end[i] = start[i+1]). Chunker chỉ làm việc trên words →
// stage gọi hàm này trước chunkZhSegment khi transcript thiếu words[]. Text
// rỗng → [] (upstream anomaly — caller quyết throw). confidence null: không
// phải timestamps ASR thật.
export function synthesizeWords(segment: TranscriptSegment): TranscriptWord[] {
	const text = segment.text.normalize('NFC').replace(/\s+/g, '')
	if ([...text].length === 0) return []
	const tokens: Array<{ text: string; punctuation: string }> = []
	let current = ''
	for (const ch of [...text]) {
		if (ZH_PUNCT.has(ch)) {
			tokens.push({ text: current, punctuation: ch })
			current = ''
		} else {
			current += ch
		}
	}
	if (current.length > 0) tokens.push({ text: current, punctuation: '' })
	const lens = tokens.map((t) => [...(t.text + t.punctuation)].length)
	const total = lens.reduce((a, b) => a + b, 0)
	const dur = Math.max(0, segment.end - segment.start)
	const words: TranscriptWord[] = []
	let acc = 0
	for (const [i, token] of tokens.entries()) {
		const start = segment.start + dur * (acc / total)
		acc += lens[i]
		words.push({
			text: token.text,
			start,
			end: segment.start + dur * (acc / total),
			punctuation: token.punctuation,
			confidence: null,
		})
	}
	return words
}
