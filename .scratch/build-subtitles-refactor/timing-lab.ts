// Lab chốt spec timing word-anchored (ticket 05) — chạy data THẬT project
// 08a61737 (fixture golden ticket 08) + textFinal thật từ polish lab (ticket 04),
// so 3 phương án timing để chọn công thức thắng. KHÔNG phải test tự động —
// script chạy tay `bun run .scratch/build-subtitles-refactor/timing-lab.ts`.
//
//   v1legacy — công thức hiện có (không clamp cue kế khác segment) → đếm đè
//   A hold   — base = max(winEnd + extMin, start + minDur), ceiling gồm nextStart − gap
//   B fillCap— fill-to-next capped extMax (linger ở pause lớn)
//
// Đo: overlap, cue dưới minDur, cps thật trên duration hiển thị (flags), hold
// sau speech, ranh giới tại 2 gap thật (0.72s / 8.47s) + cuối video.
import { readFileSync } from 'node:fs'
import { REAL_SEGMENTS } from '../../src/api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper'
import { charLen, normalizeText } from '../../src/api/pipeline/pure/line-split'
import {
	chunkZhSegment,
	mergeShortChunks,
	mechanicalSplitChunk,
	type ZhChunk,
} from '../../src/api/pipeline/pure/zh-chunk'

const PROJECT_DIR = '.data/projects/08a61737-f1bd-438e-8bf5-a6fcd0cf0d66'
const POLISH_REPORT = '.scratch/build-subtitles-refactor/polish-lab-report.json'

// Constraints vi — đúng DEFAULT_GLOBAL_CONFIG (số config thuộc ticket 06)
const CONSTRAINTS = { cps: 17, minCueDuration: 0.625, maxCueDuration: 7, extensionMin: 0.5, extensionMax: 2 }
const META = JSON.parse(readFileSync(`${PROJECT_DIR}/metadata.json`, 'utf8')) as {
	duration: number
	video: { fps: number }
}
const { duration: videoDuration } = META
const fps = META.video.fps
const gap = 2 / fps // 2 frames
const EPS = 1e-9

// ── Chunk pipeline như stage tương lai (y hệt polish lab — cùng 24 chunks) ──
interface Cue {
	segmentId: string
	text: string // vi textFinal (NFC)
	chars: number
	start: number // word anchor
	speechEnd: number // word anchor
}
const polish = JSON.parse(readFileSync(POLISH_REPORT, 'utf8')) as {
	reports: { segmentId: string; texts: string[] }[]
}
const textBySegment = new Map(polish.reports.map((r) => [r.segmentId, r.texts]))

const cues: Cue[] = []
for (const seg of REAL_SEGMENTS) {
	let chunks: ZhChunk[] = mergeShortChunks(chunkZhSegment(seg, CONSTRAINTS), CONSTRAINTS)
	chunks = chunks.flatMap((c) => (c.overCapNoPunct ? mechanicalSplitChunk(c, seg.words ?? [], CONSTRAINTS) : [c]))
	const texts = textBySegment.get(seg.id)
	if (!texts || texts.length !== chunks.length) {
		console.error(`${seg.id}: polish report lệch chunks (${texts?.length} vs ${chunks.length})`)
		process.exit(1)
	}
	chunks.forEach((c, i) => {
		cues.push({
			segmentId: seg.id,
			text: normalizeText(texts[i]),
			chars: charLen(normalizeText(texts[i])),
			start: c.window.start,
			speechEnd: c.window.end,
		})
	})
}
console.log(`Cues: ${cues.length} từ ${REAL_SEGMENTS.length} segments | fps ${fps} (gap ${gap.toFixed(4)}s) | video ${videoDuration}s`)

// ── 3 phương án ─────────────────────────────────────────────────────────────
interface Timed {
	start: number
	end: number
	flags: string[]
}
type Variant = (i: number) => { start: number; end: number }

const v1Legacy: Variant = (i) => {
	// Công thức hiện có: cue cuối segment KHÔNG biết cue kế (đè chéo segment)
	// — starts word-anchored để cô lập đúng bug clamp.
	const c = cues[i]
	const isLastOfSegment = i === cues.length - 1 || cues[i + 1].segmentId !== c.segmentId
	const base = isLastOfSegment
		? Math.max(c.speechEnd + CONSTRAINTS.extensionMin, c.start + CONSTRAINTS.minCueDuration)
		: cues[i + 1].start - gap
	const end = Math.min(base, c.start + CONSTRAINTS.maxCueDuration, c.speechEnd + CONSTRAINTS.extensionMax, videoDuration)
	return { start: c.start, end }
}

const aHold: Variant = (i) => {
	// Q1 đề xuất: hold extensionMin ở pause lớn, clamp toàn cục thắng khi xung đột
	const c = cues[i]
	const base = Math.max(c.speechEnd + CONSTRAINTS.extensionMin, c.start + CONSTRAINTS.minCueDuration)
	const ceiling = Math.min(
		c.speechEnd + CONSTRAINTS.extensionMax,
		c.start + CONSTRAINTS.maxCueDuration,
		i + 1 < cues.length ? cues[i + 1].start - gap : Number.POSITIVE_INFINITY,
		videoDuration,
	)
	return { start: c.start, end: Math.min(base, ceiling) }
}

