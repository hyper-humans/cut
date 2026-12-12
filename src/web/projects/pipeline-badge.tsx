// Badge trạng thái pipeline tổng hợp (ticket pipeline-ui 03) — dữ liệu từ
// field `pipeline` của GET /api/projects (backend ticket 02): active → Đang
// chạy (spinner pulse); failed + stopped > 0 → Lỗi (nhóm "cần chú ý" — stopped
// đếm cùng failed, pipeline-run-controls 02); stagesDone đủ → Hoàn tất; dở dang
// → Dở dang; chưa gì → Chưa chạy. Ngôn ngữ visual khớp ProjectStatusBadge
// (pill rounded-full viền + backdrop-blur, góc thumbnail lẫn trong header).
import type { ProjectItem } from './api-client'

type PipelineSummary = ProjectItem['pipeline']

export type PipelineBadgeState = 'running' | 'failed' | 'done' | 'partial' | 'idle'

// Thuần — dùng chung badge, rail dot và các chỗ suy trạng thái khác
export function derivePipelineBadgeState(pipeline: PipelineSummary): PipelineBadgeState {
	if (pipeline.active) return 'running'
	if (pipeline.failed > 0 || pipeline.stopped > 0) return 'failed'
	if (pipeline.stagesDone >= pipeline.stagesTotal) return 'done'
	if (pipeline.stagesDone > 0) return 'partial'
	return 'idle'
}

// Pill class + nội dung per trạng thái — màu khớp STATUS_STYLE prototype:
// running indigo, failed đỏ, done emerald, còn lại slate trung tính
const BADGE_VIEW: Record<
	PipelineBadgeState,
	{ pill: string; label: string; mark: 'spinner' | 'cross' | 'dot' | 'none' }
> = {
	running: { pill: 'border-indigo-300 bg-indigo-50/95 text-indigo-800', label: 'Đang chạy', mark: 'spinner' },
	failed: { pill: 'border-red-300 bg-red-50/95 text-red-700', label: 'Lỗi', mark: 'cross' },
	done: { pill: 'border-emerald-300 bg-emerald-50/95 text-emerald-700', label: 'Hoàn tất', mark: 'dot' },
	partial: { pill: 'border-slate-300 bg-white/95 text-slate-600', label: 'Dở dang', mark: 'none' },
	idle: { pill: 'border-slate-300 bg-white/95 text-slate-500', label: 'Chưa chạy', mark: 'none' }
}

export function PipelineBadge(props: { pipeline: PipelineSummary; className?: string }) {
	const state = derivePipelineBadgeState(props.pipeline)
	const view = BADGE_VIEW[state]
	return (
		<span
			className={`inline-flex items-center gap-1.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap backdrop-blur-[2px] ${view.pill} ${props.className ?? ''}`}
		>
			{view.mark === 'spinner' && (
				<span
					aria-hidden="true"
					className="h-2 w-2 shrink-0 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent"
				/>
			)}
			{view.mark === 'cross' && (
				<span aria-hidden="true" className="leading-none">
					✕
				</span>
			)}
			{view.mark === 'dot' && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />}
			{view.label}
		</span>
	)
}
