// Stage mux_sub (pipeline-step-spec §4.7 — ticket 08): muted.mp4 + original.wav
// + vi.srt + subtitles.style → sub.mp4. 1 invocation ffmpeg DUY NHẤT: decode
// muted.mp4, `-vf subtitles=vi.srt:force_style=...` (libass burn lúc encode) +
// original.wav làm audio, encode video/audio một lượt. style.backdropBlur > 0 →
// burn chuyển sang filter_complex backdrop blur (buildBackdropFilterChain —
// maskedmerge 3-input). Encode params HẰNG SỐ Phụ lục A: libx264 CRF 18 preset
// medium yuv420p (giữ resolution + fps nguồn), +faststart; AAC LC 192 kb/s
// 48 kHz stereo. Phase `encode` duy nhất; progress qua `-progress pipe:1`.
// ffmpeg chạy với cwd = project dir (filename phụ đề RELATIVE — tránh escape
// path tuyệt đối của libass filter, an toàn cross-platform với Windows
// drive-letter). Pure builders export cho golden test + reuse bởi mux_dub
// (tự burn cùng params).
import { rm } from 'node:fs/promises'

import {
	mutedMp4Path,
	originalWavPath,
	readMetadata,
	subMp4Path,
	viSrtPath
} from '../artifacts'
import type { SubtitleStyle } from '../../config/global-config'
import type { StageContext, StageExecutor } from '../engine'
import { ensureExit, runFfmpeg, stageError, type SpawnOptions } from '../spawn'

// ── Encode params hằng số (Phụ lục A — hardcode, không config) ───────────────

// Video burn/re-encode — mux_sub và mux_dub (tự burn) dùng CHÍNH NHỮNG args này
export const VIDEO_BURN_ARGS: readonly string[] = ['-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p']
// Audio AAC LC 192 kb/s 48 kHz stereo (resample từ nguồn)
export const AUDIO_AAC_ARGS: readonly string[] = ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '192k', '-ar', '48000', '-ac', '2']
// mp4 +faststart (moov lên đầu)
export const CONTAINER_MP4_ARGS: readonly string[] = ['-movflags', '+faststart']

// ── force_style builder (§4.7 thuật toán) ────────────────────────────────────
// Key từ subtitles.style; FontName CHỈ khi non-empty (rỗng = libass chọn system
// font — an toàn cross-platform); Alignment=2 (căn giữa ngang) + Shadow=0 CỨNG
// (Phụ lục A styling — không config key). Thứ tự deterministic.

