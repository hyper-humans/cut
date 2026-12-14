// Pure fit algorithm dub_fit (pipeline-step-spec §4.10 — ticket 07 + dub-rhythm
// 02 — port tinh hoa creator app/steps/dubbing.py node 10): chunk theo gap →
// 1 speed per chunk (band accept/max, grid 0.05) → anchor placement (line
// start = max(prevEnd, cue anchor) — không overlap by construction, giữ nhịp
// nghỉ gốc khi còn vừa) → vẫn tràn dù maxSpeed → truncate TỪ CUỐI + fade 50ms
// + OVER_WINDOW. Flags mềm — không halt. Ghép 1 pass ffmpeg filter_complex
// (adelay per line + amix trên base silence). Pure — executor
// (stages/dub-fit.ts) lo ffmpeg. Spec chi tiết: .scratch/dub-rhythm/spec.md.
import type { DubFitFlag, DubFitReportEntry } from '../types'

export interface FitChunkConfig {
	chunkGap: number // gap ≥ chunkGap giữa 2 unit → chunk boundary (creator cut_off)
	speedTolerance: number // bleed chấp nhận — deadline chunk = windowEnd cuối + tolerance
	acceptSpeed: number // speed tối đa "chấp nhận được" không cần can thiệp (creator accept)
	maxSpeed: number // trần atempo (creator max)
}

// 1 line fit — input từ plan (anchor = cue.start) + manifest (realDur đo thật)
export interface FitLineInput {
	unitId: string
	cueId: string
	anchor: number // cue.start — mốc sớm nhất line được phát (s)
	realDur: number // giây, đo từ wav thật (manifest dub_tts)
}

// 1 unit fit — window = speech window của unit trên timeline
export interface FitUnitInput {
	unitId: string
	windowStart: number
	windowEnd: number
	lines: FitLineInput[]
}

// 1 line đã đặt — placed interval là nguồn duck regions mux_dub (dub-rhythm 03)
export interface PlacedLine {
	unitId: string
	cueId: string
	start: number
	end: number
	realDur: number
	fittedDur: number // realDur / speed; truncated → keep sau cắt (tối thiểu 10ms)
	truncated: boolean
	driftOver: boolean // start trễ quá δ sau anchor sau mọi repair (dub-sync)
}

export interface ChunkFitResult {
	speed: number // 1 speed cho cả chunk (creator _process_chunk); ceil grid 0.05; clamp [1.0, maxSpeed]
	fast: boolean // speed > acceptSpeed (creator grade 1 — warn, không halt)
	flags: DubFitFlag[] // cấp chunk: FAST + TRUNCATED/OVER_WINDOW khi cắt
	lines: PlacedLine[]
}

const EPS = 1e-9
const MIN_KEEP_SECONDS = 0.01 // creator: keep ≤ 10ms → silence 10ms (merge không vỡ)
// Line được phép trễ tối đa DRIFT_TOLERANCE sau cue.start của nó — sub–tiếng
// lệch trong ngưỡng này không cảm nhận được (dub-rhythm 02 v2 — user feedback:
// placement v1 chỉ ràng buộc deadline cuối chunk làm line giữa chunk trôi
// 0.66–0.9s, sub đổi mà tiếng câu trước còn đọc). Phụ lục A hardcode.
const DRIFT_TOLERANCE_SECONDS = 0.3

// Ceil bước 0.05 (Phụ lục A) — đảm bảo ràng buộc drift/deadline còn đứng sau
// round (round-nearest có thể undershoot); trừ EPS phòng float 1.15/0.05 =
// 22.999…→ ceil 23 đúng, 23.0000004 không có vì input đã qua các phép an toàn
function ceilSpeed(raw: number): number {
	return Math.ceil(raw / 0.05 - EPS) / 20
}

// ── chunkifyUnits — boundary tại gap ≥ chunkGap (creator `cut_off`) ──────────
// Gap = windowStart unit kế − windowEnd unit hiện tại; unit đầu chunk mới khi
// khoảng nghỉ trước nó đủ lớn — nghỉ đó giữ nguyên tuyệt đối (biên tự nhiên).
export function chunkifyUnits(units: readonly FitUnitInput[], chunkGap: number): FitUnitInput[][] {
	const chunks: FitUnitInput[][] = []
	let current: FitUnitInput[] = []
	for (const unit of units) {
		if (current.length > 0 && unit.windowStart - current[current.length - 1].windowEnd >= chunkGap) {
			chunks.push(current)
			current = []
		}
		current.push(unit)
	}
	if (current.length > 0) chunks.push(current)
	return chunks
}

