// Cue split DP (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A; rationale:
// research/subtitle-line-split-algorithms.md §5 bước A — SubtitleEdit
// TextPartition + GetBreakCost, Netflix TTSG, BBC §3.9).
//
// Số cue: n = max(ceil(len/ceiling), ceil(window/maxCueDuration)) với
// ceiling = 2 × maxCharsPerLine (84 mặc định). DP trên word gaps minimize
// Σ(len(cue) − target)² + breakCost — breakCost: clause −50 / connector·phẩy
// −20 / thường 0 / vi phạm no-break +10⁶ (Phụ lục A).
//
// "Syntax thắng cân bằng khi mâu thuẫn" (spec; Gerber-Morón & Szarkowska 2018 —
// preference mạnh nhất cho syntactic break): cost so theo LEXICOGRAPHIC tuple
// (số vi phạm no-break, −số clause break, −số connector break, Σ(len−target)²)
// — thứ tự lớp đúng bảng breakCost spec, balance chỉ định hạng khi syntax hòa.
// Capacity cứng len(cue) ≤ ceiling (trừ từ đơn lẻ dài hơn — unbreakable).
// Mọi phép đếm trên text NFC.
import { breakCostOf, charLen, normalizeText } from './line-split'

// ── Số cue ──────────────────────────────────────────────────────────────────

export function cueCount(
	textLen: number,
	windowSeconds: number,
	maxCueChars: number,
	maxCueDuration: number
): number {
	const byChars = Math.ceil(textLen / maxCueChars)
	const byWindow = Math.ceil(windowSeconds / maxCueDuration)
	return Math.max(1, byChars, byWindow)
}

// ── DP cost — lexicographic tuple ───────────────────────────────────────────

// [số vi phạm no-break, −số clause break, −số connector break, Σ(len − target)²]
type Cost = [number, number, number, number]

const ZERO: Cost = [0, 0, 0, 0]

function breakCostTuple(left: string, right: string): Cost {
	const cost = breakCostOf(left, right)
	if (cost >= 1_000_000) return [1, 0, 0, 0]
	if (cost <= -50) return [0, -1, 0, 0]
	if (cost <= -20) return [0, 0, -1, 0]
	return ZERO
}

function addCost(a: Cost, b: Cost): Cost {
	return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]
}

function lessCost(a: Cost, b: Cost): boolean {
	for (let i = 0; i < 4; i++) {
		if (a[i] !== b[i]) return a[i] < b[i]
	}
	return false
}

const INFEASIBLE: Cost = [Number.POSITIVE_INFINITY, 0, 0, 0]
const isInfeasible = (c: Cost): boolean => c[0] === Number.POSITIVE_INFINITY

// ── DP ──────────────────────────────────────────────────────────────────────

interface DpCell {
	cost: Cost
	prev: number // index từ cuối của cue trước (−1 khi cue 1)
}

// Chọn n−1 điểm cut trong m−1 word gaps của `words` (đã normalize). target =
// tổng chiều dài / n. hardCapacity: cue > maxCueChars bất khả thi trừ cue
// single-word; không path khả thi → relax capacity (re-run không ràng buộc).
function dpCut(words: string[], n: number, maxCueChars: number, hardCapacity: boolean): string[] | null {
	const m = words.length
	const lenAt = new Array<number>(m) // codepoint của từng từ
	let total = 0
	for (let i = 0; i < m; i++) {
		lenAt[i] = [...words[i]].length
		total += lenAt[i]
	}
	total += m - 1 // spaces
	const target = total / n

	// cueLen(start..end) có cache: O(1) từ prefix
	const prefix = new Array<number>(m + 1)
	prefix[0] = 0
	for (let i = 0; i < m; i++) prefix[i + 1] = prefix[i] + lenAt[i]
	const cueLen = (start: number, end: number): number => prefix[end + 1] - prefix[start] + (end - start)

	// dp[k][i] = cost tối ưu chia words[0..i] thành k cue
	const dp: Array<Array<Cost>> = []
	const choice: Array<Array<number>> = []
	for (let k = 0; k <= n; k++) {
		dp.push(new Array<Cost>(m).fill(INFEASIBLE))
		choice.push(new Array<number>(m).fill(-2))
	}

	const capacityOk = (start: number, end: number): boolean =>
		!hardCapacity || cueLen(start, end) <= maxCueChars || start === end // từ đơn — unbreakable

	for (let i = 0; i < m; i++) {
		if (!capacityOk(0, i)) continue
		dp[1][i] = [0, 0, 0, (cueLen(0, i) - target) ** 2]
		choice[1][i] = -1
	}
	for (let k = 2; k <= n; k++) {
		for (let i = k - 1; i < m; i++) {
			for (let j = k - 2; j < i; j++) {
				const prev = dp[k - 1][j]
				if (isInfeasible(prev)) continue
				if (!capacityOk(j + 1, i)) continue
				const cost = addCost(prev, breakCostTuple(words[j], words[j + 1]))
				cost[3] += (cueLen(j + 1, i) - target) ** 2
				if (lessCost(cost, dp[k][i])) {
					dp[k][i] = cost
					choice[k][i] = j
				}
			}
		}
	}

	if (isInfeasible(dp[n][m - 1])) return null
	// Backtrack cue boundaries
	const bounds: number[] = []
	let i = m - 1
	for (let k = n; k >= 1; k--) {
		bounds.push(i)
		i = choice[k][i]
	}
	bounds.reverse()
	const cues: string[] = []
	let start = 0
	for (const end of bounds) {
		cues.push(words.slice(start, end + 1).join(' '))
		start = end + 1
	}
	return cues
}

// Chia text thành n cue trên word gaps. n > số từ → clamp. Không path với
// capacity (từ đơn vượt ceiling) → relax capacity — chia vẫn phải xảy ra.
export function splitCueTexts(text: string, n: number, maxCueChars: number): string[] {
	const words = normalizeText(text).split(' ').filter((w) => w.length > 0)
	if (words.length === 0) return []
	const count = Math.min(Math.max(1, n), words.length)
	if (count === 1) return [words.join(' ')]
	const result = dpCut(words, count, maxCueChars, true) ?? dpCut(words, count, maxCueChars, false)
	return result ?? [words.join(' ')]
}

// ── Validate split LLM đánh dấu (spec: mỗi cue ≤ ceiling; hụt/vi phạm → DP) ──

// parts = textFinal.split(separator) từ polish LLM. Hợp lệ ⟺ sau trim không có
// part rỗng, đúng n part, mỗi part ≤ maxCueChars (NFC). Hợp lệ → cue texts;
// ngược lại → null (caller chạy DP repair/fallback).
export function validateCueMarks(parts: readonly string[], n: number, maxCueChars: number): string[] | null {
	const trimmed = parts.map((p) => normalizeText(p))
	if (trimmed.some((p) => p.length === 0)) return null
	if (trimmed.length !== n) return null
	if (trimmed.some((p) => charLen(p) > maxCueChars)) return null
	return trimmed
}
