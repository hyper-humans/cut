// Pure helpers dub_tts (pipeline-step-spec §4.9 — ticket 07 + dub-rhythm 01):
// per-LINE cache key = chính filename hash `hash8(text|voice|model|
// sentenceSilence)` (Phụ lục A: hash8 = 8 ký tự hex; synth param vào key — đổi
// param tự vô hiệu cache cũ, dub-quality 09); Piper params hardcode; modelsDir
// = OS cache convention (app-managed). Pure — không fs/db/Elysia; session
// adapter (dynamic import pipertts) nằm ở stages/dub-tts.ts.
import * as os from 'node:os'
import * as path from 'node:path'

// Piper inference params hardcode (Phụ lục A — không config). normalizeAudio
//=false ở chỗ gọi: giữ nguyên mức Piper raw, loudnorm của mux_dub lo loudness
// (peak-normalize per unit sẽ làm lệch tương đối giữa các unit).
// sentenceSilence 0.25s (dub-quality 09): Piper mặc định 0 (đặt tay v1) làm
// nhịp đọc dồn — câu liền câu trong 1 unit không có nhịp nghỉ; 0.25s hơi dài
// hơn default 0.2 của pipertts để dấu "!" giữ một hơi thở nghe được. Per-line
// synth (dub-rhythm 01) câu trong unit synth RIÊNG — sentenceSilence không còn
// tác dụng giữa câu; nhịp nghỉ giữa line do anchor placement của dub_fit trả
// (cue timing gốc), param giữ cho case nhiều câu trong 1 cue.
export const PIPER_SYNTH_PARAMS = {
	lengthScale: 1.0,
	noiseScale: 0.667,
	noiseWScale: 0.8,
	sentenceSilence: 0.25
} as const

// Cắt silence đầu/đuôi Piper bake sẵn (~200ms mỗi biên — chiếm ~22% realDur ở
// narration dài, gây trễ nhận thức +170ms và đẩy drift snowball). Ngưỡng −45 dBFS
// giữ trọn phụ âm mềm (h/s/ph/th/kh); giữ 30ms đầu + 40ms đuôi + fade 5ms ở biên
// bị cắt chống click. Đưa key vào dubHash8 để tự vô hiệu cache WAV chưa trim cũ.
export const TRIM_SILENCE_THRESHOLD_DB = -45
export const TRIM_KEEP_LEAD_SECONDS = 0.03
export const TRIM_KEEP_TRAIL_SECONDS = 0.04
export const TRIM_EDGE_FADE_SECONDS = 0.005
export const DUB_TRIM_CACHE_KEY = 'trim-45-30-40'

// hash8(text|voice|model|sentenceSilence|trimKey) — 8 ký tự hex (Phụ lục A)
export function dubHash8(
	text: string,
	voice: string,
	model: string,
	sentenceSilence: number,
	trimKey: string = DUB_TRIM_CACHE_KEY
): string {
	const hasher = new Bun.CryptoHasher('sha256')
	const suffix = trimKey ? `|${trimKey}` : ''
	hasher.update(`${text}|${voice}|${model}|${sentenceSilence}${suffix}`)
	return hasher.digest('hex').slice(0, 8)
}

// Per-line cache = chính filename: `dub/tts/{unitId}-{lineNo}-{hash8}.wav`
// (layout chốt §4.9 — dub-rhythm 01 thêm lineNo 1-based). unitId+lineNo phân
// biệt lines trùng text; hash8 là key nội dung.
export function lineWavFileName(unitId: string, lineIndex: number, text: string, voice: string, model: string): string {
	return `${unitId}-${lineIndex + 1}-${dubHash8(text, voice, model, PIPER_SYNTH_PARAMS.sentenceSilence)}.wav`
}