// Deadline chunk = windowEnd unit cuối + speedTolerance (bleed vào nghỉ sau
// chunk được chấp nhận — creator chunk_end = end + tolerance; nghỉ ≥ chunkGap
// phía sau vẫn còn nguyên phần lớn).
function chunkDeadline(chunk: readonly FitUnitInput[], config: FitChunkConfig): number {
	return chunk[chunk.length - 1].windowEnd + config.speedTolerance
}

// Đặt toàn bộ lines của chunk tại 1 speed — anchored: start = max(prevEnd,
// anchor) — không overlap by construction, nhịp nghỉ gốc giữ nguyên khi còn
// vừa (DRIFT budget trực tiếp trả cho pause). Không truncate ở bước này.
function placeLines(chunk: readonly FitUnitInput[], speed: number): PlacedLine[] {
	const placed: PlacedLine[] = []
	let prevEnd = Number.NEGATIVE_INFINITY
	for (const unit of chunk) {
		for (const line of unit.lines) {
			const start = Math.max(prevEnd, line.anchor)
			const fittedDur = line.realDur / speed
			placed.push({
				unitId: line.unitId,
				cueId: line.cueId,
				start,
				end: start + fittedDur,
				realDur: line.realDur,
				fittedDur,
				truncated: false,
				driftOver: false
			})
			prevEnd = start + fittedDur
		}
	}
	return placed
}

