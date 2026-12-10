// TEST-ONLY (file `.test-helper.ts` — bun test không chạy, production không
// import). Fixture builder WAV thuần JS cho tests dub chain (ticket 07): sinh pcm s16le
// (mặc định) sine wave chuẩn RIFF header — nguồn synth giả / kiểm tra decode
// WAV header + ffmpeg normalize. Không đụng pipeline code.
export interface WavFixtureOptions {
	sampleRate: number
	channels: number
	seconds: number
	bitDepth?: 16
	frequency?: number // Hz — mặc định 440
	amplitude?: number // 0..1 — mặc định 0.5
}

// Sinh Buffer WAV mono/stereo sine — RIFF header + pcm s16le interleaved
export function makeSineWav(opts: WavFixtureOptions): Buffer {
	const { sampleRate, channels, seconds } = opts
	const bitDepth = opts.bitDepth ?? 16
	const frequency = opts.frequency ?? 440
	const amplitude = opts.amplitude ?? 0.5
	const frames = Math.round(sampleRate * seconds)
	const bytesPerSample = bitDepth / 8
	const dataSize = frames * channels * bytesPerSample
	const buf = Buffer.alloc(44 + dataSize)

	buf.write('RIFF', 0, 'ascii')
	buf.writeUInt32LE(36 + dataSize, 4)
	buf.write('WAVE', 8, 'ascii')
	buf.write('fmt ', 12, 'ascii')
	buf.writeUInt32LE(16, 16) // fmt chunk size
	buf.writeUInt16LE(1, 20) // PCM
	buf.writeUInt16LE(channels, 22)
	buf.writeUInt32LE(sampleRate, 24)
	buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28) // byteRate
	buf.writeUInt16LE(channels * bytesPerSample, 32) // blockAlign
	buf.writeUInt16LE(bitDepth, 34)
	buf.write('data', 36, 'ascii')
	buf.writeUInt32LE(dataSize, 40)

	for (let i = 0; i < frames; i++) {
		const v = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * frequency * i) / sampleRate))
		for (let ch = 0; ch < channels; ch++) {
			buf.writeInt16LE(v, 44 + (i * channels + ch) * bytesPerSample)
		}
	}
	return buf
}