// Cắt silence hai biên WAV mono PCM s16le (duyệt từ ngoài vào trong — KHÔNG đụng
// pause nội bộ). File không phải PCM s16le mono, câm hoàn toàn, hoặc không có
// silence thừa → trả nguyên buffer đầu vào (không bao giờ sinh file 0-sample).
export function trimWavEdgeSilence(wavBytes: Buffer): Buffer {
	if (wavBytes.length < 44) return wavBytes
	if (wavBytes.toString('ascii', 0, 4) !== 'RIFF' || wavBytes.toString('ascii', 8, 12) !== 'WAVE') return wavBytes

	let audioFormat = 0
	let channels = 0
	let sampleRate = 0
	let bitsPerSample = 0
	let dataOffset = -1
	let dataSize = 0

	let offset = 12
	while (offset + 8 <= wavBytes.length) {
		const id = wavBytes.toString('ascii', offset, offset + 4)
		const size = wavBytes.readUInt32LE(offset + 4)
		const body = offset + 8
		if (body + size > wavBytes.length) break
		if (id === 'fmt ' && size >= 16) {
			audioFormat = wavBytes.readUInt16LE(body)
			channels = wavBytes.readUInt16LE(body + 2)
			sampleRate = wavBytes.readUInt32LE(body + 4)
			bitsPerSample = wavBytes.readUInt16LE(body + 14)
		} else if (id === 'data') {
			dataOffset = body
			dataSize = size
			break
		}
		// RIFF chunk padding: size lẻ thêm 1 byte pad
		offset = body + size + (size & 1)
	}

	if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || dataOffset < 0 || dataSize < 2) {
		return wavBytes
	}

	const totalFrames = Math.floor(dataSize / 2)
	const threshold = Math.max(1, Math.round(32768 * Math.pow(10, TRIM_SILENCE_THRESHOLD_DB / 20)))

	let first = totalFrames
	for (let i = 0; i < totalFrames; i++) {
		if (Math.abs(wavBytes.readInt16LE(dataOffset + i * 2)) >= threshold) {
			first = i
			break
		}
	}
	if (first >= totalFrames) return wavBytes // câm hoàn toàn — giữ nguyên an toàn

	let last = first
	for (let i = totalFrames - 1; i >= first; i--) {
		if (Math.abs(wavBytes.readInt16LE(dataOffset + i * 2)) >= threshold) {
			last = i
			break
		}
	}

	const leadKeep = Math.round(TRIM_KEEP_LEAD_SECONDS * sampleRate)
	const trailKeep = Math.round(TRIM_KEEP_TRAIL_SECONDS * sampleRate)
	const startFrame = Math.max(0, first - leadKeep)
	const endFrame = Math.min(totalFrames, last + 1 + trailKeep)
	if (startFrame === 0 && endFrame === totalFrames) return wavBytes

	const outFrames = endFrame - startFrame
	const outDataSize = outFrames * 2
	const out = Buffer.alloc(44 + outDataSize)
	out.write('RIFF', 0)
	out.writeUInt32LE(36 + outDataSize, 4)
	out.write('WAVE', 8)
	out.write('fmt ', 12)
	out.writeUInt32LE(16, 16)
	out.writeUInt16LE(1, 20)
	out.writeUInt16LE(1, 22)
	out.writeUInt32LE(sampleRate, 24)
	out.writeUInt32LE(sampleRate * 2, 28)
	out.writeUInt16LE(2, 32)
	out.writeUInt16LE(16, 34)
	out.write('data', 36)
	out.writeUInt32LE(outDataSize, 40)
	wavBytes.copy(out, 44, dataOffset + startFrame * 2, dataOffset + endFrame * 2)

	const fadeFrames = Math.min(Math.round(TRIM_EDGE_FADE_SECONDS * sampleRate), Math.floor(outFrames / 2))
	if (startFrame > 0 && fadeFrames > 0) {
		for (let i = 0; i < fadeFrames; i++) {
			const pos = 44 + i * 2
			out.writeInt16LE(Math.round((out.readInt16LE(pos) * i) / fadeFrames), pos)
		}
	}
	if (endFrame < totalFrames && fadeFrames > 0) {
		for (let i = 0; i < fadeFrames; i++) {
			const pos = 44 + (outFrames - 1 - i) * 2
			out.writeInt16LE(Math.round((out.readInt16LE(pos) * i) / fadeFrames), pos)
		}
	}
	return out
}

// Silence wav pcm s16 mono (dub-rhythm 01 — pattern creator `_write_silence_wav`):
// line text rỗng sau trim → không gọi Piper (dễ bug ký tự lẻ), fill 0.1s im
// lặng đúng chuẩn normalize (44.1 kHz mono s16) — không cần ffmpeg.
export const SILENCE_FALLBACK_SECONDS = 0.1 // Phụ lục A hardcode

export function silenceWavBytes(seconds = SILENCE_FALLBACK_SECONDS, sampleRate = 44100): Buffer {
	const frames = Math.max(1, Math.round(seconds * sampleRate))
	const dataSize = frames * 2 // mono s16
	const header = Buffer.alloc(44)
	header.write('RIFF', 0)
	header.writeUInt32LE(36 + dataSize, 4)
	header.write('WAVE', 8)
	header.write('fmt ', 12)
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20) // PCM
	header.writeUInt16LE(1, 22) // mono
	header.writeUInt32LE(sampleRate, 24)
	header.writeUInt32LE(sampleRate * 2, 28) // byte rate
	header.writeUInt16LE(2, 32) // block align
	header.writeUInt16LE(16, 34) // bits
	header.write('data', 36)
	header.writeUInt32LE(dataSize, 40)
	return Buffer.concat([header, Buffer.alloc(dataSize)])
}

// OS cache convention (Phụ lục A: modelsDir = OS cache convention) — app-managed:
// darwin ~/Library/Caches/hypercut/piper; win %LOCALAPPDATA%/hypercut/piper;
// linux $XDG_CACHE_HOME|~/.cache/hypercut/piper.
export function piperCacheRoot(): string {
	const home = os.homedir()
	switch (process.platform) {
		case 'darwin':
			return path.join(home, 'Library', 'Caches', 'hypercut')
		case 'win32':
			return path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'hypercut')
		default:
			return path.join(process.env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'hypercut')
	}
}

export function piperModelsDir(): string {
	return path.join(piperCacheRoot(), 'piper')
}

// Phonemizer data bundle của pipertts (mặc định ./piper-data relative cwd) —
// app-managed luôn, không bẩn cwd server. Voice vi/espeak không tải data nào,
// nhưng set cho các voice khác (pinyin/thai/japanese…).
export function piperDataDir(): string {
	return path.join(piperCacheRoot(), 'piper-data')
}