// ── fitChunk — least-drift speed (dub-rhythm 02 v3: sync sub–tiếng) ──────────
// Tốc độ CHUNG của chunk (creator _process_chunk) theo 2 nhóm ràng buộc phân
// quyền, ceil lên grid 0.05:
// 1. DRIFT (sync sub–tiếng) — line j bắt đầu không trễ quá δ sau anchor của nó:
//    speed ≥ cumRealDur(k..j−1) / (anchor_j − anchor_k + δ) với mọi cặp (k, j).
//    CHỈ được đẩy tới acceptSpeed — cue zh dày (gap 0.04s, speech 2.6s) cho
//    need vô hạn; vượt accept → các line đó xếp hàng (drift tích luỹ), chấp
//    nhận vì slot vốn không đủ ở MỌI speed ≤ accept.
// 2. DEADLINE (fit) — điều kiện khả thi không cắt: tổng speech đọc LIÊN TIẾP
//    từ anchor đầu phải xong trước deadline: speed ≥ chunkRealDur /
//    (deadline − anchor_0). (Suffix per-anchor v2.2 sai — 1 line biên slot 0.59s
//    cho need 2.05× đẩy cả chunk 36s lên 1.4 dù chỉ cần 1.05.) Được đẩy tới
//    maxSpeed.
// speed = max(min(ceil(sync), accept), min(ceil(fit), max)).
// Placement anchored max(prevEnd, anchor) → vẫn tràn deadline: SHIFT-LEFT
// repair — kéo suffix đuôi sớm vào khoảng lặng trước nó, trần sớm hơn anchor
// tối đa δ (và không overlap line trước, không âm); phần không absorb được →
// truncate TỪ CUỐI (fade 50ms executor) + OVER_WINDOW. FAST khi speed >
// acceptSpeed.
export function fitChunk(
	chunk: readonly FitUnitInput[],
	config: FitChunkConfig,
	deadlineOverride?: number
): ChunkFitResult {
	const lines = chunk.flatMap((u) => u.lines)
	const n = lines.length
	const deadline = deadlineOverride ?? chunkDeadline(chunk, config)
	const chunkRealDur = lines.reduce((s, l) => s + l.realDur, 0)
	const firstAnchor = lines[0].anchor

	// prefix sum realDur — cum[j] = tổng realDur line 0..j−1
	const cum = new Array<number>(n + 1).fill(0)
	for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + lines[i].realDur

	let syncNeed = 1.0
	for (let j = 1; j < n; j++) {
		for (let k = 0; k < j; k++) {
			const room = lines[j].anchor - lines[k].anchor + DRIFT_TOLERANCE_SECONDS
			if (room > EPS) syncNeed = Math.max(syncNeed, (cum[j] - cum[k]) / room)
		}
	}
	const fitRoom = Math.max(deadline - firstAnchor, EPS)
	const fitNeed = chunkRealDur / fitRoom

	const speed = Math.max(
		Math.min(ceilSpeed(syncNeed), config.acceptSpeed),
		Math.min(ceilSpeed(fitNeed), config.maxSpeed)
	)
	const placed = placeLines(chunk, speed)

	// ── Shift-left repair — suffix đuôi kéo sớm vào lặng trước nó (≤ δ sớm)
	const last = placed[placed.length - 1]
	const shift = last !== undefined ? last.end - deadline : 0
	if (shift > EPS) {
		// tìm suffix nhỏ nhất absorb được trọn vẹn; nếu không → suffix absorb
		// được nhiều nhất (bestX). X_max(suffix từ i) = min(
		//   gap trước line i (không overlap),                     → min(gapBefore_i)
		//   sớm nhất các line trong suffix được so anchor (+δ)    → minHeadroom + δ
		// )
		let bestX = 0
		let bestI = -1
		let minHeadroom = Number.POSITIVE_INFINITY
		for (let i = n - 1; i >= 0; i--) {
			minHeadroom = Math.min(minHeadroom, placed[i].start - lines[i].anchor)
			const gapBefore = placed[i].start - (i > 0 ? placed[i - 1].end : 0)
			const x = Math.min(shift, gapBefore, minHeadroom + DRIFT_TOLERANCE_SECONDS)
			if (x > bestX + EPS) {
				bestX = x
				bestI = i
			}
			if (x >= shift - EPS) break // suffix từ i absorb trọn vẹn
		}
		if (bestX > EPS && bestI >= 0) {
			for (let i = bestI; i < n; i++) {
				placed[i].start -= bestX
				placed[i].end -= bestX
			}
		}
	}

	const flags: DubFitFlag[] = []
	const fast = speed > config.acceptSpeed + EPS
	if (fast) flags.push('FAST')

	// Truncate từ cuối (creator Step5) — chỉ phần shift-left không absorb được:
	// duyệt ngược, line đầu tiên vừa hết deadline chấm dứt — các line trước nó
	// không đụng. Line bắt đầu SAU deadline → keep ≤ 0 → silence 10ms (merge
	// không vỡ).
	if (last !== undefined && last.end > deadline + EPS) {
		flags.push('TRUNCATED')
		if (chunkRealDur / config.maxSpeed > deadline - firstAnchor + EPS) flags.push('OVER_WINDOW')
		for (let i = placed.length - 1; i >= 0; i--) {
			const line = placed[i]
			if (line.end <= deadline + EPS) break
			const start = Math.min(line.start, deadline)
			const keep = Math.max(MIN_KEEP_SECONDS, deadline - start)
			line.start = start
			line.fittedDur = keep
			line.end = start + keep
			line.truncated = true
		}
	}

	// DRIFT — line vẫn trễ quá δ sau mọi repair (dub-sync): chunk dày đặc mà
	// syncNeed vượt acceptSpeed thì drift là hành vi đã biết — báo trong report
	// thay vì im lặng (blind spot cũ: fit-report sạch dù drift +2.5s)
	let anyDrift = false
	for (let i = 0; i < n; i++) {
		placed[i].driftOver = placed[i].start - lines[i].anchor > DRIFT_TOLERANCE_SECONDS + EPS
		if (placed[i].driftOver) anyDrift = true
	}
	if (anyDrift) flags.push('DRIFT')

	return { speed, fast, flags, lines: placed }
}

// ── splitAndFitChunk — tái cắt chunk liên tục khi drift vượt δ (dub-sync) ────
// Video narration dày đặc có thể không có gap ≥ chunkGap (1.5s) suốt nhiều phút
// → 1 chunk khổng lồ: 1 đoạn ngắn dày đẩy cả chunk lên acceptSpeed (1.2) trong
// khi fitNeed bị pha loãng trên toàn cục → drift tích luỹ nhiều giây. Khi fitChunk
// ra maxDrift > δ trên chunk > 1 unit: tách tại biên unit bắt đầu sóng drift
// (cô lập phần thoáng trước đó) hoặc sau đỉnh drift (ép cục dày có deadline riêng
// không vượt anchor chunk sau — zero overlap). Chunk đã đạt drift ≤ δ giữ nguyên.
export interface FittedSubChunk {
	units: FitUnitInput[]
	result: ChunkFitResult
}

