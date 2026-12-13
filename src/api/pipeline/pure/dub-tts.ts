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

// hash8(text|voice|model|sentenceSilence) — 8 ký tự hex (Phụ lục A)
export function dubHash8(text: string, voice: string, model: string, sentenceSilence: number): string {
	const hasher = new Bun.CryptoHasher('sha256')
	hasher.update(`${text}|${voice}|${model}|${sentenceSilence}`)
	return hasher.digest('hex').slice(0, 8)
}

// Per-line cache = chính filename: `dub/tts/{unitId}-{lineNo}-{hash8}.wav`
// (layout chốt §4.9 — dub-rhythm 01 thêm lineNo 1-based). unitId+lineNo phân
// biệt lines trùng text; hash8 là key nội dung.
export function lineWavFileName(unitId: string, lineIndex: number, text: string, voice: string, model: string): string {
	return `${unitId}-${lineIndex + 1}-${dubHash8(text, voice, model, PIPER_SYNTH_PARAMS.sentenceSilence)}.wav`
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
