// Feedback loop dub-sync (diagnosing-bugs Phase 1): audit sync sub–dub từ
// artifacts CHỈ JSON (không decode wav — fast, deterministic) + verdict PASS/FAIL
// theo contract dub-rhythm 02 v2: line được phép trễ tối đa DRIFT_TOLERANCE
// (0.3s) sau cue.start của nó.
//   SYNC-DRIFT      — drift = line.start (fit-report) − cue.start (subtitles.json)
//   PAUSE-STARVED   — cặp line liền nhau phát back-to-back (gap ≤ 5ms) — hết nhịp
//                     nghỉ gốc, run liên tục ≥ 20 line = "đọc máy khâu"
//   TTS-OVERSIZE    — line có realDur/speed > cue window + 0.1s (không vừa kể cả
//                     không drift) — nguyên nhân gốc tích drift
//   PERCEPTUAL-LATE — cần wav: speech thật bắt đầu (bỏ lead silence) trễ > 0.3s
//                     sau cue.start, hoặc SAU khi cue đã biến mất (--perceptual)
// Chạy: bun .scratch/dub-sync/audit-dub-sync.ts <projectDir> [--perceptual]
import { readFileSync } from 'node:fs'
import * as path from 'node:path'

const DRIFT_TOLERANCE = 0.3 // contract dub-rhythm 02 v2 (pure/dub-fit.ts)
// Onset mềm dưới ngưỡng trim −45 dBFS (phụ âm h/d/ph…) được trimmer chủ đích
// giữ nguyên — đo threshold −40 dBFS bắt được ramp đó nên nới epsilon 50ms
const ONSET_EPSILON = 0.05
const EPS = 0.005
const args = process.argv.slice(2)
const projectDir = args[0] ?? '.data/projects/b7f26f1f-24d3-4dd2-9fb5-2a1a9d81a648'
const perceptual = args.includes('--perceptual')

const subs = JSON.parse(readFileSync(path.join(projectDir, 'subtitles.json'), 'utf8')) as {
	cues: Array<{ id: string; start: number; end: number; text: string }>
}
const fit = JSON.parse(readFileSync(path.join(projectDir, 'dub/fit-report.json'), 'utf8')) as {
	units: Array<{ unitId: string; chunkIndex: number; speed: number; flags: string[]; lines: Array<{ cueId: string; start: number; end: number; realDur: number; fittedDur: number; truncated: boolean }> }>
}
const cues = new Map(subs.cues.map((c) => [c.id, c]))
// unit mang flag DRIFT = drift residual đã báo (chunk dày đặc không tách được ở
// speed ≤ accept — chấp nhận theo lựa chọn dub-sync); drift LẶNG LẺ (không flag)
// là regression.
const driftFlaggedCues = new Set(
	fit.units.flatMap((u) => (u.flags.includes('DRIFT') ? u.lines.map((l) => l.cueId) : []))
)

// ── SYNC-DRIFT ────────────────────────────────────────────────────────────────
interface Row { cueId: string; drift: number; late: number; zeroGap: boolean; speed: number }
const rows: Row[] = []
let prevEnd = Number.NEGATIVE_INFINITY
for (const u of fit.units) {
	for (const l of u.lines) {
		const c = cues.get(l.cueId)
		if (!c) throw new Error(`fit-report line ${l.cueId} không có trong subtitles.json`)
		const drift = l.start - c.start
		const zeroGap = Number.isFinite(prevEnd) && Math.abs(l.start - prevEnd) <= 0.005
		rows.push({ cueId: l.cueId, drift, late: drift, zeroGap, speed: u.speed })
		prevEnd = l.end
	}
}
rows.sort((a, b) => b.drift - a.drift)
const over = rows.filter((r) => r.drift > DRIFT_TOLERANCE + EPS)
const maxDrift = rows[0].drift
const silentOver = over.filter((r) => !driftFlaggedCues.has(r.cueId))

// ── PAUSE-STARVED: run back-to-back dài nhất ──────────────────────────────────
let runLen = 1
let maxRun = 1
let maxRunAt = ''
for (let i = 1; i < rows.length; i++) {
	if (rows[i].zeroGap) {
		runLen++
		if (runLen > maxRun) {
			maxRun = runLen
			maxRunAt = rows[i].cueId
		}
	} else runLen = 1
}

// ── TTS-OVERSIZE: realDur/speed > window + 0.1s ───────────────────────────────
const oversized: Array<{ cueId: string; ratio: number; win: number }> = []
for (const u of fit.units) {
	for (const l of u.lines) {
		const c = cues.get(l.cueId)!
		const win = c.end - c.start
		const fitted = l.realDur / u.speed
		if (fitted > win + 0.1) oversized.push({ cueId: l.cueId, ratio: fitted / win, win })
	}
}