export function splitAndFitChunk(
	chunk: readonly FitUnitInput[],
	config: FitChunkConfig,
	outerDeadline?: number
): FittedSubChunk[] {
	if (chunk.length === 0) return []
	const deadline = outerDeadline ?? chunkDeadline(chunk, config)
	const result = fitChunk(chunk, config, deadline)
	if (chunk.length <= 1) return [{ units: [...chunk], result }]

	const lines = chunk.flatMap((u) => u.lines)
	let maxDrift = 0
	let peakLineIdx = -1
	for (let i = 0; i < result.lines.length; i++) {
		const drift = result.lines[i].start - lines[i].anchor
		if (drift > maxDrift) {
			maxDrift = drift
			peakLineIdx = i
		}
	}
	if (maxDrift <= DRIFT_TOLERANCE_SECONDS + EPS || peakLineIdx < 0) {
		return [{ units: [...chunk], result }]
	}

	const lineToUnit: number[] = []
	chunk.forEach((unit, ui) => {
		for (let i = 0; i < unit.lines.length; i++) lineToUnit.push(ui)
	})

	let waveStartLineIdx = peakLineIdx
	while (waveStartLineIdx > 0 && result.lines[waveStartLineIdx].start - lines[waveStartLineIdx].anchor > EPS) {
		waveStartLineIdx--
	}
	const waveStartUnit = lineToUnit[waveStartLineIdx]
	const peakUnit = lineToUnit[peakLineIdx]

	const splitUnit =
		waveStartUnit > 0
			? waveStartUnit
			: peakUnit + 1 < chunk.length
				? peakUnit + 1
				: Math.floor(chunk.length / 2)

	const left = chunk.slice(0, splitUnit)
	const right = chunk.slice(splitUnit)
	const nextAnchor = right[0].lines[0].anchor
	const leftFloor = left[0].lines[0].anchor + MIN_KEEP_SECONDS
	const leftDeadline = Math.max(leftFloor, Math.min(chunkDeadline(left, config), nextAnchor))

	return [...splitAndFitChunk(left, config, leftDeadline), ...splitAndFitChunk(right, config, deadline)]
}

// ── Placement — delay ms integer cho adelay ─────────────────────────────────

export function delayMsOf(windowStart: number): number {
	return Math.round(windowStart * 1000)
}

// Gộp placed line intervals theo chunkIndex — 1 region duck PER CHUNK
// (dub-rhythm 05): pause 0.15–0.3s giữa các line trong chunk là hơi thở, duck
// per line làm background pumping (to–nhỏ từng câu). Khi truyền mergeGap > 0
// (chunkGap của mux_dub): gộp cả các sub-chunk tái cắt cho sync cách nhau <
// mergeGap thành 1 region liền mạch — giữ nền không bơm ở nhịp thở. Report =
// nguồn duy nhất; unit không có line bỏ qua.
export function duckRegionsOfReport(
	units: ReadonlyArray<Pick<DubFitReportEntry, 'chunkIndex' | 'lines'>>,
	mergeGap = 0
): DuckRegion[] {
	const byChunk = new Map<number, DuckRegion>()
	units.forEach((unit, idx) => {
		const key = unit.chunkIndex ?? idx
		for (const line of unit.lines) {
			const region = byChunk.get(key)
			if (region) {
				region.start = Math.min(region.start, line.start)
				region.end = Math.max(region.end, Math.max(line.end, line.start + 0.001))
			} else {
				byChunk.set(key, { start: line.start, end: Math.max(line.end, line.start + 0.001) })
			}
		}
	})
	const regions = [...byChunk.values()]
	if (mergeGap <= 0 || regions.length <= 1) return regions

	regions.sort((a, b) => a.start - b.start)
	const merged: DuckRegion[] = [{ ...regions[0] }]
	for (let i = 1; i < regions.length; i++) {
		const prev = merged[merged.length - 1]
		const cur = regions[i]
		if (cur.start - prev.end < mergeGap - EPS) {
			prev.end = Math.max(prev.end, cur.end)
		} else {
			merged.push({ ...cur })
		}
	}
	return merged
}

