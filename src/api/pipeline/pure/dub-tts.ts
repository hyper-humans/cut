// Pure helpers dub_tts (pipeline-step-spec §4.9 — ticket 07): per-unit cache
// key = chính filename hash `hash8(text|voice|model)` (Phụ lục A: hash8 = 8 ký
// tự hex); Piper params hardcode v1; modelsDir = OS cache convention
// (app-managed). Pure — không fs/db/Elysia; session adapter (dynamic import
// pipertts) nằm ở stages/dub-tts.ts.
import * as os from 'node:os'
import * as path from 'node:path'

// Piper inference params hardcode v1 (Phụ lục A — không config). normalizeAudio
//=false ở chỗ gọi: giữ nguyên mức Piper raw, loudnorm của mux_dub lo loudness
// (peak-normalize per unit sẽ làm lệch tương đối giữa các unit).
export const PIPER_SYNTH_PARAMS = {
	lengthScale: 1.0,
	noiseScale: 0.667,
	noiseWScale: 0.8,
	sentenceSilence: 0
} as const

// hash8(text|voice|model) — 8 ký tự hex (Phụ lục A)
export function dubHash8(text: string, voice: string, model: string): string {
	const hasher = new Bun.CryptoHasher('sha256')
	hasher.update(`${text}|${voice}|${model}`)
	return hasher.digest('hex').slice(0, 8)
}

// Per-unit cache = chính filename: `dub/tts/{unitId}-{hash8}.wav` (layout chốt
// §4.9). unitId phân biệt units trùng text; hash8 là key nội dung.
export function unitWavFileName(unitId: string, text: string, voice: string, model: string): string {
	return `${unitId}-${dubHash8(text, voice, model)}.wav`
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
