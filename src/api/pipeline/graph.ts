// Đồ thị 11 stage (pipeline-step-spec §1): STAGE_IDS, edges (gồm edge mux_sub
// → mux_dub có điều kiện outputs.subtitles), gates phía trên đường đi, artifact
// inputs/outputs per stage, cache key definitions per §7. Runtime ID snake_case
// (rule kebab-case chỉ áp file/folder repo). Import được artifacts + config —
// KHÔNG import db/Elysia (pure fs + data, test được độc lập).
import { cpsTTSFor, subtitleConstraintsFor, type GlobalConfig, type ResolvedProjectConfig } from '../config/global-config'
import type { GateId } from './types'
import {
	backgroundWavPath,
	dubPlanPath,
	dubTtsManifestPath,
	dubVocalFittedPath,
	findInputArtifact,
	fingerprintFile,
	mutedMp4Path,
	originalWavPath,
	termsPath,
	themePath,
	translationPath,
	subtitlesPath,
	subMp4Path,
	transcriptPath,
	viSrtPath,
	vocalWavPath
} from './artifacts'

// ── Stage IDs + graph ───────────────────────────────────────────────────────

export const STAGE_IDS = [
	'demux',
	'separate',
	'transcribe',
	'extract_terms',
	'translate',
	'build_subtitles',
	'mux_sub',
	'dub_plan',
	'dub_tts',
	'dub_fit',
	'mux_dub'
] as const

export type StageId = (typeof STAGE_IDS)[number]

// GateId — 1 nguồn ở types.ts (events.ts + engine cùng dùng)

export interface DependencyEdge {
	from: StageId
	to: StageId
	// Edge mux_sub → mux_dub chỉ có hiệu lực khi outputs.subtitles bật (spec §1:
	// bật → mux_dub ready chỉ sau mux_sub done; tắt → chỉ cần dub chain + vi.srt)
	conditionalOn?: 'outputs.subtitles'
}

// Thứ tự mảng cũng là thứ tự topo — evaluator tính status theo đúng thứ tự này
export const DEPENDENCY_EDGES: readonly DependencyEdge[] = [
	{ from: 'demux', to: 'separate' },
	{ from: 'separate', to: 'transcribe' },
	{ from: 'transcribe', to: 'extract_terms' },
	{ from: 'extract_terms', to: 'translate' },
	{ from: 'translate', to: 'build_subtitles' },
	{ from: 'build_subtitles', to: 'mux_sub' },
	{ from: 'build_subtitles', to: 'dub_plan' },
	{ from: 'dub_plan', to: 'dub_tts' },
	{ from: 'dub_tts', to: 'dub_fit' },
	{ from: 'dub_fit', to: 'mux_dub' },
	{ from: 'mux_sub', to: 'mux_dub', conditionalOn: 'outputs.subtitles' }
]

