// TS types canonical của pipeline backend (spec effort §2 — types.ts).
// Shapes artifact chốt cứng theo pipeline-step-spec §4, không dùng type của
// provider nào (phòng đổi provider). Ticket 02: metadata (demux); tickets
// 03/04/05: transcript + terms + translation; các artifact khác (subtitles,
// dub…) thêm bởi ticket của nó.
import type { GateState } from '../../db/schema'

// metadata.json — demux (pipeline-step-spec §4.1, shape chốt cứng)
export interface MetadataInput {
	filename: string
	sizeBytes: number
	container: string
}

export interface MetadataVideo {
	codec: string
	width: number
	height: number
	fps: number
	pixFmt: string
}

export interface MetadataAudio {
	codec: string
	sampleRate: number
	channels: number
	// Thứ tự audio stream trong container (0:a:<streamIndex> — chọn 0:a:0
	// deterministic, mux tham chiếu khi cần)
	streamIndex: number
}

export interface MetadataFile {
	input: MetadataInput
	duration: number
	video: MetadataVideo
	audio: MetadataAudio
}

// ── terms — output extract_terms, input translate (+ termbase review) ───────

// 1 entry thuật ngữ — user sửa thêm/xoá thoải mái sau khi extract_terms chạy
// (lưu xong translate + downstream tự re-run với danh sách mới)
export interface TermEntry {
	word: string // từ nguyên bản (đặc danh/thuật ngữ) — so khớp exact substring khi translate
	vi: string // cách dịch tiếng Việt bắt buộc dùng khi word xuất hiện
}

// terms.json — MỘT file duy nhất: extract_terms ghi (output LLM); duyệt gate
// hay sửa sau đó chỉ GHI ĐÈ entries (không version, không draft/approved trong
// file — việc có dừng chờ duyệt hay không là flag review trong project config).
// entries: [] là done hợp lệ (ngoại lệ duy nhất của rule non-empty — spec §2.3)
export interface TermsFile {
	entries: TermEntry[]
}

// theme.json — Theme (GLOSSARY): tóm tắt 2 câu nội dung/thể loại video, output
// extract_terms song song với terms (spec §4.4 revise). Shape cố tình
// minimal — translate/build_subtitles inject nguyên text vào prompt (v2 không
// còn cache key hash file). text rỗng vi phạm rule non-empty output (§2.3).
export interface ThemeFile {
	text: string
}

// ── transcript (spec §4.3 — input của extract_terms/translate) ──────────────

export interface TranscriptWord {
	text: string
	start: number
	end: number
	punctuation?: string
	confidence?: number | null
}

export interface TranscriptSegment {
	id: string // 'seg-001'
	start: number
	end: number
	text: string
	speakerId: string | null // reserved — diarization sau
	words: TranscriptWord[]
}

// transcript.json — output transcribe (ticket 03 normalize)
export interface Transcript {
	language: string
	duration: number
	segments: TranscriptSegment[]
}

// ── translation (spec §4.5 — translate) ─────────────────────────────────────

// 1 segment đã dịch — KHÔNG timing: mọi consumer (build_subtitles, dub) tra
// transcript qua segmentId (nguyên tắc 10 pipeline-step-spec)
export interface TranslationSegment {
	segmentId: string // tham chiếu TranscriptSegment.id
	literal: string // bản dịch trung thực — textFinal là việc của build_subtitles
}

// translation.json — output translate
export interface TranslationFile {
	segments: TranslationSegment[]
}

// ── subtitles (spec §4.6 — build_subtitles + subs gate §5.2) ────────────────

// Flags cue — enum chốt cứng (UPPER_CASE), chỉ anomaly không tự sửa (§2.3 mềm:
// FLAG trong subtitles.json, không halt). Vi phạm do clamp timing không flag.
export type CueFlag = 'CPS_VIOLATION' | 'OVERLAPS_NEXT_CUE' | 'ORDER_REVERSED' | 'OUTSIDE_DURATION'

export const CUE_FLAGS: readonly CueFlag[] = [
	'CPS_VIOLATION',
	'OVERLAPS_NEXT_CUE',
	'ORDER_REVERSED',
	'OUTSIDE_DURATION'
]

// 1 segment đã build — textFinal là lớp text hiển thị/đọc (GLOSSARY TextFinal);
// timeBudget = speech window từ word timestamps (giây)
export interface SubtitleSegment {
	id: string // 'seg-001' — tham chiếu TranscriptSegment.id
	textFinal: string
	timeBudget: number
}

// 1 cue hiển thị — mang segmentId về segment cha (GLOSSARY Cue). lines là
// render-ready (burn-in + srt dùng thẳng); cps informational cho subs gate UI.
export interface SubtitleCue {
	id: string // 'cue-001' — dub_plan tham chiếu qua cueIds
	segmentId: string
	text: string // canonical — subs gate edit + re-ghép textFinal
	lines: string[] // ≤ 2 dòng (maxLines 2 cứng)
	start: number // seconds
	end: number // seconds
	cps: number
	flags: CueFlag[]
}

