// Tests pure helpers dub_tts (ticket 07 + dub-rhythm 01 — spec pipeline-step-spec
// §4.9 + Phụ lục A): hash8(text|voice|model|sentenceSilence) 8 hex = chính
// filename cache per LINE (synth param vào key — đổi param tự vô hiệu cache,
// dub-quality 09); silenceWavBytes cho line text rỗng (creator pattern); realDur
// đo từ wav thật (decode WAV header — pcm s16le 44.1 kHz mono chuẩn normalize);
// modelsDir OS cache convention (app-managed); Piper params hardcode
// (lengthScale 1.0, noiseScale 0.667, noiseWScale 0.8, sentenceSilence 0.25 —
// dub-quality 09: nhịp nghỉ giữa câu).
import { rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, test } from 'bun:test'

import {
	DUB_TRIM_CACHE_KEY,
	dubHash8,
	lineWavFileName,
	silenceWavBytes,
	SILENCE_FALLBACK_SECONDS,
	PIPER_SYNTH_PARAMS,
	piperModelsDir,
	TRIM_KEEP_LEAD_SECONDS,
	TRIM_KEEP_TRAIL_SECONDS,
	trimWavEdgeSilence
} from '@api/pipeline/pure/dub-tts'
import { wavDurationSeconds } from '@api/pipeline/artifacts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'

// ── hash8 + tên file cache per line ─────────────────────────────────────────

describe('dubHash8 + lineWavFileName', () => {
	test('hash8 = 8 ký tự hex, deterministic', () => {
		const h1 = dubHash8('Xin chào', 'hub:doanhdoanh-vietnamese-vi-nmh19xx', '/models/doanhdoanh.onnx', 0.25)
		const h2 = dubHash8('Xin chào', 'hub:doanhdoanh-vietnamese-vi-nmh19xx', '/models/doanhdoanh.onnx', 0.25)
		expect(h1).toMatch(/^[0-9a-f]{8}$/)
		expect(h1).toBe(h2)
	})

	test('đổi text / voice / model / sentenceSilence bất kỳ → hash đổi', () => {
		const base = dubHash8('a', 'v', 'm', 0.25)
		expect(dubHash8('b', 'v', 'm', 0.25)).not.toBe(base)
		expect(dubHash8('a', 'v2', 'm', 0.25)).not.toBe(base)
		expect(dubHash8('a', 'v', 'm2', 0.25)).not.toBe(base)
		expect(dubHash8('a', 'v', 'm', 0)).not.toBe(base) // đổi synth param → cache tự vô hiệu
	})

	test('filename = {unitId}-{lineNo}-{hash8}.wav — đúng layout artifact §4.9 (dub-rhythm 01)', () => {
		const name = lineWavFileName('u-012', 0, 'text', 'voice', 'model')
		expect(name).toMatch(/^u-012-1-[0-9a-f]{8}\.wav$/)
		expect(name.endsWith(`${dubHash8('text', 'voice', 'model', PIPER_SYNTH_PARAMS.sentenceSilence)}.wav`)).toBe(true)
		expect(lineWavFileName('u-012', 2, 'text', 'voice', 'model')).toMatch(/^u-012-3-[0-9a-f]{8}\.wav$/)
	})

	test('line khác cùng text → cùng hash8, khác filename (unitId+lineNo phân biệt)', () => {
		const h = dubHash8('cùng text', 'v', 'm', 0.25)
		expect(lineWavFileName('u-001', 0, 'cùng text', 'v', 'm')).toBe(`u-001-1-${h}.wav`)
		expect(lineWavFileName('u-001', 1, 'cùng text', 'v', 'm')).toBe(`u-001-2-${h}.wav`)
		expect(lineWavFileName('u-002', 0, 'cùng text', 'v', 'm')).toBe(`u-002-1-${h}.wav`)
	})
})

// ── silenceWavBytes — line text rỗng → silence thay synth (dub-rhythm 01) ────