// Vị trí gate trên đồ thị: gate nằm NGAY TRƯỚC stage `after` trên mọi đường đi
// qua edge into it (termbase giữa extract_terms → translate; subs giữa
// build_subtitles → fan-out). Gate áp cho edge `translate` và toàn fan-out.
const GATE_ON_EDGES: Record<GateId, StageId[]> = {
	// termbase chặn mọi stage từ translate trở xuống
	termbase: ['translate', 'build_subtitles', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'],
	// subs chặn fan-out sau build_subtitles
	subs: ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
}

const gatesCache = new Map<StageId, GateId[]>()

// Gates phía trên đường đi tới stage — union theo GATE_ON_EDGES (mọi gate chắn
// edge trên tổ tiên của stage). Null/awaiting-review → stage blocked.
export function gatesRequiredFor(stage: StageId): GateId[] {
	const cached = gatesCache.get(stage)
	if (cached) return cached
	const gates = (Object.keys(GATE_ON_EDGES) as GateId[]).filter((gate) => GATE_ON_EDGES[gate].includes(stage))
	gatesCache.set(stage, gates)
	return gates
}

// Skip theo project config (pipeline-step-spec §2.1 skipped): outputs.subtitles
// tắt → mux_sub; outputs.dub tắt → dub chain + mux_dub. null = không skip.
export function permitsSkip(stage: StageId): 'outputs.subtitles' | 'outputs.dub' | null {
	switch (stage) {
		case 'mux_sub':
			return 'outputs.subtitles'
		case 'dub_plan':
		case 'dub_tts':
		case 'dub_fit':
		case 'mux_dub':
			return 'outputs.dub'
		default:
			return null
	}
}

export function isSkipped(stage: StageId, config: ResolvedProjectConfig): boolean {
	const flag = permitsSkip(stage)
	if (flag === 'outputs.subtitles') return !config.outputs.subtitles
	if (flag === 'outputs.dub') return !config.outputs.dub
	return false
}

// ── Artifacts per stage (done ⟺ đủ artifacts trên disk — §2.1) ──────────────
// Path relative project dir. dub_tts outputs per-unit wav (glob, shape do
// ticket 05 check qua manifest) — điều kiện done của engineSkeleton là
// manifest.json, manifest tự liệt kê units để verify sâu hơn.

const STAGE_OUTPUTS: Record<StageId, string[]> = {
	demux: ['metadata.json', 'original.wav', 'muted.mp4'],
	separate: ['vocal.wav', 'background.wav'],
	transcribe: ['transcript.json'],
	extract_terms: ['terms-candidates.json', 'theme.json'], // done ⟺ đủ 2 artifact (§4.4 revise — project cũ thiếu theme.json tự rơi khỏi done)
	translate: ['translation.json'],
	build_subtitles: ['subtitles.json', 'vi.srt'],
	mux_sub: ['sub.mp4'],
	dub_plan: ['dub/plan.json'],
	dub_tts: ['dub/tts/manifest.json'],
	dub_fit: ['dub/vocal-fitted.wav', 'dub/fit-report.json'],
	mux_dub: ['dub.mp4']
}

const STAGE_INPUTS: Record<StageId, string[]> = {
	demux: ['input.<ext>'], // glob — resolve qua findInputArtifact
	separate: ['original.wav'],
	transcribe: ['vocal.wav'],
	extract_terms: ['transcript.json'],
	translate: ['transcript.json', 'terms.json', 'theme.json'], // Theme inject mọi call (§4.5 revise — translate-quality 04)
	build_subtitles: ['translation.json', 'theme.json'], // Theme inject mọi polish call (translate-quality 05)
	mux_sub: ['muted.mp4', 'vi.srt'],
	dub_plan: ['subtitles.json'],
	dub_tts: ['dub/plan.json'],
	dub_fit: ['dub/tts/manifest.json', 'dub/plan.json'],
	mux_dub: ['<video nguồn>', 'dub/vocal-fitted.wav', 'background.wav', 'vi.srt'] // video nguồn: sub.mp4 khi outputs.subtitles, muted.mp4 khi tắt
}

export function stageOutputs(stage: StageId): string[] {
	return STAGE_OUTPUTS[stage]
}

export function stageInputs(stage: StageId): string[] {
	return STAGE_INPUTS[stage]
}

// ── Cache key definitions (pipeline-step-spec §7 — keys chốt cứng) ──────────

export interface CacheKeyContext {
	config: ResolvedProjectConfig
	global: GlobalConfig
}

const KEY_VERSION = 'k1' // prefix version thuật toán key — đổi shape key sau này bump

function hashParts(parts: unknown[]): string {
	const hasher = new Bun.CryptoHasher('sha256')
	hasher.update(JSON.stringify([KEY_VERSION, ...parts]))
	return hasher.digest('hex')
}

// Fingerprint JSON file + parse; thiếu/hỏng → null (stage chưa thể done)
async function fingerprintJson(absPath: string): Promise<unknown | null> {
	try {
		return JSON.parse(await Bun.file(absPath).text())
	} catch {
		return null
	}
}

function serialize(value: unknown): string {
	return JSON.stringify(value)
}

// Key của 1 stage tính từ trạng thái hiện tại của project dir + config. Bất kỳ
// input bắt buộc vắng (fingerprint null) → null — status không thể 'done'.
// Per-unit cache key của dub_tts (`hash8(text|voice|model)` làm filename) là
// chi tiết nội bộ của stage — ticket 05; stage-level key dưới đây phủ config.
export async function computeCacheKey(
	projectId: string,
	stage: StageId,
	ctx: CacheKeyContext
): Promise<string | null> {
	const { config, global } = ctx
	const fp = fingerprintFile
	switch (stage) {
		case 'demux': {
			const input = await findInputArtifact(projectId)
			if (!input) return null
			return hashParts(['demux', await fp(input.path), global.demux.maxDuration])
		}
		case 'separate': {
			const original = await fp(originalWavPath(projectId))
			if (!original) return null
			return hashParts(['separate', original, global.separate.model, global.separate.device])
		}
		case 'transcribe': {
			const vocal = await fp(vocalWavPath(projectId))
			if (!vocal) return null
			return hashParts(['transcribe', vocal, global.transcribe.model, config.sourceLanguage])
		}
		case 'extract_terms': {
			const transcript = await fp(transcriptPath(projectId))
			if (!transcript) return null
			const entry = config.provider
			return hashParts([
				'extract_terms',
				transcript,
				global.extractTerms.tokenBudget,
				global.extractTerms.charsPerToken,
				entry ? `${entry.baseUrl}|${entry.model}` : 'no-provider'
			])
		}
		case 'translate': {
			const transcript = await fp(transcriptPath(projectId))
			if (!transcript) return null
			const terms = await fingerprintJson(termsPath(projectId))
			const version = typeof (terms as { version?: unknown })?.version === 'number' ? (terms as { version: number }).version : 0
			// Theme (spec §4.5 revise — translate-quality 04): theme.json đổi →
			// textLiteral re-translate. Thiếu/hỏng JSON → null (stage không thể
			// done/ready — executor vẫn guard phase load cho shape sai văn bản).
			// Guard `!x` như mọi branch khác trong switch (idiom chung).
			const theme = await fingerprintJson(themePath(projectId))
			if (!theme) return null
			const entry = config.provider
			return hashParts(['translate', transcript, version, theme, entry ? `${entry.baseUrl}|${entry.model}` : 'no-provider'])
		}
		case 'build_subtitles': {
			const translation = await fp(translationPath(projectId))
			if (!translation) return null
			// Theme vào key (§4.6 revise — Theme đổi → textFinal re-polish);
			// fingerprintJson pattern như terms version, thiếu/hỏng JSON → null
			const theme = await fingerprintJson(themePath(projectId))
			if (!theme) return null
			const entry = config.provider
			return hashParts([
				'build_subtitles',
				translation,
				config.stylePrompt ?? '',
				serialize(subtitleConstraintsFor(global, config.targetLanguage)),
				theme,
				entry ? `${entry.baseUrl}|${entry.model}` : 'no-provider'
			])
		}
		case 'mux_sub': {
			const muted = await fp(mutedMp4Path(projectId))
			const srt = await fp(viSrtPath(projectId))
			if (!muted || !srt) return null
			return hashParts(['mux_sub', muted, srt, serialize(global.subtitles.style)])
		}
		case 'dub_plan': {
			const subs = await fp(subtitlesPath(projectId))
			if (!subs) return null
			// cpsTTS vào key (§7 "dubPlan config" — estDur/EST_OVER phụ thuộc nó),
			// lookup theo targetLanguage (cpsTTSFor) — đúng granularity ảnh hưởng output
			return hashParts([
				'dub_plan',
				subs,
				global.dubPlan.minUnitDur,
				global.dubPlan.maxMergeGap,
				cpsTTSFor(global, config.targetLanguage)
			])
		}
		case 'dub_tts': {
			const plan = await fp(dubPlanPath(projectId))
			if (!plan) return null
			return hashParts(['dub_tts', plan, config.voice])
		}
		case 'dub_fit': {
			const manifest = await fp(dubTtsManifestPath(projectId))
			const plan = await fp(dubPlanPath(projectId))
			if (!manifest || !plan) return null
			const fit = global.dubFit
			return hashParts(['dub_fit', manifest, plan, fit.absorbRatio, fit.gapFloor, fit.speedTolerance, fit.maxSpeed])
		}
		case 'mux_dub': {
			// Video nguồn theo outputs.subtitles (spec §1): sub.mp4 (-c:v copy) khi
			// bật; muted.mp4 + vi.srt tự burn khi tắt. vi.srt + style chỉ nằm trong
			// key khi tự burn (§7 "subtitles.style khi tự burn": bật → burn đã nằm
			// trong sub.mp4, srt không ảnh hưởng output — đưa vào key chỉ tạo
			// re-run vô nghĩa)
			const subtitlesOn = config.outputs.subtitles
			const source = await fp(subtitlesOn ? subMp4Path(projectId) : mutedMp4Path(projectId))
			const fitted = await fp(dubVocalFittedPath(projectId))
			const background = await fp(backgroundWavPath(projectId))
			const srt = subtitlesOn ? null : await fp(viSrtPath(projectId))
			if (!source || !fitted || !background || (!subtitlesOn && !srt)) return null
			return hashParts([
				'mux_dub',
				source,
				fitted,
				background,
				srt,
				config.volumeVocal,
				config.backgroundVolume,
				subtitlesOn ? null : serialize(global.subtitles.style)
			])
		}
	}
}

// Concurrency theo dataflow: trả các stage phụ thuộc trực tiếp (dispatch cascade)
export function directDependenciesOf(stage: StageId): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.to === stage).map((e) => e.from)
}

export function directDependentsOf(stage: StageId): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.from === stage).map((e) => e.to)
}
