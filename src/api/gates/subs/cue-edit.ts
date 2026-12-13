// Service cue-edit của Subs gate (ticket 06 §2 — boundary route/service):
// domain logic của PATCH /projects/:id/cues/:cueId tách khỏi HTTP handler —
// route còn orchestration (404/400, read/write artifacts, resolve config,
// dispatch engine khi gate approved). Pure applyCueTextEdit không đụng
// disk/DB — mutate subtitles in place (caller ghi artifact); syncViSrt gộp
// cặp writeViSrt(serializeViSrt(cues)) từng nhân bản ở cue-patch +
// subs-gate-approve — vi.srt là derivation luôn đồng bộ của subtitles.json
// (nguồn burn — mux_sub + mux_dub).
import { isPlainObject } from '../../shared/json'
import { writeViSrt } from '../../pipeline/artifacts'
import { computeCps } from '../../pipeline/pure/cue-timing'
import { charLen, normalizeText, splitCueLines } from '../../pipeline/pure/line-split'
import { serializeViSrt } from '../../pipeline/pure/serialize-srt'
import { CUE_FLAGS, type CueFlag, type SubtitleCue, type SubtitlesFile } from '../../pipeline/types'
import type { SubtitleConstraint } from '../../config/global-config'

// Body phải là {text: string} đúng 1 key — key khác (timing/cues…) → 400
export function validateCueText(raw: unknown): { ok: true; text: string } | { ok: false; error: string } {
	if (!isPlainObject(raw)) {
		return { ok: false, error: 'body phải là {text: string}' }
	}
	const keys = Object.keys(raw as Record<string, unknown>)
	if (keys.length !== 1 || !('text' in raw)) {
		return { ok: false, error: 'chỉ được sửa text — merge/split cue/sửa timing không cho phép (v1)' }
	}
	const { text } = raw as { text: unknown }
	if (typeof text !== 'string' || text.trim().length === 0) {
		return { ok: false, error: 'text phải là string không rỗng' }
	}
	return { ok: true, text }
}

// Sửa CHỈ text 1 cue (timing giữ nguyên — provenance sạch, merge/split/sửa
// timing → 400 ở route): normalizeText (text canonical NFC + collapse — mọi
// phép đếm trên NFC, spec §4.6) + re-derive lines (line split theo tầng, ≤ 2
// dòng — protectedTerms truyền xuống để cấm cắt giữa term đa token, ticket
// 07c) + cps recompute trên duration cũ; flags giữ nguyên trừ CPS_VIOLATION
// recompute trên cps mới; re-ghép textFinal segment cha TỪ cues sau sửa (dub
// TTS và phụ đề luôn cùng một bản text). Trả {cue, textFinal}; cueId lạ →
// null (caller map 404). Mutate subtitles in place — caller writeSubtitles
// cả object.
export function applyCueTextEdit(
	subtitles: SubtitlesFile,
	cueId: string,
	text: string,
	constraints: SubtitleConstraint,
	protectedTerms: readonly string[] = []
): { cue: SubtitleCue; textFinal: string } | null {
	const cue = subtitles.cues.find((c) => c.id === cueId)
	if (!cue) return null

	cue.text = normalizeText(text)
	cue.lines = splitCueLines(cue.text, constraints.maxCharsPerLine, protectedTerms)
	cue.cps = computeCps(charLen(cue.text), cue.start, cue.end)
	// flags: giữ nguyên (timing không đổi) — CPS_VIOLATION recompute trên ngưỡng
	// flag riêng cpsFlagThreshold (ticket 06 — tách budget/flag; budget cps 17
	// không còn là ngưỡng flag, chuẩn SDH 20)
	const withoutCps: CueFlag[] = cue.flags.filter((f) => f !== 'CPS_VIOLATION')
	if (cue.cps > constraints.cpsFlagThreshold + 1e-9) withoutCps.push('CPS_VIOLATION')
	cue.flags = CUE_FLAGS.filter((f) => withoutCps.includes(f))

	// re-ghép textFinal segment cha — dub TTS và phụ đề cùng một bản text
	const textFinal = subtitles.cues
		.filter((c) => c.segmentId === cue.segmentId)
		.map((c) => c.text)
		.join(' ')
	const segment = subtitles.segments.find((s) => s.id === cue.segmentId)
	if (segment) segment.textFinal = textFinal

	return { cue, textFinal }
}

// Regenerate vi.srt từ cues hiện tại — derivation luôn đồng bộ với
// subtitles.json (vi.srt là nguồn burn duy nhất của cả mux_sub lẫn mux_dub).
export async function syncViSrt(id: string, cues: ReadonlyArray<SubtitleCue>): Promise<void> {
	await writeViSrt(id, serializeViSrt(cues))
}
