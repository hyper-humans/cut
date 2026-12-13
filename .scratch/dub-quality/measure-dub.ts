// Feedback loop đo chất lượng dub audio (feature dub-quality).
// Decode ĐỒNG NHẤT mọi artifact (mono f32 16 kHz qua ffmpeg) rồi tính RMS
// per bucket trong JS — không lệch seek/format như các lần đo ffmpeg -ss
// thủ công. Verdict PASS/FAIL:
//   Á-PRESERVED  — vùng tiếng la (mặc định 23–25.5s): RMS dub ≥ original − 3 dB
//                  (thiết kế đúng: background mở cỡ full ở vùng không TTS +
//                  vocal stem pass-through → tiếng la gần nguyên trạng)
//   TTS-COVERAGE — vocal-fitted có tiếng (RMS > −50 dB) trong ≥ 1 bucket của
//                  mọi window unit trong plan.json (không synth hụt)
//   ZH-LEAK      — mọi ASR gap (ngoài speech window + TTS overshoot của units)
//                  phải ~câm (≤ −45 dB) trong vocal-fitted, NGOẠI TRỪ window
//                  được phép (tiếng la — truyền qua argv dạng "a-b") — regression
//                  2026-12-13: mute theo fittedDur làm đuôi câu zh lọt qua
// Chạy: bun .scratch/dub-quality/measure-dub.ts <projectDir> [winStart] [winEnd] [allowA-allowB ...]
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'

const projectDir = process.argv[2] ?? '.data/projects/08a61737-f1bd-438e-8bf5-a6fcd0cf0d66'
const winStart = Number(process.argv[3] ?? 23)
const winEnd = Number(process.argv[4] ?? 25.5)
const allowWindows = process.argv.slice(5).map((s) => {
	const [a, b] = s.split('-').map(Number)
	return { start: a, end: b }
})
const RATE = 16000
const BUCKET = 0.5
const LEAK_BUCKET = 0.25 // bucket mảnh cho check leak
const LEAK_THRESHOLD_DB = -45

interface Series {
	name: string
	rms: { t: number; db: number }[]
}

function decodePcm(file: string, videoSource: boolean): Float32Array {
	const args = [
		'-hide_banner', '-loglevel', 'error',
		'-i', file,
		...(videoSource ? ['-vn'] : []),
		'-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'
	]
	const res = spawnSync('ffmpeg', args, { maxBuffer: 512 * 1024 * 1024, encoding: null })
	if (res.status !== 0) throw new Error(`ffmpeg fail cho ${file}: ${res.stderr?.toString()}`)
	return new Float32Array(res.stdout.buffer, res.stdout.byteOffset, Math.floor(res.stdout.byteLength / 4))
}

function rmsPerBucket(samples: Float32Array): { t: number; db: number }[] {
	const per = Math.round(RATE * BUCKET)
	const out: { t: number; db: number }[] = []
	for (let i = 0; i + 1 < Math.ceil(samples.length / per); i++) {
		let sum = 0
		const from = i * per
		const to = Math.min(from + per, samples.length)
		for (let j = from; j < to; j++) sum += samples[j] * samples[j]
		const rms = Math.sqrt(sum / (to - from))
		out.push({ t: i * BUCKET, db: 20 * Math.log10(Math.max(rms, 1e-10)) })
	}
	return out
}

function load(name: string, videoSource = false): Series {
	const samples = decodePcm(path.join(projectDir, name), videoSource)
	return { name, rms: rmsPerBucket(samples) }
}

const orig = load('original.wav')
const vocal = load('vocal.wav')
const bg = load('background.wav')
const fitted = load('dub/vocal-fitted.wav')
const dub = load('dub.mp4', true)

const inWin = (r: { t: number }) => r.t >= winStart && r.t < winEnd
const peakDb = (s: Series) => Math.max(...s.rms.filter(inWin).map((r) => r.db))

console.log(`Project: ${projectDir} | window ${winStart}–${winEnd}s | bucket ${BUCKET}s`)
console.log('\n— RMS per bucket (dB, mono 16k) —')
const names = [orig, vocal, bg, fitted, dub].map((s) => s.name)
const width = Math.max(...names.map((n) => n.length))
console.log(`${'t(s)'.padStart(6)} | ${names.map((n) => n.padStart(width)).join(' | ')}`)
const nRows = Math.max(...[orig, vocal, bg, fitted, dub].map((s) => s.rms.length))
for (let i = 0; i < nRows; i++) {
	const t = i * BUCKET
	if (t < winStart - 2 || t > winEnd + 2) continue
	const cells = [orig, vocal, bg, fitted, dub].map((s) => (s.rms[i] ? s.rms[i].db.toFixed(1).padStart(width) : ''.padStart(width)))
	console.log(`${t.toFixed(1).padStart(6)} | ${cells.join(' | ')}`)
}

