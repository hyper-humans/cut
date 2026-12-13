// Pure planner dub_plan (pipeline-step-spec §4.8 — ticket 07 + dub-rhythm 01):
// subtitles.json approved + transcript.json (word timestamps) → dub/plan.json.
// 1 unit per segment, merge forward-only, estDur chỉ để flag — KHÔNG trim/split
// (v1). 1 cue = 1 line đọc (dub-rhythm 01 — creator TtsTask.lines): line text =
// cue.text NFC, window = cue timing (anchor placement của dub_fit). Pure
// compute — không fs/db/Elysia; executor (stages/dub-plan.ts) lo IO.
import { cpsTTSFor, type ResolvedProjectConfig } from '../../config/global-config'
import { FOREIGN_CHARS_PATTERN } from './foreign-chars'
import { speechWindow } from './cue-timing'
import type { DubLine, DubPlan, DubPlanFlag, DubUnit, SubtitleCue, SubtitleSegment, TranscriptSegment } from '../types'

export interface PlanUnitConfig {
	minUnitDur: number
	maxMergeGap: number
	cpsTTS: number
}

export interface PlanUnitsInput {
	segments: SubtitleSegment[] // subtitles.json — textFinal canonical (hand-edit gate gồm sẵn)
	cues: SubtitleCue[]
	transcriptSegments: TranscriptSegment[] // transcript.json — nguồn word timestamps
	config: PlanUnitConfig
}

// NFC mọi phép đếm (Phụ lục A) — textFinal đã canonical phía build_subtitles,
// NFC lại đây là idempotent (phòng fixture tay).
function normalizeText(text: string): string {
	return text.normalize('NFC')
}

function mergeWindows(a: { start: number; end: number }, b: { start: number; end: number }): { start: number; end: number } {
	return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) }
}

function planFlags(text: string, estDur: number, windowDur: number): DubPlanFlag[] {
	const flags: DubPlanFlag[] = []
	if (estDur > windowDur) flags.push('EST_OVER') // strict > (spec 4.8.3)
	if (FOREIGN_CHARS_PATTERN.test(text)) flags.push('FOREIGN_CHARS')
	return flags
}

function unitIdOf(index: number): string {
	return `u-${String(index + 1).padStart(3, '0')}`
}

// ── planDubUnits — thuật toán §4.8 (dub-rhythm 01 thêm lines) ────────────────
// 1. 1 unit per segment (text NFC, window speech, cueIds + lines theo segment —
//    1 cue = 1 line: text NFC, window = cue timing).
// 2. Merge forward-only: unit có windowDur < minUnitDur VÀ gap tới unit kế
//    ≤ maxMergeGap → nối vào unit kế (text space, ids nối, window min→max);
//    lặp đến hết; unit ngắn gap lớn / unit cuối giữ nguyên.
// 3. estDur = chars / cpsTTS sau merge → flag EST_OVER khi estDur > windowDur.
export function planDubUnits(input: PlanUnitsInput): DubPlan {
	const { segments, cues, transcriptSegments, config } = input

	// transcript theo segment id — thiếu segment → không thể đặt audio: trách
	// nhiệm executor HALT (input thiếu). Planner coi undefined là lỗi contract.
	const transcriptById = new Map(transcriptSegments.map((t) => [t.id, t]))

	// Bước 1 — 1 unit per segment
	const raw: Array<Omit<DubUnit, 'unitId' | 'estDur' | 'flags'>> = segments.map((seg) => {
		const transcript = transcriptById.get(seg.id)
		if (!transcript) throw new Error(`segment ${seg.id} không có trong transcript.json — thiếu input timing`)
		const segCues = cues.filter((c) => c.segmentId === seg.id)
		const lines: DubLine[] = segCues.map((c) => ({
			cueId: c.id,
			text: normalizeText(c.text),
			window: { start: c.start, end: c.end }
		}))
		return {
			segmentIds: [seg.id],
			text: normalizeText(seg.textFinal),
			window: speechWindow(transcript),
			cueIds: segCues.map((c) => c.id),
			lines
		}
	})

	// Bước 2 — merge forward-only: unit ngắn hấp thụ vào unit KẾ (không bao giờ
	// gộp ngược). Duyệt 1 lượt với pending tích luỹ: pending ngắn + gap tới unit
	// kế ≤ maxMergeGap → gộp tiếp; ngược lại pending chốt, unit kế thành pending.
	const merged: Array<Omit<DubUnit, 'unitId' | 'estDur' | 'flags'>> = []
	let pending: Omit<DubUnit, 'unitId' | 'estDur' | 'flags'> | null = null
	for (const unit of raw) {
		if (pending === null) {
			pending = unit
			continue
		}
		const pendingDur = pending.window.end - pending.window.start
		const gap = unit.window.start - pending.window.end // ≥ 0 với speech windows; âm (overlap) vẫn ≤ maxMergeGap
		if (pendingDur < config.minUnitDur && gap <= config.maxMergeGap) {
			pending = {
				segmentIds: [...pending.segmentIds, ...unit.segmentIds],
				text: `${pending.text} ${unit.text}`,
				window: mergeWindows(pending.window, unit.window),
				cueIds: [...pending.cueIds, ...unit.cueIds],
				lines: [...pending.lines, ...unit.lines]
			}
			continue
		}
		merged.push(pending)
		pending = unit
	}
	if (pending !== null) merged.push(pending)

	// Bước 3 — estDur + flags sau merge
	const units: DubUnit[] = merged.map((u, i) => {
		const estDur = [...u.text].length / config.cpsTTS
		const windowDur = u.window.end - u.window.start
		return { ...u, unitId: unitIdOf(i), estDur, flags: planFlags(u.text, estDur, windowDur) }
	})

	return { units }
}

// Config planner từ snapshot project config lúc stage start (nguyên tắc 13;
// ticket 05 — dubPlan/cpsTTS thuộc project config materialized, không còn global)
export function planConfigOf(config: ResolvedProjectConfig): PlanUnitConfig {
	return {
		minUnitDur: config.dubPlan.minUnitDur,
		maxMergeGap: config.dubPlan.maxMergeGap,
		cpsTTS: cpsTTSFor(config, config.targetLanguage)
	}
}