// Escape giá trị nằm trong quoted force_style: trong quoted filter value chỉ
// `\` và `'` là đặc biệt (`,`/`:` được quote bảo vệ).
function escapeFilterValue(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

// Số config → chuỗi ffmpeg (24 → '24', 0.25 → '0.25') — chia sẻ với mux_dub
export function formatNum(n: number): string {
	return String(n)
}

export function buildForceStyle(style: SubtitleStyle): string {
	const parts: string[] = []
	if (style.fontName !== '') parts.push(`FontName=${escapeFilterValue(style.fontName)}`)
	parts.push(`FontSize=${formatNum(style.fontSize)}`)
	parts.push(`Outline=${formatNum(style.outline)}`)
	parts.push(`Blur=${formatNum(style.blur)}`)
	// Margins theo thứ tự canonical ASS style line: L, R, V (L/R cùng giá trị
	// marginH — 2 bên đều nhau).
	parts.push(`MarginL=${formatNum(style.marginH)}`)
	parts.push(`MarginR=${formatNum(style.marginH)}`)
	parts.push(`MarginV=${formatNum(style.marginV)}`)
	parts.push('Alignment=2')
	parts.push('Shadow=0')
	parts.push(`PrimaryColour=${escapeFilterValue(style.primaryColour)}`)
	parts.push(`OutlineColour=${escapeFilterValue(style.outlineColour)}`)
	return parts.join(',')
}

// Giá trị `-vf` hoàn chỉnh — filename relative (ffmpeg chạy cwd = project dir).
// force_style bọc trong '...' để dấu `,` bên trong không bị đọc thành separator
// filter chain.
export function buildSubtitlesVf(srtName: string, style: SubtitleStyle): string {
	return `subtitles=${srtName}:force_style='${buildForceStyle(style)}'`
}

// ── Backdrop blur — nền mờ phía sau cue (style.backdropBlur > 0) ─────────────
// Khối mờ just-fit theo text: libass BorderStyle=4 vẽ hộp nền đúng theo extents
// từng cue (tự đổi size theo số dòng, tự on/off theo timing cue) — lấy hộp đó
// làm mask rồi ghép blur qua maskedmerge, chữ render nét đè lên trên. Mask sinh
// từ pass subs riêng trên nền ĐEN: drawbox tô đen cả khung (diệt nội dung video,
// giữ timestamps/SAR nguồn) + subs màu trắng opaque → luma hộp 235 vs nền 16 →
// threshold lut về 0/255 (yuva không dùng được — vf_subtitles không ghi alpha).
//
// Graph video 3 nhánh, kết thúc [vout] (reuse bởi mux_dub — gộp chung
// filter_complex với audio mix):
//   [0:v]split=3[b1][b2][b3]; [b1]gblur; [b2]đen + subs hộp trắng → mask;
//   [b3][blur][mask]maskedmerge + subs text nét → [vout]

// Padding hộp quanh text (đơn vị PlayRes libass — đi qua Outline của pass hộp)
export const BACKDROP_BOX_PAD = 8
// Feather mép mask (px boxblur sau threshold) — mép khối mờ dần mềm
export const BACKDROP_FEATHER = 8

// force_style pass HỘP: cùng FontName/FontSize/Margins/Alignment với pass text
// để hộp ôm đúng layout (wrap khớp từng dòng); màu TRẮNG OPAQUE cứng (luma mask
// — màu text config không vào đây); Outline = padding hộp; Shadow=0, Blur bỏ.
export function buildBackdropBoxStyle(style: SubtitleStyle): string {
	const parts: string[] = []
	if (style.fontName !== '') parts.push(`FontName=${escapeFilterValue(style.fontName)}`)
	parts.push(`FontSize=${formatNum(style.fontSize)}`)
	parts.push(`Outline=${formatNum(BACKDROP_BOX_PAD)}`)
	parts.push('BorderStyle=4')
	parts.push('Shadow=0')
	parts.push('Alignment=2')
	parts.push(`MarginL=${formatNum(style.marginH)}`)
	parts.push(`MarginR=${formatNum(style.marginH)}`)
	parts.push(`MarginV=${formatNum(style.marginV)}`)
	parts.push('PrimaryColour=&H00FFFFFF')
	parts.push('OutlineColour=&H00FFFFFF')
	parts.push('BackColour=&H00FFFFFF')
	return parts.join(',')
}

// Graph video backdrop blur — chuỗi filter_complex, output [vout]. Label prefix
// `bdb` tránh đụng label audio graph của mux_dub ([voc]/[bg]/[aout]).
export function buildBackdropFilterChain(srtName: string, style: SubtitleStyle): string {
	return [
		'[0:v]split=3[bdb1][bdb2][bdb3]',
		`[bdb1]gblur=sigma=${formatNum(style.backdropBlur)}[bdbblur]`,
		`[bdb2]drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill,subtitles=${srtName}:force_style='${buildBackdropBoxStyle(style)}',extractplanes=y,lut='if(gt(val,128),255,0)',boxblur=${formatNum(BACKDROP_FEATHER)}[bdbmask]`,
		`[bdb3][bdbblur][bdbmask]maskedmerge,subtitles=${srtName}:force_style='${buildForceStyle(style)}'[vout]`
	].join(';')
}

// ── Args builder — golden test chốt literal ──────────────────────────────────

export interface MuxSubArgsInput {
	mutedPath: string
	wavPath: string
	srtName: string // relative project dir ('vi.srt')
	style: SubtitleStyle
	outPath: string
}

export function buildMuxSubArgs(input: MuxSubArgsInput): string[] {
	// Backdrop blur bật → burn qua filter_complex (maskedmerge 3-input không nằm
	// được trong -vf đơn); sigma 0 → path -vf cũ giữ nguyên literal.
	if (input.style.backdropBlur > 0) {
		return [
			'-y',
			'-i', input.mutedPath,
			'-i', input.wavPath,
			'-filter_complex', buildBackdropFilterChain(input.srtName, input.style),
			'-map', '[vout]',
			'-map', '1:a:0',
			...VIDEO_BURN_ARGS,
			...CONTAINER_MP4_ARGS,
			...AUDIO_AAC_ARGS,
			'-progress', 'pipe:1',
			input.outPath
		]
	}
	return [
		'-y',
		'-i', input.mutedPath,
		'-i', input.wavPath,
		'-map', '0:v:0',
		'-map', '1:a:0',
		'-vf', buildSubtitlesVf(input.srtName, input.style),
		...VIDEO_BURN_ARGS,
		...CONTAINER_MP4_ARGS,
		...AUDIO_AAC_ARGS,
		'-progress', 'pipe:1',
		input.outPath
	]
}

// ── Executor ─────────────────────────────────────────────────────────────────

export const muxSubStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		await ctx.setPhase('encode')

		// Inputs — thiếu → HALT phase encode (§4.7 fail semantics)
		const mutedPath = mutedMp4Path(ctx.projectId)
		const wavPath = originalWavPath(ctx.projectId)
		const srtPath = viSrtPath(ctx.projectId)
		const outPath = subMp4Path(ctx.projectId)
		for (const [label, p] of [
			['muted.mp4', mutedPath],
			['original.wav', wavPath],
			['vi.srt', srtPath]
		] as const) {
			if (!(await Bun.file(p).exists())) {
				throw stageError('encode', `${label} không tìm thấy trong project dir — demux/build_subtitles phải done trước`, {
					stageId: 'mux_sub',
					missing: label
				})
			}
		}

		// Snapshot config (style từ global §4.7). Duration metadata cho % progress —
		// metadata vắng/thiếu → 0 (parser chỉ emit 100 ở progress=end, không crash).
		const metadata = await readMetadata(ctx.projectId)
		const duration = metadata && typeof metadata.duration === 'number' && metadata.duration > 0 ? metadata.duration : 0

		const args = buildMuxSubArgs({
			mutedPath,
			wavPath,
			srtName: 'vi.srt',
			style: ctx.config.subtitles.style, // ticket 05 — project config
			outPath
		})
		const opts: SpawnOptions = {
			cwd: ctx.projectDir, // filename phụ đề relative — xem header
			onStderrLine: (line) => ctx.publishLog(line),
			onSpawn: (pid) => void ctx.setPid(pid),
			onProgress: (percent) => ctx.publishProgress(percent),
			progressDurationSeconds: duration
		}
		try {
			const res = await runFfmpeg(args, 'encode', 'ffmpeg (mux_sub)', opts)
			await ctx.setPid(null)
			ensureExit('encode', 'ffmpeg (mux_sub)', res, { output: 'sub.mp4' })
		} catch (error) {
			await ctx.setPid(null)
			// Không artifact nửa vời (§2.1) — dọn output trước khi HALT
			await rm(outPath, { force: true }).catch(() => {})
			throw error
		}
	}
}