describe('silenceWavBytes', () => {
	test('pcm s16 mono 44.1k, duration = SILENCE_FALLBACK_SECONDS, samples = 0', async () => {
		const buf = silenceWavBytes()
		const tmp = path.join('/tmp', `hypercut-silence-${crypto.randomUUID()}.wav`)
		await Bun.write(tmp, buf)
		try {
			expect(await wavDurationSeconds(tmp)).toBeCloseTo(SILENCE_FALLBACK_SECONDS, 3)
			// header + data — data toàn 0
			const data = buf.subarray(44)
			expect(buf.length).toBe(44 + Math.round(SILENCE_FALLBACK_SECONDS * 44100) * 2)
			expect(data.every((b) => b === 0)).toBe(true)
		} finally {
			await rm(tmp, { force: true })
		}
	})

	test('custom seconds + sampleRate — frames = ceil đúng', () => {
		const buf = silenceWavBytes(0.3, 22050)
		expect(buf.length).toBe(44 + Math.round(0.3 * 22050) * 2)
	})
})

// ── wavDurationSeconds — decode WAV header (realDur đo từ wav thật) ─────────

describe('wavDurationSeconds', () => {
	test('pcm s16le mono 22050 — N samples → N/22050 giây', async () => {
		const buf = makeSineWav({ sampleRate: 22050, channels: 1, seconds: 0.4, bitDepth: 16 })
		const tmp = path.join('/tmp', `hypercut-wavdur-${crypto.randomUUID()}.wav`)
		await Bun.write(tmp, buf)
		try {
			expect(await wavDurationSeconds(tmp)).toBeCloseTo(0.4, 3)
		} finally {
			await rm(tmp, { force: true })
		}
	})

	test('pcm s16le stereo 44100 (stem chuẩn normalize) — cùng công thức', async () => {
		const buf = makeSineWav({ sampleRate: 44100, channels: 2, seconds: 1.0, bitDepth: 16 })
		const tmp = path.join('/tmp', `hypercut-wavdur-${crypto.randomUUID()}.wav`)
		await Bun.write(tmp, buf)
		try {
			expect(await wavDurationSeconds(tmp)).toBeCloseTo(1.0, 3)
		} finally {
			await rm(tmp, { force: true })
		}
	})

	test('file hỏng / không phải WAV → null (không throw)', async () => {
		const tmp = path.join('/tmp', `hypercut-wavdur-${crypto.randomUUID()}.txt`)
		await Bun.write(tmp, 'chẳng phải wav')
		try {
			expect(await wavDurationSeconds(tmp)).toBeNull()
		} finally {
			await rm(tmp, { force: true })
		}
	})

	test('file không tồn tại → null', async () => {
		expect(await wavDurationSeconds('/tmp/khong-ton-tai-xyz.wav')).toBeNull()
	})
})

// ── Piper params hardcode v1 + modelsDir OS cache ───────────────────────────