// subtitles.json — output build_subtitles (ticket 06); hand-edit subs gate
// sống trong đây; build_subtitles re-run ghi đè (quy tắc spec §5.2)
export interface SubtitlesFile {
	segments: SubtitleSegment[]
	cues: SubtitleCue[]
}

// ── dub chain (pipeline-step-spec §4.8–4.10 — ticket 07 + dub-rhythm 01/02) ──

// Flags dub_plan — mềm (§2.3: FLAG không halt); estDur chỉ để flag, v1 không
// trim/split unit. FOREIGN_CHARS = ký tự ngoài Latin mở rộng (zh-leak).
export type DubPlanFlag = 'EST_OVER' | 'FOREIGN_CHARS'

export interface DubWindow {
	start: number // seconds — speech window (word đầu .start)
	end: number // seconds — speech window (word cuối .end)
}

// 1 line đọc trong unit (dub-rhythm 01 — creator TtsTask.lines): 1 cue = 1
// lần synth. window = cue timing word-anchored — anchor cho placement của
// dub_fit (placeChunkLines), không phải slot cứng.
export interface DubLine {
	cueId: string
	text: string // cue.text canonical NFC
	window: DubWindow // cue.start/end
}

// 1 Dub unit — nhóm lines TTS đọc trên cùng speech window (GLOSSARY Dub unit):
// 1 Segment làm cơ sở, gộp unit quá ngắn với neighbor (merge forward-only).
// Unit KHÔNG còn là đơn vị synth — lines là (dub-rhythm 01).
export interface DubUnit {
	unitId: string // 'u-001'
	segmentIds: string[]
	text: string // textFinal canonical NFC của segment(s) — join cue.text (provenance/debug)
	window: DubWindow
	cueIds: string[]
	lines: DubLine[] // 1 cue = 1 line — đơn vị synth + placement
	estDur: number // chars / dubPlan.cpsTTS — chỉ để flag EST_OVER
	flags: DubPlanFlag[]
}

// dub/plan.json — output dub_plan (shape chốt cứng §4.8); done ⟺ tồn tại
export interface DubPlan {
	units: DubUnit[]
}

// Flags dub_fit — mềm (không halt; HALT chỉ khi ffmpeg fail sinh file).
// ABSORBED bỏ ở dub-rhythm 02 — absorb 1 chiều thay bằng anchor placement;
// FAST = speed vượt acceptSpeed (creator grade 1 — warn, không halt).
// DRIFT = line vẫn trễ quá δ=0.3s sau mọi repair (dub-sync: chunk dày đặc
// không tách được ở speed ≤ accept — residual phải báo thay vì im lặng).
export type DubFitFlag = 'FAST' | 'TRUNCATED' | 'OVER_WINDOW' | 'DRIFT'

// 1 line đã đặt trên timeline — placed interval là nguồn duck regions mux_dub
// (dub-rhythm 03)
export interface DubFitLineEntry {
	cueId: string
	start: number // placed start (giây)
	end: number // placed end = start + fittedDur
	realDur: number // đo từ wav thật (manifest)
	fittedDur: number // đo từ wav thật sau speed/truncate
	truncated: boolean
	driftOver: boolean // start trễ quá δ sau cue.start sau mọi repair (dub-sync)
}

// 1 dòng fit-report per unit — speed/fast là quyết định CỦA CHUNK chứa unit
// (dub-rhythm 02: 1 speed per chunk, creator _process_chunk)
export interface DubFitReportEntry {
	unitId: string
	chunkIndex: number
	speed: number // speed chung của chunk
	fast: boolean // speed > acceptSpeed
	flags: DubFitFlag[] // tổng hợp từ lines của unit (FAST chung chunk + per-line truncate)
	lines: DubFitLineEntry[]
}

// dub/fit-report.json (shape chốt cứng §4.10); vocal-fitted.wav + report đủ 2 → done
export interface DubFitReport {
	units: DubFitReportEntry[]
}

// 1 dòng manifest dub_tts — PER LINE (dub-rhythm 01); realDur đo từ wav thật
// (decode WAV header)
export interface DubTtsManifestEntry {
	unitId: string
	lineIndex: number // 0-based trong unit.lines
	cueId: string
	file: string // 'u-001-1-a1b2c3d4.wav' (tên trong dub/tts/)
	realDur: number
	voice: string // voice id (project config voice — model id)
	model: string // model path resolved (PiperNativeTTS.getModelPath())
}

// dub/tts/manifest.json — done ⟺ liệt kê đủ mọi line của mọi unit trong plan (§4.9)
export interface DubTtsManifest {
	units: DubTtsManifestEntry[]
}

// ── Gate types — 1 nguồn cho graph.ts + events.ts + engine ──────────────────

// Gate id trên đồ thị (GLOSSARY Gate) — khai báo duy nhất ở đây
export type GateId = 'termbase' | 'subs'

export type { GateState }

