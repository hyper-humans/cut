// Header card của detail page (ticket pipeline-ui 04), bố cục 2 hàng:
// hàng 1 — danh tính + trạng thái (id chip · tên · badge pipeline · timer run)
// và cụm điều khiển run canh phải (Stop all khi active · Xoá; run tự start lúc
// tạo project + re-run theo stage nên không cần nút Start); hàng 2 — meta file
// + duration/resolution từ GET /metadata (404 → '—' khi demux chưa chạy) +
// ngày tạo, tách bằng divider mảnh; chỉ báo SSE cuối hàng canh phải. Timer:
// active đếm live từ startedAt; run xong xấp xỉ từ updatedAt range — backend
// không giữ startedAt của run đã kết thúc. Xoá bắn event lên page — confirm
// modal do page owns (pattern project-grid).
import { useEffect, useState } from 'react'

import type { PipelineDetail, ProjectItem, ProjectMetadata } from './api-client'
import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { PipelineBadge, summarizeSnapshot } from './pipeline-badge'
import type { SseStatus } from './use-pipeline-events'
import { formatDate, formatDuration } from '../shared/format'

// Tick 1s chỉ khi run active — timer dừng cập nhật khi idle (không đốt render)
function useNowTick(active: boolean) {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		if (!active) return
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [active])
	return now
}

// Xấp xỉ thời lượng run đã xong: mốc updatedAt MUỘN NHẤT của stage − startedAt
// (updatedAt range — đúng semantics backend ticket 02 ghi trong snapshot)
function approxRunSeconds(snapshot: PipelineDetail | null): number | null {
	if (!snapshot || !snapshot.startedAt) return null
	const stamps = snapshot.stages.map((s) => s.updatedAt).filter((v): v is string => v != null)
	if (stamps.length === 0) return null
	const last = Math.max(...stamps.map((iso) => Date.parse(iso)))
	const seconds = Math.round((last - Date.parse(snapshot.startedAt)) / 1000)
	return seconds > 0 ? seconds : null
}

export function DetailHeader(props: {
	project: ProjectItem
	metadata: ProjectMetadata | null
	snapshot: PipelineDetail | null
	sseStatus: SseStatus
	// Stop all (pipeline-run-controls 01) — dừng MỌI stage đang running; chỉ render
	// khi run active (không có gì chạy thì nút vô nghĩa)
	onStopAll: () => void
	onDelete: () => void
}) {
	const { project, metadata, snapshot } = props
	const active = snapshot?.active ?? false
	const now = useNowTick(active)

	const timerChip = active && snapshot?.startedAt ? (
		<span
			className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-blue-50 px-2 py-1 font-mono text-xs font-semibold text-blue-700"
			title="Thời gian run hiện tại"
		>
			<span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
			{formatDuration((now - Date.parse(snapshot.startedAt)) / 1000)}
		</span>
	) : approxRunSeconds(snapshot) != null ? (
		<span
			className="inline-flex shrink-0 items-center rounded-md bg-slate-100 px-2 py-1 font-mono text-xs text-slate-500"
			title="Thời lượng run gần nhất (xấp xỉ từ updatedAt − startedAt)"
		>
			⏱ {formatDuration(approxRunSeconds(snapshot)!)}
		</span>
	) : null

	return (
		<header className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
			{/* Hàng 1 — danh tính + trạng thái trái, điều khiển run phải */}
			<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
				<div className="flex min-w-0 items-center gap-2.5">
					<span className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-bold text-slate-600">
						#{project.id.slice(0, 8)}
					</span>
					<h1 className="min-w-0 truncate text-base font-semibold text-slate-900">{project.name}</h1>
					{snapshot && <PipelineBadge pipeline={summarizeSnapshot(snapshot)} className="px-2 py-0.5 text-[11px]" />}
					{timerChip}
				</div>
				<div className="ml-auto flex shrink-0 items-center gap-2">
					{/* Stop all — chỉ khi run active; cụm điều khiển run gò một chỗ */}
					{active && (
						<Button variant="danger" size="md" onClick={props.onStopAll}>
							<span aria-hidden="true">■</span> Stop all
						</Button>
					)}
					{/* Xoá — variant ghost + hover đỏ tự thêm (Button không hard-code hover
						cho ghost đúng để caller không va chạm utility); confirm do page owns */}
					<Button
						variant="ghost"
						size="md"
						className="border border-slate-200 bg-white hover:border-red-300 hover:bg-red-50 hover:text-red-600"
						onClick={props.onDelete}
					>
						<Icon icon="solar:trash-bin-trash-linear" size={14} />
						Xoá
					</Button>
				</div>
			</div>
			{/* Hàng 2 — meta file, divider mảnh tách khỏi hàng danh tính */}
			<div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-100 pt-2.5 text-xs text-slate-500">
				<span>
					File: <span className="font-mono text-slate-700">{metadata?.input.filename ?? '—'}</span>
				</span>
				<span>
					Thời lượng:{' '}
					<strong className="font-mono font-semibold text-slate-700">
						{metadata ? formatDuration(metadata.duration) : '—'}
					</strong>
				</span>
				<span>
					Độ phân giải:{' '}
					<strong className="font-mono font-semibold text-slate-700">
						{metadata ? `${metadata.video.width}×${metadata.video.height}` : '—'}
					</strong>
				</span>
				<span>Tạo lúc: {formatDate(project.createdAt)}</span>
				<SseBadge status={props.sseStatus} />
			</div>
		</header>
	)
}

// Chỉ báo trạng thái SSE (EventSource) — status chứ không phải action nên
// KHÔNG box/pill (đặt cạnh nút thì giả button); chỉ dot động + chữ màu, cuối
// hàng meta canh phải (ml-auto). live: dot ping (đang chảy realtime);
// connecting: dot pulse; offline: dot đỏ đứng im. Label giữ "Live" (thuật ngữ
// phổ biến của stream indicator); còn lại tiếng Việt.
const SSE_VIEW: Record<
	SseStatus,
	{ text: string; dot: string; anim: 'ping' | 'pulse' | 'none'; label: string; title: string }
> = {
	live: {
		text: 'text-emerald-600',
		dot: 'bg-emerald-500',
		anim: 'ping',
		label: 'Live',
		title: 'SSE đã nối — đang nhận event realtime'
	},
	connecting: {
		text: 'text-amber-600',
		dot: 'bg-amber-500',
		anim: 'pulse',
		label: 'Đang kết nối',
		title: 'SSE đang nối / tự reconnect (giữ Last-Event-ID)'
	},
	offline: {
		text: 'text-red-600',
		dot: 'bg-red-500',
		anim: 'none',
		label: 'Mất kết nối',
		title: 'SSE mất kết nối — EventSource không tự nối lại'
	}
}

function SseBadge(props: { status: SseStatus }) {
	const view = SSE_VIEW[props.status]
	return (
		<span
			title={view.title}
			className={`ml-auto inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium ${view.text}`}
		>
			<span aria-hidden="true" className="relative flex h-2 w-2 shrink-0">
				{view.anim === 'ping' && (
					<span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${view.dot}`} />
				)}
				<span
					className={`relative inline-flex h-2 w-2 rounded-full ${view.anim === 'pulse' ? 'animate-pulse' : ''} ${view.dot}`}
				/>
			</span>
			{view.label}
		</span>
	)
}
