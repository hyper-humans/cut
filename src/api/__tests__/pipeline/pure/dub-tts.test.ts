// Tests pure helpers dub_tts (ticket 07 — spec pipeline-step-spec §4.9 + Phụ
// lục A): hash8(text|voice|model) 8 hex = chính filename cache per unit;
// realDur đo từ wav thật (decode WAV header — pcm s16le 44.1 kHz mono chuẩn
// normalize); modelsDir OS cache convention (app-managed); Piper params
// hardcode v1 (lengthScale 1.0, noiseScale 0.667, noiseWScale 0.8,
// sentenceSilence 0 — Phụ lục A).
import { rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, test } from 'bun:test'

import { dubHash8, unitWavFileName, PIPER_SYNTH_PARAMS, piperModelsDir } from '@api/pipeline/pure/dub-tts'
import { wavDurationSeconds } from '@api/pipeline/artifacts'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'

// ── hash8 + tên file cache per unit ─────────────────────────────────────────

describe('dubHash8 + unitWavFileName', () => {
	test('hash8 = 8 ký tự hex, deterministic', () => {
		const h1 = dubHash8('Xin chào', 'hub:doanhdoanh-vietnamese-vi-nmh19xx', '/models/doanhdoanh.onnx')
		const h2 = dubHash8('Xin chào', 'hub:doanhdoanh-vietnamese-vi-nmh19xx', '/models/doanhdoanh.onnx')
		expect(h1).toMatch(/^[0-9a-f]{8}$/)
		expect(h1).toBe(h2)
	})

	test('đổi text / voice / model bất kỳ → hash đổi', () => {
		const base = dubHash8('a', 'v', 'm')
		expect(dubHash8('b', 'v', 'm')).not.toBe(base)
		expect(dubHash8('a', 'v2', 'm')).not.toBe(base)
		expect(dubHash8('a', 'v', 'm2')).not.toBe(base)
	})

	test('filename = {unitId}-{hash8}.wav — đúng layout artifact §4.9', () => {
		const name = unitWavFileName('u-012', 'text', 'voice', 'model')
		expect(name).toMatch(/^u-012-[0-9a-f]{8}\.wav$/)
		expect(name.endsWith(`${dubHash8('text', 'voice', 'model')}.wav`)).toBe(true)
	})

	test('unit khác cùng text → cùng hash8, khác filename (unitId phân biệt)', () => {
		const h = dubHash8('cùng text', 'v', 'm')
		expect(unitWavFileName('u-001', 'cùng text', 'v', 'm')).toBe(`u-001-${h}.wav`)
		expect(unitWavFileName('u-002', 'cùng text', 'v', 'm')).toBe(`u-002-${h}.wav`)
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
	test('params hardcode Phụ lục A: lengthScale 1.0, noiseScale 0.667, noiseWScale 0.8, sentenceSilence 0', () => {
		expect(PIPER_SYNTH_PARAMS).toEqual({ lengthScale: 1.0, noiseScale: 0.667, noiseWScale: 0.8, sentenceSilence: 0 })
	})

	test('modelsDir = OS cache convention (darwin: ~/Library/Caches, linux: XDG_CACHE_HOME|~/.cache)', () => {
		const dir = piperModelsDir()
		if (process.platform === 'darwin') expect(dir).toBe(path.join(os.homedir(), 'Library', 'Caches', 'hypercut', 'piper'))
		else expect(dir).toContain('hypercut')
	})
})
