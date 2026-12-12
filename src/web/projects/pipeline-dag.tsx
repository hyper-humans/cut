// Mini DAG ngang (ticket pipeline-ui 05 — prototype variant A): SVG edges nối
// node theo dataflow, stage node là button màu theo status + số thứ tự step.
// Gate KHÔNG có node riêng (gate gộp vào step ngay trước — termbase →
// extract_terms, subs → build_subtitles: node tím nhấp nháy kèm nhãn
// "Chờ duyệt", review sống trong chi tiết step). Click chọn node → chi tiết
// dưới. Container overflow-x, auto-scroll tới node đang chọn.
import { useEffect, useRef } from 'react'

import type { NodeSelection } from './use-project-detail'
import { dagLayout, DRAW_EDGES, stageMeta, stageNumber, type DagNode } from './pipeline-graph'
import type { PipelineDetail, PipelineStage } from './api-client'

// Màu node per status (v2 — pending thay blocked/ready; skip hiển thị qua
// status `skipped`, không vẽ riêng theo config). Pending = xám SOLID (spec
// ticket 03) — đậm hơn skipped (trắng mờ) một bậc, tách rõ khỏi done.
const STAGE_NODE_CLASS: Record<string, string> = {
	done: 'bg-emerald-50 border-emerald-300 text-emerald-800',
	running: 'bg-indigo-600 border-indigo-600 text-white',
	failed: 'bg-red-50 border-red-400 text-red-700',
	stopped: 'bg-amber-50 border-amber-300 text-amber-800',
	pending: 'bg-slate-200 border-slate-300 text-slate-700',
	skipped: 'bg-slate-50 border-slate-200 text-slate-400'
}

// Gate gộp vào step — suffix tooltip khi gate của step đang chờ duyệt
const GATE_AWAITING_TITLE: Record<'termbase' | 'subs', string> = {
	termbase: ' (chờ duyệt thuật ngữ)',
	subs: ' (chờ duyệt cue)'
}

// Ô số step (cột trái node) — nền đậm hơn node một bậc cùng hue, divider =
// border của node; node nền tối (running) dùng cell sáng hơn
const STAGE_NUM_CLASS: Record<string, string> = {
	done: 'bg-emerald-200/60 border-emerald-300 text-emerald-900',
	running: 'bg-indigo-500 border-indigo-400 text-white',
	failed: 'bg-red-100 border-red-300 text-red-700',
	stopped: 'bg-amber-100 border-amber-300 text-amber-700',
	pending: 'bg-slate-300 border-slate-300 text-slate-600',
	skipped: 'bg-slate-100 border-slate-200 text-slate-400'
}

export function PipelineDag(props: {
	snapshot: PipelineDetail
	selection: NodeSelection
	progress: Record<string, number>
	onSelect: (selection: NodeSelection) => void
}) {
	const layout = dagLayout()
	const selectedRef = useRef<HTMLButtonElement | null>(null)

	// Strip auto-scroll tới node đang chọn khi selection đổi
	useEffect(() => {
		selectedRef.current?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
	}, [props.selection])

	const statusOf = (stageId: string) => props.snapshot.stages.find((s) => s.stageId === stageId)?.status ?? 'pending'
	// Gate gộp vào step — step đang giữ gate chờ duyệt (termbase trên
	// extract_terms, subs trên build_subtitles). Tím CHỈ khi stage giữ gate đang
	// `done` + gate `awaiting-review` (v2 — pipeline-run-controls 02/03): re-run
	// đè subtree chứa stage → gate null → node về pending thuần; gate chỉ chờ
	// duyệt lại khi stage done lần nữa.
	const gateAwaitingOf = (stageId: string): 'termbase' | 'subs' | undefined => {
		if (statusOf(stageId) !== 'done') return undefined
		if (stageId === 'extract_terms' && props.snapshot.gates.termbase === 'awaiting-review') return 'termbase'
		if (stageId === 'build_subtitles' && props.snapshot.gates.subs === 'awaiting-review') return 'subs'
		return undefined
	}

	const nodeById = new Map(layout.nodes.map((n) => [n.id, n]))

	const edges = DRAW_EDGES.map(([fromRaw, toRaw, cond]) => {
		const a = nodeById.get(fromRaw)!
		const b = nodeById.get(toRaw)!
		const x1 = a.x + a.w
		const y1 = a.y + a.h / 2
		const x2 = b.x
		const y2 = b.y + b.h / 2
		// Edge into stage bị skip → mờ đi (toàn nhánh tắt theo config)
		const dim = statusOf(toRaw) === 'skipped'
		const stroke = dim ? '#e2e8f0' : cond ? '#a5b4fc' : '#cbd5e1'
		if (Math.abs(y2 - y1) < 2) {
			return { key: `${fromRaw}->${toRaw}`, line: { x1, y1, x2, y2 }, stroke, cond }
		}
		const mx = (x1 + x2) / 2
		return {
			key: `${fromRaw}->${toRaw}`,
			path: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
			stroke,
			cond
		}
	})

	return (
		<div className="thin-scroll overflow-x-auto overflow-y-hidden pb-1">
			<div className="relative" style={{ width: layout.width, height: layout.height }}>
				<svg className="pointer-events-none absolute top-0 left-0" width={layout.width} height={layout.height}>
					{edges.map((e) =>
						e.line ? (
							<line
								key={e.key}
								x1={e.line.x1}
								y1={e.line.y1}
								x2={e.line.x2}
								y2={e.line.y2}
								stroke={e.stroke}
								strokeWidth={1.5}
								strokeDasharray={e.cond ? '4 3' : undefined}
							/>
						) : (
							<path key={e.key} d={e.path!} fill="none" stroke={e.stroke} strokeWidth={1.5} strokeDasharray={e.cond ? '4 3' : undefined} />
						)
					)}
				</svg>
				{layout.nodes.map((node) => (
					<StageNode
						key={node.id}
						node={node}
						status={statusOf(node.id)}
						gateAwaiting={gateAwaitingOf(node.id)}
						progress={props.progress[node.id] ?? 0}
						selected={props.selection.stageId === node.id}
						buttonRef={props.selection.stageId === node.id ? selectedRef : undefined}
						// node.id nguồn từ mirror tĩnh pipeline-graph.ts — cùng danh sách
						// STAGE_IDS của server, cast về union của treaty tại biên
						onSelect={() => props.onSelect({ kind: 'stage', stageId: node.id as PipelineStage['stageId'] })}
					/>
				))}
			</div>
		</div>
	)
}

