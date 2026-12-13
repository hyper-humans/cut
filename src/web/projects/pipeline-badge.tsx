// Badge trạng thái pipeline tổng hợp (ticket pipeline-ui 03) — dữ liệu từ
// field `pipeline` của GET /api/projects (backend ticket 02): active → Đang
// chạy (spinner); failed → Lỗi (✕); gate awaiting-review → Chờ duyệt (amber
// pulse — approve là hành động user duy nhất mở bước kế); stopped → Tạm dừng
// (chết chủ ý — Stop all / restart sweep, KHÔNG phải Lỗi); stagesDone đủ →
// Xong; dở dang → Tạm dừng; chưa gì → không badge (project mới chưa chạy).
// Ngôn ngữ visual khớp ProjectStatusBadge (pill rounded-full viền +
// backdrop-blur, góc thumbnail lẫn trong header).
import type { PipelineDetail, ProjectItem } from './api-client'

type PipelineSummary = ProjectItem['pipeline']

export type PipelineBadgeState = 'running' | 'failed' | 'awaiting' | 'done' | 'stopped' | 'partial' | 'idle'

// Thuần — dùng chung badge, rail dot và các chỗ suy trạng thái khác.
// Thứ tự ưu tiên: lỗi lộ trước gate chờ duyệt; gate chờ duyệt lộ trước
// stopped/partial (đó là lý do pipeline đang đứng im).
export function derivePipelineBadgeState(pipeline: PipelineSummary): PipelineBadgeState {
	if (pipeline.active) return 'running'
	if (pipeline.failed > 0) return 'failed'
	if (pipeline.awaitingGate > 0) return 'awaiting'
	if (pipeline.stopped > 0) return 'stopped'
	if (pipeline.stagesDone >= pipeline.stagesTotal) return 'done'
	if (pipeline.stagesDone > 0) return 'partial'
	return 'idle'
}

// Tổng hợp PipelineDetail (REST / SSE snapshot) về shape summary của badge —
// badge dùng chung 1 nguồn suy trạng thái với list page (trước đây nằm ở
// detail-header, chuyển về đây để rail cũng derive live từ snapshot)
export function summarizeSnapshot(snapshot: PipelineDetail): PipelineSummary {
	const stagesDone = snapshot.stages.filter((s) => s.status === 'done' || s.status === 'skipped').length
	return {
		active: snapshot.active,
		failed: snapshot.stages.filter((s) => s.status === 'failed').length,
		stopped: snapshot.stages.filter((s) => s.status === 'stopped').length,
		awaitingGate:
			(snapshot.gates.termbase === 'awaiting-review' ? 1 : 0) + (snapshot.gates.subs === 'awaiting-review' ? 1 : 0),
		stagesDone,
		stagesTotal: snapshot.stages.length
	}
}

// Pill class + nội dung per trạng thái — palette chuẩn dùng chung với DAG
// (STAGE_NODE_CLASS + DagLegend, pipeline-dag.tsx): pending/stopped-family
// xám–amber, running XANH DƯƠNG, awaiting TÍM NHẠT, done XANH LÁ, failed ĐỎ.
// idle vắng mặt: PipelineBadge trả null trước khi tra bảng.
const BADGE_VIEW: Record<
	Exclude<PipelineBadgeState, 'idle'>,
	{ pill: string; label: string; mark: 'spinner' | 'cross' | 'pulse' | 'dot' | 'none' }
> = {
	running: { pill: 'border-blue-300 bg-blue-50/95 text-blue-800', label: 'Đang chạy', mark: 'spinner' },
	failed: { pill: 'border-red-300 bg-red-50/95 text-red-700', label: 'Lỗi', mark: 'cross' },
	awaiting: { pill: 'border-purple-300 bg-purple-50/95 text-purple-700', label: 'Chờ duyệt', mark: 'pulse' },
	done: { pill: 'border-emerald-300 bg-emerald-50/95 text-emerald-700', label: 'Xong', mark: 'dot' },
	stopped: { pill: 'border-amber-300 bg-amber-50/95 text-amber-700', label: 'Tạm dừng', mark: 'none' },
	partial: { pill: 'border-amber-300 bg-amber-50/95 text-amber-700', label: 'Tạm dừng', mark: 'none' }
}

// idle → không badge (chỉ 5 trạng thái: Đang chạy / Lỗi / Chờ duyệt / Tạm
// dừng / Xong — project chưa chạy lần nào không cần nhãn)
export function PipelineBadge(props: { pipeline: PipelineSummary; className?: string }) {
	const state = derivePipelineBadgeState(props.pipeline)
	if (state === 'idle') return null
	const view = BADGE_VIEW[state]
	return (
		<span
			className={`inline-flex items-center gap-1.5 rounded-full border px-1.5 py-0.5 text-[12px] font-medium whitespace-nowrap backdrop-blur-[2px] ${view.pill} ${props.className ?? ''}`}
		>
			{view.mark === 'spinner' && (
				<span
					aria-hidden="true"
					className="h-2 w-2 shrink-0 animate-spin rounded-full border-2 border-blue-600 border-t-transparent"
				/>
			)}
			{view.mark === 'cross' && (
				<span aria-hidden="true" className="leading-none">
					✕
				</span>
			)}
			{view.mark === 'pulse' && (
				<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-purple-500" />
			)}
			{view.mark === 'dot' && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />}
			{view.label}
		</span>
	)
}

// Badge status project (uploading / ready) đè lên thumbnail — chuyển từ
// project-grid về đây để rail tái dùng cùng ngôn ngữ visual
export function ProjectStatusBadge(props: { status: ProjectItem['status'] }) {
	if (props.status === 'uploading') {
		return (
			<span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50/95 px-1.5 py-0.5 text-[12px] font-medium whitespace-nowrap text-amber-800 backdrop-blur-[2px]">
				<span
					aria-hidden="true"
					className="h-2 w-2 shrink-0 animate-spin rounded-full border-2 border-amber-600 border-t-transparent"
				/>
				Đang tải lên
			</span>
		)
	}
	return (
		<span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50/95 px-1.5 py-0.5 text-[12px] font-medium whitespace-nowrap text-emerald-700 backdrop-blur-[2px]">
			<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
			Sẵn sàng
		</span>
	)
}
