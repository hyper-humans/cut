// Mirror TĨNH dataflow pipeline phía web (placement §5 — nhân bản có chủ ý,
// web không import sâu vào src/api; nguồn thật là src/api/pipeline/graph.ts:
// 11 stage + 2 gate + edges, gate chắn edge theo GATE_ON_EDGES — gate KHÔNG
// vẽ node riêng, gộp vào step ngay trước: termbase → extract_terms, subs →
// build_subtitles). Đổi đồ thị bên server phải cập nhật tương ứng. Layout =
// prototype variant A đã duyệt: node 106×40, 3 hàng (sub / main / dub), 10 cột
// — mux_sub cột 6 hàng sub; dub chain cột 6–9 hàng dub (fan-out ngay sau
// build_subtitles); edge mux_sub → mux_dub có điều kiện (outputs.subtitles).
export interface StageMeta {
	id: string
	label: string
	desc: string
	inputs: string[]
	outputs: string[]
}

export const STAGES: StageMeta[] = [
	{
		id: 'demux',
		label: 'Demux',
		desc: 'Tách audio gốc + metadata khỏi video input',
		inputs: ['input.<ext>'],
		outputs: ['metadata.json', 'original.wav', 'muted.mp4']
	},
	{
		id: 'separate',
		label: 'Separate',
		desc: 'Tách giọng (vocal) khỏi nền (background)',
		inputs: ['original.wav'],
		outputs: ['vocal.wav', 'background.wav']
	},
	{
		id: 'transcribe',
		label: 'Transcribe',
		desc: 'ASR vocal → transcript tiếng nguồn',
		inputs: ['vocal.wav'],
		outputs: ['transcript.json']
	},
	{
		id: 'extract_terms',
		label: 'Extract terms',
		desc: 'Trích xuất thuật ngữ + Theme (tóm tắt 2 câu) từ transcript',
		inputs: ['transcript.json'],
		outputs: ['terms.json', 'theme.json']
	},
	{
		id: 'translate',
		label: 'Translate',
		desc: 'Dịch segment → tiếng Việt theo Termbase approved',
		inputs: ['transcript.json', 'terms.json', 'theme.json'], // Theme inject mọi call
		outputs: ['translation.json']
	},
	{
		id: 'build_subtitles',
		label: 'Build subtitles',
		desc: 'Viết Cue (write-to-fit) → subtitles.json + vi.srt',
		// build-subtitles-refactor 07: đủ bộ input đóng băng (5 file) — khớp
		// graph.ts STAGE_INPUTS (transcript cho chunker/timing, terms cho hits,
		// metadata cho fps + videoDuration)
		inputs: ['translation.json', 'transcript.json', 'terms.json', 'theme.json', 'metadata.json'],
		outputs: ['subtitles.json', 'vi.srt']
	},
	{
		id: 'mux_sub',
		label: 'Mux sub',
		desc: 'Burn-in phụ đề vào video → sub.mp4',
		inputs: ['muted.mp4', 'original.wav', 'vi.srt'], // original.wav là audio nguồn burn
		outputs: ['sub.mp4']
	},
	{
		id: 'dub_plan',
		label: 'Dub plan',
		desc: 'Gộp segment → Dub unit + kế hoạch TTS',
		inputs: ['subtitles.json', 'transcript.json'], // transcript cho word timestamps
		outputs: ['dub/plan.json']
	},
	{
		id: 'dub_tts',
		label: 'Dub TTS',
		desc: 'TTS đọc từng dub unit',
		inputs: ['dub/plan.json'],
		outputs: ['dub/tts/manifest.json']
	},
	{
		id: 'dub_fit',
		label: 'Dub fit',
		desc: 'Fit giọng TTS vào window timing gốc',
		inputs: ['dub/tts/manifest.json', 'dub/plan.json', 'metadata.json'], // metadata duration video
		outputs: ['dub/vocal-fitted.wav', 'dub/fit-report.json']
	},
	{
		id: 'mux_dub',
		label: 'Mux dub',
		desc: 'Trộn vocal fitted + background → dub.mp4',
		// dub-rhythm 03/05: duck từ fit-report DUY NHẤT (không plan) — khớp graph.ts
		// STAGE_INPUTS; vi.srt chỉ combo outputs.subtitles OFF (tự burn)
		inputs: ['video nguồn', 'dub/vocal-fitted.wav', 'background.wav', 'dub/fit-report.json', 'vi.srt'],
		outputs: ['dub.mp4']
	}
]

const STAGE_BY_ID = new Map(STAGES.map((s) => [s.id, s]))