console.log('\n— Verdicts —')
let failures = 0
const check = (label: string, pass: boolean, detail: string) => {
	if (!pass) failures++
	console.log(`${pass ? 'PASS' : 'FAIL'}  ${label} — ${detail}`)
}

// Á-PRESERVED: tiếng la phải còn nghe được trong dub — qua background stem mở
// full ở gap (vocal stem KHÔNG pass-through: vùng ngoài transcript có thể là
// tiếng zh ASR bỏ sót → sạch tuyệt đối ưu tiên hơn, regression 2026-12-13).
// Ngưỡng −10 dB so original (background share của tiếng la ≈ −8.5 dB dưới
// full-mix; trước Fix duck là −17 dB với ×0.25 static).
const origPeak = peakDb(orig)
const dubPeak = peakDb(dub)
check(
	'Á-PRESERVED (dub ≥ original−10dB trong window)',
	dubPeak >= origPeak - 10,
	`original peak ${origPeak.toFixed(1)} dB | dub peak ${dubPeak.toFixed(1)} dB | chênh ${(origPeak - dubPeak).toFixed(1)} dB`
)

// TTS-COVERAGE: mọi unit trong plan phải có bucket có tiếng trong vocal-fitted.
interface PlanUnit { unitId: string; window: { start: number; end: number } }
const plan = JSON.parse(readFileSync(path.join(projectDir, 'dub/plan.json'), 'utf8')) as { units: PlanUnit[] }
interface FitEntry { unitId: string; fittedDur: number }
const fitReport = JSON.parse(readFileSync(path.join(projectDir, 'dub/fit-report.json'), 'utf8')) as { units: FitEntry[] }
const fittedDurByUnit = new Map(fitReport.units.map((u) => [u.unitId, u.fittedDur]))
let missing: string[] = []
for (const u of plan.units) {
	const hasVoice = fitted.rms.some((r) => r.t >= u.window.start && r.t < u.window.end && r.db > -50)
	if (!hasVoice) missing.push(u.unitId)
}
check('TTS-COVERAGE (mọi unit có tiếng trong vocal-fitted)', missing.length === 0, missing.length === 0 ? `${plan.units.length} units ok` : `câm: ${missing.join(', ')}`)

// ZH-LEAK: complement của [window.start, max(window.end, start + fittedDur)]
// trong [0, duration video] phải ~câm trong vocal-fitted. Bucket 0.25s đo
// trực tiếp từ PCM fitted (gap ngắn vẫn thấy).
const samples = decodePcm(path.join(projectDir, 'dub/vocal-fitted.wav'))
const totalDur = samples.length / RATE
const inAllow = (a: number, b: number) => allowWindows.some((w) => a < w.end && b > w.start)
const leaks: { from: number; to: number; db: number }[] = []
{
	const per = Math.round(RATE * LEAK_BUCKET)
	const nBuckets = Math.floor(samples.length / per)
	const bucketRms = (i: number) => {
		let sum = 0
		for (let j = i * per; j < (i + 1) * per; j++) sum += samples[j] * samples[j]
		return 20 * Math.log10(Math.max(Math.sqrt(sum / per), 1e-10))
	}
	const muteRegions = plan.units.map((u) => {
		const fittedDur = fittedDurByUnit.get(u.unitId) ?? 0
		return { start: u.window.start, end: Math.max(u.window.end, u.window.start + fittedDur) }
	})
	const covered = (a: number, b: number) => muteRegions.some((r) => a < r.end && b > r.start)
	for (let i = 0; i < nBuckets; i++) {
		const a = i * LEAK_BUCKET
		const b = a + LEAK_BUCKET
		if (covered(a, b) || inAllow(a, b)) continue
		const db = bucketRms(i)
		if (db > LEAK_THRESHOLD_DB) leaks.push({ from: a, to: b, db })
	}
}
// Nhóm bucket leak kề nhau cho log gọn (chạy tímChecks: gom run liên tiếp, max dB trong run)
interface LeakRun { from: number; to: number; db: number }
const leakRuns: LeakRun[] = []
for (const l of leaks) {
	const last = leakRuns[leakRuns.length - 1]
	if (last && Math.abs(last.to - l.from) < 1e-6) {
		last.to = l.to
		last.db = Math.max(last.db, l.db)
	} else {
		leakRuns.push({ ...l })
	}
}
const leakGroups = leakRuns.map((r) => `${r.from.toFixed(2)}-${r.to.toFixed(2)}s @ ${r.db.toFixed(1)}dB`)
check(
	`ZH-LEAK (mọi gap ngoài speech window ≤ ${LEAK_THRESHOLD_DB} dB, allow: ${allowWindows.map((w) => `${w.start}-${w.end}`).join(', ') || '—'})`,
	leaks.length === 0,
	leaks.length === 0 ? 'mọi gap câm' : `${leaks.length} bucket: ${leakGroups.join(' | ')}`
)

process.exit(failures === 0 ? 0 : 1)
