// Đo A/B vocal-fitted PRE (per-unit paragraph) vs POST (dub-rhythm per-line):
// speech runs qua RMS window 50ms, ngưỡng −40 dB — số run, mean run length,
// tổng speech, mean pause. Đặt tên file qua argv.
//   bun .scratch/dub-rhythm/measure-ab.ts <pre.wav> <post.wav>
import * as path from 'node:path'

function decodePcmMono(absPath: string, rate = 8000): Float32Array {
	const tmp = `/tmp/hypercut-ab-${crypto.randomUUID()}.pcm`
	const p = Bun.spawnSync([
		'ffmpeg', '-hide_banner', '-loglevel', 'error',
		'-i', absPath, '-ac', '1', '-ar', String(rate), '-f', 'f32le', tmp
	])
	if (p.exitCode !== 0) throw new Error(`decode fail ${absPath}`)
	const buf = require('node:fs').readFileSync(tmp)
	require('node:fs').unlinkSync(tmp)
	const n = buf.length / 4
	const out = new Float32Array(n)
	for (let i = 0; i < n; i++) out[i] = buf.readFloatLE(i * 4)
	return out
}

interface Run {
	start: number
	end: number
}

function speechRuns(samples: Float32Array, rate: number, winSec = 0.05, thresholdDb = -40): Run[] {
	const win = Math.floor(winSec * rate)
	const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-10))
	const runs: Run[] = []
	let inRun = false
	let runStart = 0
	const hop = win
	for (let i = 0; i + win <= samples.length; i += hop) {
		let peak = 0
		for (let j = i; j < i + win; j++) peak = Math.max(peak, Math.abs(samples[j]))
		const loud = db(peak) > thresholdDb
		if (loud && !inRun) {
			inRun = true
			runStart = i / rate
		} else if (!loud && inRun) {
			inRun = false
			runs.push({ start: runStart, end: i / rate })
		}
	}
	if (inRun) runs.push({ start: runStart, end: samples.length / rate })
	return runs
}

function summarize(name: string, runs: Run[]): void {
	const total = runs.reduce((s, r) => s + (r.end - r.start), 0)
	const meanRun = total / Math.max(1, runs.length)
	const pauses: number[] = []
	for (let i = 1; i < runs.length; i++) pauses.push(runs[i].start - runs[i - 1].end)
	const meanPause = pauses.length ? pauses.reduce((a, b) => a + b, 0) / pauses.length : 0
	console.log(`${name}:`)
	console.log(`  speech runs: ${runs.length}`)
	console.log(`  tổng speech: ${total.toFixed(2)}s`)
	console.log(`  run dài trung bình: ${meanRun.toFixed(2)}s (min ${Math.min(...runs.map((r) => r.end - r.start)).toFixed(2)}, max ${Math.max(...runs.map((r) => r.end - r.start)).toFixed(2)})`)
	console.log(`  pause trung bình giữa runs: ${meanPause.toFixed(2)}s (max ${Math.max(...pauses, 0).toFixed(2)})`)
	console.log(`  runs: ${runs.map((r) => `${r.start.toFixed(2)}–${r.end.toFixed(2)}`).join('  ')}`)
}

const [pre, post] = process.argv.slice(2)
if (!pre || !post) {
	console.error('dùng: bun .scratch/dub-rhythm/measure-ab.ts <pre.wav> <post.wav>')
	process.exit(1)
}
const rate = 8000
const runsPre = speechRuns(decodePcmMono(path.resolve(pre), rate), rate)
const runsPost = speechRuns(decodePcmMono(path.resolve(post), rate), rate)
summarize('PRE (per-unit paragraph)', runsPre)
summarize('POST (dub-rhythm per-line)', runsPost)