const bFillCap: Variant = (i) => {
	// Q1 alternative: fill-to-next capped extensionMax — linger ở pause lớn
	const c = cues[i]
	const hasNext = i + 1 < cues.length
	const base = hasNext ? Math.min(cues[i + 1].start - gap, c.speechEnd + CONSTRAINTS.extensionMax) : c.speechEnd + CONSTRAINTS.extensionMin
	const end = Math.min(Math.max(base, c.start + CONSTRAINTS.minCueDuration), c.speechEnd + CONSTRAINTS.extensionMax, c.start + CONSTRAINTS.maxCueDuration, videoDuration)
	return { start: c.start, end }
}

const flagsOf = (t: Timed, i: number): string[] => {
	const c = cues[i]
	const dur = Math.max(t.end - t.start, 0.001)
	const flags: string[] = []
	if (c.chars / dur > CONSTRAINTS.cps + EPS) flags.push('CPS')
	if (i + 1 < cues.length && t.end > cues[i + 1].start + EPS) flags.push('OVERLAP')
	if (t.end < t.start - EPS) flags.push('REVERSED')
	if (t.end > videoDuration + EPS || t.start > videoDuration + EPS) flags.push('OUTSIDE')
	return flags
}

// ── Đo ──────────────────────────────────────────────────────────────────────
const run = (name: string, variant: Variant) => {
	const timed = cues.map((_, i) => {
		const { start, end } = variant(i)
		return { start, end, flags: flagsOf({ start, end, flags: [] }, i) }
	})
	const overlaps = timed.filter((t) => t.flags.includes('OVERLAP')).length
	const reversed = timed.filter((t) => t.flags.includes('REVERSED')).length
	const cpsFlags = timed.filter((t) => t.flags.includes('CPS')).length
	const durs = timed.map((t, i) => t.end - t.start)
	const underMin = timed.map((t, i) => ({ i, d: durs[i] })).filter((x) => x.d < CONSTRAINTS.minCueDuration - EPS)
	const holds = timed.map((t, i) => Math.max(0, t.end - cues[i].speechEnd))
	const realCps = timed.map((t, i) => cues[i].chars / Math.max(t.end - t.start, 0.001))
	console.log(`\n══ ${name}: ${overlaps} đè | ${reversed} đảo | ${cpsFlags} flag CPS | under-min ${underMin.length}`)
	console.log(
		`   dur p50 ${median(durs).toFixed(2)}s min ${Math.min(...durs).toFixed(3)}s | cps p50 ${median(realCps).toFixed(1)} max ${Math.max(...realCps).toFixed(1)} | hold sau speech p50 ${median(holds).toFixed(2)}s max ${Math.max(...holds).toFixed(2)}s`,
	)
	if (underMin.length)
		console.log(
			`   under-min: ${underMin.map((x) => `${cues[x.i].segmentId}#${x.i} ${x.d.toFixed(3)}s`).join(', ')}`,
		)
	return { timed, cpsFlags, overlaps }
}

const median = (xs: number[]): number => {
	const s = [...xs].sort((a, b) => a - b)
	return s[Math.floor(s.length / 2)]
}

run('v1legacy (bug gốc — không clamp chéo segment)', v1Legacy)
const ra = run('A hold (đề xuất Q1)', aHold)
const rb = run('B fillCap (linger extMax ở pause lớn)', bFillCap)

// ── Ranh giới quan trọng — đối chiếu A vs B từng cue ────────────────────────
const row = (label: string, i: number, t: { start: number; end: number }) =>
	console.log(
		`   ${label.padEnd(28)} ${cues[i].segmentId}#${i} [${t.start.toFixed(2)} → ${t.end.toFixed(2)}] dur ${(t.end - t.start).toFixed(2)}s cps ${(cues[i].chars / Math.max(t.end - t.start, 0.001)).toFixed(1)} "${cues[i].text.slice(0, 38)}"`,
	)
console.log(`\n── Ranh giới: gap 0.72s (seg-003→004), 8.47s (seg-004→005), cuối video (speech 59.98 / ${videoDuration}s)`)
const bounds: [string, number][] = [
	['seg-003 chunk cuối', cues.findIndex((c) => c.segmentId === 'seg-004') - 1],
	['seg-004 (4 words)', cues.findIndex((c) => c.segmentId === 'seg-004')],
	['seg-004 chunk cuối', cues.findIndex((c) => c.segmentId === 'seg-005') - 1],
	['cue cuối video', cues.length - 1],
]
for (const [label, i] of bounds) {
	row('v1legacy', i, { start: v1Legacy(i).start, end: v1Legacy(i).end })
	row('A hold', i, aHold(i))
	row('B fillCap', i, bFillCap(i))
	console.log('   ' + '─'.repeat(90))
}

// ── Bảng cue đầy đủ phương án thắng (A) để soi ranh giới ngữ nghĩa ──────────
console.log(`\n── Toàn bộ cues — A hold`)
cues.forEach((c, i) => {
	const t = ra.timed[i]
	const mark = t.flags.length ? ` ⚑${t.flags.join(',')}` : ''
	console.log(
		`  ${String(i + 1).padStart(2)} ${c.segmentId} [${t.start.toFixed(2)}→${t.end.toFixed(2)}] ${(t.end - t.start).toFixed(2)}s cps ${(c.chars / Math.max(t.end - t.start, 0.001)).toFixed(1)}${mark} | ${c.text}`,
	)
})
void rb