export function stageMeta(id: string): StageMeta {
	const meta = STAGE_BY_ID.get(id)
	if (!meta) throw new Error(`stage lạ phía web: ${id}`)
	return meta
}

// Số thứ tự step hiển thị trên node DAG — theo thứ tự execution trong STAGES
// (demux 1 … mux_sub 7, dub chain 8–11)
export function stageNumber(id: string): number {
	return STAGES.findIndex((s) => s.id === id) + 1
}

// ── Resolve tên artifact cho hiển thị + preview/download (stage-detail-card) ─

// Tên placeholder trong mirror trên → tên thật trên disk:
// - 'input.<ext>' là glob phía server (graph.ts STAGE_INPUTS demux, resolve qua
//   findInputArtifact) — tên thật do REST GET /pipeline trả về (field inputFile).
// - 'video nguồn' của mux_dub phụ thuộc config outputs.subtitles: mux_sub ghi
//   sub.mp4 khi bật; tắt thì mux_dub ghép từ muted.mp4.
export function resolveArtifactName(
	name: string,
	resolved: { inputFile: string | null; subtitles: boolean }
): string {
	if (name === 'input.<ext>') return resolved.inputFile ?? name
	if (name === 'video nguồn') return resolved.subtitles ? 'sub.mp4' : 'muted.mp4'
	return name
}

// Stage sinh ra artifact có tên `name` (outputs ở STAGES trên — mọi tên duy nhất
// qua các stage) — suy "file có trên disk" từ status stage sinh ra (done ⟺ đủ
// artifact out — invariant engine). null khi không stage nào sinh ra (vd artifact
// input upload của demux — có thật ⟺ inputFile resolve được).
export function artifactProducer(name: string): string | null {
	for (const stage of STAGES) {
		if (stage.outputs.includes(name)) return stage.id
	}
	return null
}

export interface GateMeta {
	id: 'termbase' | 'subs'
	label: string
	desc: string
}

export const GATES: Record<GateMeta['id'], GateMeta> = {
	termbase: { id: 'termbase', label: 'Termbase gate', desc: 'Duyệt thuật ngữ trước Translate' },
	subs: { id: 'subs', label: 'Subs gate', desc: 'Duyệt Cue trước fan-out (sub + dub)' }
}

// Edges VẼ DAG — cả 2 gate nằm TRÊN đường nối trong graph.ts (GATE_ON_EDGES)
// nhưng KHÔNG có node: edge nối thẳng step trước ↔ step sau gate; tuple thứ 3
// = edge có điều kiện (mux_sub → mux_dub chỉ khi outputs.subtitles bật).
// Gate gộp vào step ngay trước (node tím + review trong chi tiết step; graph.ts
// vẫn chặn stage sau gate tới khi approve).
export const DRAW_EDGES: Array<[string, string] | [string, string, 'cond']> = [
	['demux', 'separate'],
	['separate', 'transcribe'],
	['transcribe', 'extract_terms'],
	['extract_terms', 'translate'],
	['translate', 'build_subtitles'],
	['build_subtitles', 'mux_sub'],
	['build_subtitles', 'dub_plan'],
	['dub_plan', 'dub_tts'],
	['dub_tts', 'dub_fit'],
	['dub_fit', 'mux_dub'],
	['mux_sub', 'mux_dub', 'cond']
]

export interface DagNode {
	id: string // stageId
	x: number
	y: number
	w: number
	h: number
}

export interface DagLayout {
	nodes: DagNode[]
	width: number
	height: number
}

export function dagLayout(): DagLayout {
	const w = 106
	const h = 40
	const gx = 14
	const colX = (col: number) => 10 + col * (w + gx)
	const rows = { sub: 4, main: 62, dub: 120 }
	const nodes: Array<[string, number, number]> = [
		// [id, col, row] — gate không có node (gộp vào step trước): main row đặc
		// từ col 0, fan-out ngay sau build_subtitles col 5
		['demux', 0, rows.main],
		['separate', 1, rows.main],
		['transcribe', 2, rows.main],
		['extract_terms', 3, rows.main],
		['translate', 4, rows.main],
		['build_subtitles', 5, rows.main],
		['mux_sub', 6, rows.sub],
		['dub_plan', 6, rows.dub],
		['dub_tts', 7, rows.dub],
		['dub_fit', 8, rows.dub],
		['mux_dub', 9, rows.dub]
	]
	const dag: DagNode[] = nodes.map(([id, col, row]) => ({ id, x: colX(col), y: row, w, h }))
	return { nodes: dag, width: colX(9) + w + 16, height: 174 }
}