// ── PERCEPTUAL-LATE (optional — decode lead silence per TTS wav qua ffmpeg) ───
let perceptualStats: { late03: number; afterCueGone: number; worst: Array<{ cueId: string; late: number; afterGone: number; text: string }> } | null = null
if (perceptual) {
	const { execFileSync } = await import('node:child_process')
	const man = JSON.parse(readFileSync(path.join(projectDir, 'dub/tts/manifest.json'), 'utf8')) as {
		units: Array<{ cueId: string; file: string; realDur: number }>
	}
	const byCue = new Map(man.units.map((m) => [m.cueId, m]))
	const fitByCue = new Map(fit.units.flatMap((u) => u.lines.map((l) => [l.cueId, l])))
	const leadCache = new Map<string, number>()
	const leadOf = (file: string): number => {
		const hit = leadCache.get(file)
		if (hit !== undefined) return hit
		const tmp = `/tmp/dubsync-lead-${crypto.randomUUID()}.raw`
		execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', path.join(projectDir, 'dub/tts', file), '-ac', '1', '-ar', '8000', '-f', 'f32le', tmp], { stdio: ['ignore', 'ignore', 'ignore'] })
		const buf = readFileSync(tmp)
		execFileSync('rm', ['-f', tmp])
		const s = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
		const rate = 8000
		// f32 −1..1; ngưỡng 0.01 ≈ −40 dBFS — cùng ngưỡng measure-dub
		let first = 0
		while (first < s.length && Math.abs(s[first]) < 0.01) first++
		const lead = first / rate
		leadCache.set(file, lead)
		return lead
	}
	const stats = { late03: 0, late03Silent: 0, afterCueGone: 0, worst: [] as Array<{ cueId: string; late: number; afterGone: number; text: string }> }
	for (const u of fit.units) {
		for (const l of u.lines) {
			const c = cues.get(l.cueId)!
			const m = byCue.get(l.cueId)
			if (!m) continue
			const lead = leadOf(m.file) / u.speed
			const speechStart = l.start + lead
			const late = speechStart - c.start
			const afterGone = speechStart - c.end
			if (late > DRIFT_TOLERANCE + ONSET_EPSILON) {
				stats.late03++
				if (!driftFlaggedCues.has(l.cueId)) stats.late03Silent++
			}
			if (afterGone > 0) stats.afterCueGone++
			stats.worst.push({ cueId: l.cueId, late, afterGone, text: c.text })
		}
	}
	stats.worst.sort((a, b) => b.late - a.late)
	perceptualStats = stats
}

// ── Verdicts ──────────────────────────────────────────────────────────────────
let failures = 0
const check = (label: string, pass: boolean, detail: string) => {
	if (!pass) failures++
	console.log(`${pass ? 'PASS' : 'FAIL'}  ${label} — ${detail}`)
}

console.log(`Project: ${projectDir}`)
console.log(`Lines: ${rows.length} | drift > ${DRIFT_TOLERANCE}s: ${over.length} | max drift: ${maxDrift >= 0 ? '+' : ''}${maxDrift.toFixed(2)}s`)
console.log(`Top 10 drift:`)
for (const r of rows.slice(0, 10)) {
	const c = cues.get(r.cueId)!
	console.log(`  ${r.cueId} speed=${r.speed} drift=${r.drift >= 0 ? '+' : ''}${r.drift.toFixed(2)}s | ${c.text}`)
}
console.log('')

check(
	`SYNC-DRIFT (mọi line drift ≤ ${DRIFT_TOLERANCE}s, NGOẠI TRỪ unit đã flag DRIFT)`,
	silentOver.length === 0,
	silentOver.length === 0
		? over.length === 0
			? 'contract đứng (0 vi phạm)'
			: `${over.length} line vi phạm residual — ĐỀU đã flag DRIFT trong fit-report (hiện thay vì im lặng)`
		: `${silentOver.length}/${over.length} line vi phạm MÀ KHÔNG có flag DRIFT (regression — tệ nhất: ${rows[0].cueId}, drift ${maxDrift >= 0 ? '+' : ''}${maxDrift.toFixed(2)}s)`
)
check(
	'PAUSE-STARVED (không run back-to-back ≥ 20 line)',
	maxRun < 20,
	`run dài nhất ${maxRun} line (từ ${maxRunAt}) — drift zone đọc liền hơi thở không`
)
check(
	'TTS-OVERSIZE (line vừa window sau speed, chênh ≤ 0.1s)',
	oversized.length < rows.length * 0.1,
	`${oversized.length}/${rows.length} line realDur/speed > window + 0.1s`
)
if (perceptualStats) {
	check(
		`PERCEPTUAL-LATE (speech thật trễ ≤ ${DRIFT_TOLERANCE}s, NGOẠI TRỪ unit đã flag DRIFT)`,
		perceptualStats.late03Silent === 0 && perceptualStats.afterCueGone === 0,
		`${perceptualStats.late03Silent}/${perceptualStats.late03} line speech trễ KHÔNG flag; ${perceptualStats.afterCueGone} line bắt đầu SAU khi cue đã tắt`
	)
}

console.log(`\n=> ${failures === 0 ? 'GREEN — dub sync đạt contract' : `RED — ${failures} verdict fail`}`)
process.exit(failures === 0 ? 0 : 1)