// ── Duck theo vùng speech (dub-quality 09 — dùng chung mux_dub) ──────────────
// Background của mux_dub ép về duckedLevel TRONG vùng unit phát, mở full 1.0
// NGOÀI vùng — music/SFX/tiếng la ở gap nghe nguyên trạng thay vì attenuate
// ×backgroundVolume mọi lúc. Vocal stem KHÔNG pass-through ở gap (base dub_fit
// vẫn là silence): vùng ngoài transcript có thể là tiếng zh ASR bỏ sót — energy
// trong stem không phân biệt được tiếng la vs tiếng nói → sạch tuyệt đối bằng
// construction (regression 2026-12-13: passthrough vocal làm dub lẫn tiếng
// trung). Expression `volume` eval=frame: hình thang ramp ±DUCK_RAMP_SECONDS
// quanh biên chống click; vùng chồng nhau → sum clip 1.

export interface DuckRegion {
	start: number // giây
	end: number
}

export const DUCK_RAMP_SECONDS = 0.05 // ±50 ms — hằng số hardcode (Phụ lục A)

// Số cho expression ffmpeg: fixed-point 6 chữ số, không trailing zeros —
// hằng âm luôn nằm trong ngoặc (t-(-0.05) mới parse được, t--0.05 thì không).
function exprNum(v: number): string {
	const s = v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
	return s.startsWith('-') ? `(${s})` : s
}

// Expression gain của track bị duck tại thời điểm t: 1 ngoài vùng, duckedLevel
// trong vùng, ramp tuyến tính ở biên. rampSeconds ≤ 0 → biên cứng `between`.
// duckedLevel clamp [0, 1] — > 1 là boost TRONG vùng nói (ngược semantics;
// schema backgroundVolume cũng chặn maximum 1). Trả null khi 0 vùng hợp lệ —
// caller bỏ filter volume.
export function buildDuckVolumeExpr(
	regions: readonly DuckRegion[],
	duckedLevel: number,
	rampSeconds = DUCK_RAMP_SECONDS
): string | null {
	const valid = regions.filter((r) => r.end > r.start)
	if (valid.length === 0) return null
	const level = Math.min(1, Math.max(0, duckedLevel))
	const trap = (r: DuckRegion): string =>
		rampSeconds > 0
			? `clip((t-${exprNum(r.start - rampSeconds)})/${exprNum(rampSeconds)},0,1)*clip((${exprNum(r.end + rampSeconds)}-t)/${exprNum(rampSeconds)},0,1)`
			: `between(t,${exprNum(r.start)},${exprNum(r.end)})`
	const ducked = `min(1,${valid.map(trap).join('+')})`
	return `1-(1-${exprNum(level)})*${ducked}`
}

// ── Ghép 1 pass — filter_complex golden ─────────────────────────────────────
// Inputs (do executor lắp đúng thứ tự): 0..N-1 = wav per LINE (đã xử lý atempo/
// truncate nếu cần — mix chỉ adelay), input N = base silence
// anullsrc=r=<sampleRate>:cl=mono:d=<duration>. amix duration=first (base đầu
// tiên) + normalize=0 (không tự chỉnh volume — gain là việc mux_dub).

export interface MixFilterResult {
	filterComplex: string | null // null khi 0 units — mix = base silence trần
	outputLabel: string | null
	baseInputIndex: number // N (index input base silence)
}

export function buildFitMixFilter(units: Array<{ delayMs: number }>, sampleRate = 44100): MixFilterResult {
	const n = units.length
	if (n === 0) return { filterComplex: null, outputLabel: null, baseInputIndex: 0 }

	const parts: string[] = []
	units.forEach((u, i) => {
		parts.push(`[${i}:a]adelay=${u.delayMs}:all=1[d${i}]`)
	})
	const mixInputs = [`[${n}:a]`, ...units.map((_, i) => `[d${i}]`)].join('')
	parts.push(`${mixInputs}amix=inputs=${n + 1}:duration=first:normalize=0[out]`)
	return { filterComplex: parts.join(';'), outputLabel: '[out]', baseInputIndex: n }
}
