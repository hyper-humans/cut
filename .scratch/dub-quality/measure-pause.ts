// Lab đo pause giữa câu của Piper thật (dub-quality 09 — Fix sentenceSilence).
// Synth 1 unit đa câu (u-008 thật của project 08a61737) với sentenceSilence
// 0 (cũ) vs 0.25 (mới) → đo các khoảng lặng nội bộ ≥ 150ms qua PCM mono 16k.
// Loop red-capable: cấu hình cũ (ss=0) không có gap nào ≥ 150ms; cấu hình mới
// phải có ít nhất 1 gap ≥ 0.2s sau dấu "!" (nhịp nghỉ nghe được).
// Chạy: bun .scratch/dub-quality/measure-pause.ts
import { spawnSync } from 'node:child_process'
import { unlinkSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const VOICE = 'hub:doanhdoanh-vietnamese-vi-nmh19xx' // voice thật của project 08a61737
const TEXT = 'Chết tiệt! Ám Tộc Đệ Nhất Chiến Vương ôm chặt vai phải, máu tươi trào ra không ngừng từ chỗ đứt lìa tay.'

const RATE = 16000

async function synthWav(sentenceSilence: number): Promise<Buffer> {
	process.env.PIPER_ESPEAK_BRIDGE ??= '0' // guard CLI phonemizer — y hệt stages/dub-tts
	const { PiperNativeTTS } = await import('pipertts')
	const modelsDir = path.join(os.homedir(), 'Library', 'Caches', 'hypercut', 'piper')
	const nativeDataDir = path.join(os.homedir(), 'Library', 'Caches', 'hypercut', 'piper-data')
	const tts = await PiperNativeTTS.load({ model: VOICE, modelsDir, nativeDataDir })
	const result = await tts.synthesize(TEXT, {
		lengthScale: 1.0,
		noiseScale: 0.667,
		noiseWScale: 0.8,
		sentenceSilence,
		outputFormat: 'wav',
		normalizeAudio: false
	})
	return Buffer.from(result.audio)
}

function wavToPcmMono16k(wav: Buffer): Float32Array {
	const tmp = `/tmp/hypercut-pause-${crypto.randomUUID()}.wav`
	writeFileSync(tmp, wav)
	const res = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', tmp, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], {
		maxBuffer: 256 * 1024 * 1024,
		encoding: null
	})
	unlinkSync(tmp)
	if (res.status !== 0) throw new Error(`ffmpeg fail: ${res.stderr?.toString()}`)
	return new Float32Array(res.stdout.buffer, res.stdout.byteOffset, Math.floor(res.stdout.byteLength / 4))
}

// Các khoảng lặng nội bộ (RMS bucket 25ms < ngưỡng) ≥ minGapMs
function silenceGaps(samples: Float32Array, minGapMs = 150): { atMs: number; durMs: number }[] {
	const bucket = Math.round(RATE * 0.025)
	const THRESHOLD_DB = -45
	const gaps: { atMs: number; durMs: number }[] = []
	let runStart: number | null = null
	for (let i = 0; i + 1 < Math.ceil(samples.length / bucket); i++) {
		let sum = 0
		const from = i * bucket
		const to = Math.min(from + bucket, samples.length)
		for (let j = from; j < to; j++) sum += samples[j] * samples[j]
		const rms = Math.sqrt(sum / (to - from))
		const silent = 20 * Math.log10(Math.max(rms, 1e-10)) < THRESHOLD_DB
		if (silent && runStart === null) runStart = i
		if (!silent && runStart !== null) {
			const durMs = (i - runStart) * 25
			if (durMs >= minGapMs) gaps.push({ atMs: runStart * 25, durMs })
			runStart = null
		}
	}
	if (runStart !== null) {
		const durMs = (Math.ceil(samples.length / bucket) - runStart) * 25
		if (durMs >= minGapMs) gaps.push({ atMs: runStart * 25, durMs }) // đuôi file
	}
	return gaps
}

let failures = 0
const check = (label: string, pass: boolean, detail: string) => {
	if (!pass) failures++
	console.log(`${pass ? 'PASS' : 'FAIL'}  ${label} — ${detail}`)
}

for (const ss of [0, 0.25]) {
	const wav = await synthWav(ss)
	const samples = wavToPcmMono16k(wav)
	const durS = samples.length / RATE
	const internal = silenceGaps(samples).filter((g) => g.atMs + g.durMs < durS * 1000 - 300) // bỏ đuôi file
	const maxInternal = internal.length > 0 ? Math.max(...internal.map((g) => g.durMs)) : 0
	console.log(`sentenceSilence=${ss}: dur ${durS.toFixed(2)}s | gaps nội bộ ≥150ms: ${internal.length} ${JSON.stringify(internal)}`)
	if (ss === 0) {
		// Piper còn pause tự nhiên sau "!" (~400ms đo được) — bug là KHÔNG có phần
		// thêm của sentenceSilence: gap sau câu chốt < 500ms
		check('ss=0 (cũ): gap sau "!" < 500ms (chỉ pause tự nhiên)', maxInternal < 500, `max gap nội bộ ${maxInternal}ms`)
	} else {
		// +0.25s của sentenceSilence phải nghe được: gap sau "!" ≥ 500ms (đo 650ms)
		check('ss=0.25 (mới): gap sau "!" ≥ 500ms (nhịp nghỉ rõ)', maxInternal >= 500, `max gap nội bộ ${maxInternal}ms`)
	}
}

process.exit(failures === 0 ? 0 : 1)