describe('PIPER_SYNTH_PARAMS + piperModelsDir', () => {
	test('params hardcode: lengthScale 1.0, noiseScale 0.667, noiseWScale 0.8, sentenceSilence 0.25 (dub-quality 09)', () => {
		expect(PIPER_SYNTH_PARAMS).toEqual({ lengthScale: 1.0, noiseScale: 0.667, noiseWScale: 0.8, sentenceSilence: 0.25 })
	})

		test('modelsDir = OS cache convention (darwin: ~/Library/Caches, linux: XDG_CACHE_HOME|~/.cache)', () => {
			const dir = piperModelsDir()
			if (process.platform === 'darwin') expect(dir).toBe(path.join(os.homedir(), 'Library', 'Caches', 'hypercut', 'piper'))
			else expect(dir).toContain('hypercut')
		})
	})

	// ── trimWavEdgeSilence — cắt silence đầu/đuôi Piper (dub-sync) ──────────────

	function makeSegmentedWav(segments: Array<{ seconds: number; amplitude: number }>, sampleRate = 44100): Buffer {
		const totalFrames = segments.reduce((s, seg) => s + Math.round(seg.seconds * sampleRate), 0)
		const dataSize = totalFrames * 2
		const buf = Buffer.alloc(44 + dataSize)
		buf.write('RIFF', 0)
		buf.writeUInt32LE(36 + dataSize, 4)
		buf.write('WAVE', 8)
		buf.write('fmt ', 12)
		buf.writeUInt32LE(16, 16)
		buf.writeUInt16LE(1, 20)
		buf.writeUInt16LE(1, 22)
		buf.writeUInt32LE(sampleRate, 24)
		buf.writeUInt32LE(sampleRate * 2, 28)
		buf.writeUInt16LE(2, 32)
		buf.writeUInt16LE(16, 34)
		buf.write('data', 36)
		buf.writeUInt32LE(dataSize, 40)
		let frame = 0
		for (const seg of segments) {
			const n = Math.round(seg.seconds * sampleRate)
			for (let i = 0; i < n; i++) {
				const sample = seg.amplitude === 0 ? 0 : Math.round(seg.amplitude * 32767 * Math.sin((2 * Math.PI * 440 * i) / sampleRate))
				buf.writeInt16LE(sample, 44 + (frame + i) * 2)
			}
			frame += n
		}
		return buf
	}

	describe('trimWavEdgeSilence — cắt silence biên Piper, giữ margin + pause nội bộ', () => {
		test('250ms silence đầu + 300ms speech + 250ms silence đuôi → giữ margin đầu/đuôi', () => {
			const wav = makeSegmentedWav([
				{ seconds: 0.25, amplitude: 0 },
				{ seconds: 0.3, amplitude: 0.4 },
				{ seconds: 0.25, amplitude: 0 }
			])
			const trimmed = trimWavEdgeSilence(wav)
			const dur = (trimmed.length - 44) / 2 / 44100
			const expected = 0.3 + TRIM_KEEP_LEAD_SECONDS + TRIM_KEEP_TRAIL_SECONDS
			expect(dur).toBeCloseTo(expected, 2)
		})

		test('giữ nguyên internal pause — chỉ cắt từ hai biên vào', () => {
			const wav = makeSegmentedWav([
				{ seconds: 0.25, amplitude: 0 },
				{ seconds: 0.2, amplitude: 0.4 },
				{ seconds: 0.25, amplitude: 0 },
				{ seconds: 0.2, amplitude: 0.4 },
				{ seconds: 0.25, amplitude: 0 }
			])
			const trimmed = trimWavEdgeSilence(wav)
			const dur = (trimmed.length - 44) / 2 / 44100
			const expected = 0.65 + TRIM_KEEP_LEAD_SECONDS + TRIM_KEEP_TRAIL_SECONDS
			expect(dur).toBeCloseTo(expected, 2)
		})

		test('không có silence thừa (0ms hoặc ngắn hơn margin) → giữ nguyên duration', () => {
			const noSil = makeSineWav({ sampleRate: 44100, channels: 1, seconds: 0.3 })
			expect((trimWavEdgeSilence(noSil).length - 44) / 2 / 44100).toBeCloseTo(0.3, 3)

			const shortSil = makeSegmentedWav([
				{ seconds: 0.015, amplitude: 0 },
				{ seconds: 0.3, amplitude: 0.4 },
				{ seconds: 0.015, amplitude: 0 }
			])
			expect((trimWavEdgeSilence(shortSil).length - 44) / 2 / 44100).toBeCloseTo(0.33, 3)
		})

		test('WAV câm hoàn toàn → giữ nguyên, không bao giờ xuất 0-sample', () => {
			const silent = silenceWavBytes(0.3, 44100)
			const out = trimWavEdgeSilence(silent)
			expect(out.length).toBe(silent.length)
		})

		test('đổi trimKey → dubHash8 đổi (vô hiệu cache WAV chưa trim cũ)', () => {
			expect(DUB_TRIM_CACHE_KEY.length).toBeGreaterThan(0)
			expect(dubHash8('a', 'v', 'm', 0.25, DUB_TRIM_CACHE_KEY)).not.toBe(dubHash8('a', 'v', 'm', 0.25, ''))
		})
	})