function StageNode(props: {
	node: DagNode
	status: string
	// Gate gộp vào step — gate chờ duyệt do step này giữ (termbase trên
	// extract_terms, subs trên build_subtitles): node tím nhấp nháy + nhãn dưới
	gateAwaiting?: 'termbase' | 'subs'
	progress: number
	selected: boolean
	buttonRef?: React.Ref<HTMLButtonElement>
	onSelect: () => void
}) {
	const meta = stageMeta(props.node.id)
	const running = props.status === 'running'
	const awaiting = props.gateAwaiting != null
	return (
		<>
			<button
				type="button"
				ref={props.selected ? props.buttonRef : undefined}
				title={`${meta.id} — ${meta.desc}${awaiting ? GATE_AWAITING_TITLE[props.gateAwaiting!] : ''}`}
				onClick={props.onSelect}
					className={`absolute flex cursor-pointer items-stretch rounded-lg border text-center transition ${
						awaiting
							? 'border-purple-500 bg-purple-500 text-white'
							: STAGE_NODE_CLASS[props.status] ?? STAGE_NODE_CLASS.pending
					} ${props.selected ? 'ring-2 ring-indigo-500 ring-offset-1' : ''} ${running || awaiting ? 'animate-pulse' : ''}`}
				style={{
					left: props.node.x,
					top: props.node.y,
					width: props.node.w,
					height: props.node.h,
					overflow: 'hidden'
				}}
			>
				<span
					className={`flex w-[22px] shrink-0 items-center justify-center border-r text-[11px] font-bold ${
						awaiting ? 'bg-purple-600 border-purple-400 text-white' : STAGE_NUM_CLASS[props.status] ?? STAGE_NUM_CLASS.pending
					}`}
				>
					{stageNumber(props.node.id)}
				</span>
				<span className="flex min-w-0 flex-1 items-center justify-center px-1">
					{running && <span aria-hidden="true" className="mr-1 h-1.5 w-1.5 shrink-0 rounded-full bg-white" />}
					<span className="text-[10px] leading-tight font-semibold">{meta.label}</span>
				</span>
				{running && (
					<span
						aria-hidden="true"
						className="absolute bottom-0 left-0 h-[3px] rounded-full bg-white/80 transition-all duration-300"
						style={{ width: `${Math.max(0, Math.min(100, props.progress))}%` }}
					/>
				)}
			</button>
			{awaiting && (
				<span
					className="absolute text-[8.5px] font-medium whitespace-nowrap text-purple-700"
					style={{ left: props.node.x - 18, top: props.node.y + props.node.h + 3, width: props.node.w + 36, textAlign: 'center' }}
				>
					Chờ duyệt
				</span>
			)}
		</>
	)
}

// Legend màu cho khung DAG — khớp các status thật của node
export function DagLegend() {
	const item = (cls: string, label: string) => (
		<span key={label} className="inline-flex items-center gap-1">
			<span className={`h-2.5 w-2.5 rounded border ${cls}`} />
			{label}
		</span>
	)
	return (
		<div className="flex items-center gap-2 text-[10px] text-slate-400">
			{item('border-slate-300 bg-slate-200', 'pending')}
			{item('border-indigo-600 bg-indigo-600', 'running')}
			{item('border-purple-500 bg-purple-500', 'chờ duyệt')}
			{item('border-emerald-300 bg-emerald-50', 'done')}
			{item('border-red-400 bg-red-50', 'failed')}
			{item('border-amber-300 bg-amber-50', 'stopped')}
			{item('border-slate-200 bg-slate-50', 'skipped')}
		</div>
	)
}
