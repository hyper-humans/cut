// Đồ thị 11 stage (pipeline-step-spec §1): STAGE_IDS, edges (gồm edge mux_sub
// → mux_dub có điều kiện outputs.subtitles), gates phía trên đường đi, artifact
// inputs/outputs per stage, subtree walk cho re-run v2. Runtime ID snake_case
// (rule kebab-case chỉ áp file/folder repo). Import được config — KHÔNG import
// db/Elysia (pure data + traversal, test được độc lập).
import type { ResolvedProjectConfig } from '../config/global-config'
import type { GateId } from './types'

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
	extract_terms: ['terms.json', 'theme.json'], // done ⟺ đủ 2 artifact — project cũ chỉ có terms-candidates.json tự rơi khỏi done (re-run để sinh lại)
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
	// build-subtitles-refactor 07: đủ bộ input đóng băng (5 file) — transcript
	// (words + text cho chunker/timing), terms (hits polish prompt), theme
	// (inject mọi polish/split call), metadata (fps + videoDuration cho timing)
	build_subtitles: ['translation.json', 'transcript.json', 'terms.json', 'theme.json', 'metadata.json'],
	mux_sub: ['muted.mp4', 'original.wav', 'vi.srt'], // original.wav là audio nguồn burn (§4.7)
	// §4.8: subtitles approved + transcript (word timestamps cho speech window)
	dub_plan: ['subtitles.json', 'transcript.json'],
	dub_tts: ['dub/plan.json'],
	dub_fit: ['dub/tts/manifest.json', 'dub/plan.json', 'metadata.json'], // metadata duration video (§4.10)
	// dub-rhythm 03/05: duck regions từ fit-report DUY NHẤT (plan không còn đọc);
	// vi.srt chỉ combo outputs.subtitles OFF (tự burn). metadata.json đọc mềm cho
	// % progress (vắng → 0) — không liệt kê.
	mux_dub: ['<video nguồn>', 'dub/vocal-fitted.wav', 'background.wav', 'dub/fit-report.json', 'vi.srt'] // video nguồn: sub.mp4 khi outputs.subtitles, muted.mp4 khi tắt
}

export function stageOutputs(stage: StageId): string[] {
	return STAGE_OUTPUTS[stage]
}

export function stageInputs(stage: StageId): string[] {
	return STAGE_INPUTS[stage]
}

// ── Đường đi theo config hiện hành (state machine v2 — re-run/reset) ────────

// Edge có hiệu lực với config hiện hành: edge mux_sub → mux_dub chỉ ACTIVE khi
// outputs.subtitles bật (tắt: mux_sub skipped, mux_dub không phụ thuộc nó).
function edgeActive(edge: DependencyEdge, config: ResolvedProjectConfig): boolean {
	if (!edge.conditionalOn) return true
	return edge.conditionalOn === 'outputs.subtitles' ? config.outputs.subtitles : true
}

// Dep trực tiếp TRÊN ĐƯỜNG ĐI (edge active) — evaluate tính deps satisfied /
// dispatchability qua đây; edge điều kiện OFF bị lọc (mux_dub không chờ mux_sub
// khi subtitles tắt).
export function activeDependenciesOf(stage: StageId, config: ResolvedProjectConfig): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.to === stage && edgeActive(e, config)).map((e) => e.from)
}

// Dependents trực tiếp qua edge active — brick của downstreamOf.
function activeDependentsOf(stage: StageId, config: ResolvedProjectConfig): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.from === stage && edgeActive(e, config)).map((e) => e.to)
}

// Toàn bộ downstream BẮC CẦU của stage theo các edge active với config hiện
// hành (edge mux_sub → mux_dub chỉ khi outputs.subtitles bật) — KHÔNG gồm chính
// stage (caller tự prepend khi cần). Re-run v2 reset EAGER đúng subtree này
// (kể cả stage currently skipped — evaluate sẽ derive lại). Kết quả theo thứ tự
// topo STAGE_IDS — deterministic cho upsert + event.
export function downstreamOf(stage: StageId, config: ResolvedProjectConfig): StageId[] {
	const seen = new Set<StageId>()
	let frontier: StageId[] = [stage]
	while (frontier.length > 0) {
		const next: StageId[] = []
		for (const current of frontier) {
			for (const dependent of activeDependentsOf(current, config)) {
				if (!seen.has(dependent)) {
					seen.add(dependent)
					next.push(dependent)
				}
			}
		}
		frontier = next
	}
	return STAGE_IDS.filter((s) => seen.has(s))
}

// Concurrency theo dataflow: trả các stage phụ thuộc trực tiếp (dispatch cascade)
export function directDependenciesOf(stage: StageId): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.to === stage).map((e) => e.from)
}

export function directDependentsOf(stage: StageId): StageId[] {
	return DEPENDENCY_EDGES.filter((e) => e.from === stage).map((e) => e.to)
}
