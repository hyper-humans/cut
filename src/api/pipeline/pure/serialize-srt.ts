// serialize_vi_srt (ticket 06 — spec pipeline-step-spec §4.6 derivation, không
// stage): pure derivation của subtitles.json → vi.srt. Sinh lần đầu trong
// build_subtitles, regenerate sau subs gate approve (gồm text user sửa). Format:
// index từ 1; HH:MM:SS,mmm (comma phần thập giây); text từ `lines` nối xuống
// dòng; block cách nhau bằng dòng trống; UTF-8 + CRLF. `vi.srt` là nguồn burn
// duy nhất của cả mux_sub lẫn mux_dub (spec nguyên tắc 3).
import type { SubtitleCue } from '../types'

// ── Thời gian → HH:MM:SS,mmm ────────────────────────────────────────────────

export function formatSrtTime(seconds: number): string {
	const totalMs = Math.max(0, Math.round(seconds * 1000)) // âm → clamp 0
	const ms = totalMs % 1000
	const totalSeconds = (totalMs - ms) / 1000
	const s = totalSeconds % 60
	const totalMinutes = (totalSeconds - s) / 60
	const m = totalMinutes % 60
	const h = (totalMinutes - m) / 60
	const pad = (n: number, width: number): string => String(n).padStart(width, '0')
	return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms, 3)}`
}

// ── Derivation ──────────────────────────────────────────────────────────────

// Cue tối thiểu serializer cần — bắt buộc lines (render-ready), start/end giây.
export interface SrtCueInput {
	start: number
	end: number
	lines: string[]
}

export function serializeViSrt(cues: ReadonlyArray<SrtCueInput | SubtitleCue>): string {
	if (cues.length === 0) return ''
	const blocks = cues.map((cue, i) => {
		// Defensive NFC — lines từ stage đã NFC; normalize lại vẫn idempotent
		const lines = cue.lines.map((l) => l.normalize('NFC'))
		return (
			`${i + 1}\r\n` +
			`${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\r\n` +
			lines.join('\r\n')
		)
	})
	// Block cách nhau bằng 1 dòng trống; file kết thúc bằng CRLF (EOF newline)
	return blocks.join('\r\n\r\n') + '\r\n'
}
