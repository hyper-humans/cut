// Panel review bản dịch của step translate (review sống trong chi tiết step —
// cùng pattern gate card, render dưới StageDetailCard): GET /translation trả
// view join transcript + translation per segment — thời gian + nguyên văn +
// literal + flags mềm. Read-only: literal là lớp checkpoint (GLOSSARY
// literal/textFinal) — phụ đề hiển thị là textFinal của Build subtitles; thấy
// defect (còn tiếng Trung / rỗng) → Re-run translate ở stage card trên.
import { useEffect, useState } from 'react'

import { getTranslation, type PipelineStage, type TranslationViewSegment } from './api-client'

// "00:03.2 → 00:05.8" từ seconds (nhân bản fmtCueTime của gate-detail-card —
// conventions: nhân bản vài dòng còn tốt hơn extract helper dùng chung)
function fmtCueTime(seconds: number): string {
	const m = Math.floor(seconds / 60)
	const s = seconds - m * 60
	// 59.96 → toFixed(1) ra "60.0" — carry sang phút thay vì hiển thị 00:60.0
	if (Math.round(s * 10) >= 600) return `${String(m + 1).padStart(2, '0')}:00.0`
	return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

const ROWS_GRID = 'grid grid-cols-[1.5rem_7.5rem_minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-x-2'

export function TranslationReviewPanel(props: {
	projectId: string
	status: PipelineStage['status']
}) {
	// Fetch chỉ khi translate done — SSE đổi status tự clear/refetch: re-run xoá
	// translation.json (reset subtree) → panel về empty state, không giữ stale
	const [segments, setSegments] = useState<TranslationViewSegment[] | null>(null)
	useEffect(() => {
		let cancelled = false
		setSegments(null)
		if (props.status === 'done') {
			getTranslation(props.projectId).then((data) => {
				if (!cancelled) setSegments(data?.segments ?? null)
			})
		}
		return () => {
			cancelled = true
		}
	}, [props.projectId, props.status])

	// Tổng defect CJK cho header — EMPTY là defect riêng, chỉ badge trên row
	const cjkCount = (segments ?? []).filter((s) => s.flags.includes('FOREIGN_CHARS')).length

	return (
		<section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden="true"
						className={`h-2 w-2 shrink-0 rounded-full ${
							segments === null ? 'bg-slate-300' : cjkCount > 0 ? 'bg-red-500' : 'bg-emerald-500'
						}`}
					/>
					<h3 className="text-sm font-semibold text-slate-900">Bản dịch (literal)</h3>
					{segments !== null && (
						<span className="font-mono text-[12px] text-slate-400">{segments.length} segments</span>
					)}
				</div>
				{cjkCount > 0 && (
					<span className="rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[12px] font-medium text-red-700">
						{cjkCount}/{segments?.length} segments còn CJK
					</span>
				)}
			</div>
			<p className="mt-1 text-xs text-slate-500">
				Xem để đánh giá — literal là checkpoint, phụ đề hiển thị là textFinal của Build subtitles. Thấy defect → Re-run
				translate.
			</p>
			<TranslationList segments={segments} status={props.status} />
		</section>
	)
}

// Danh sách hàng: STT | thời gian | nguồn (mờ) | literal | badge flag đỏ.
// Scroll trong khung (max-h) — video dài có thể hàng trăm segments.
function TranslationList(props: { segments: TranslationViewSegment[] | null; status: PipelineStage['status'] }) {
	if (props.segments === null) {
		return (
			<p className="mt-3 rounded-lg bg-slate-50 px-2.5 py-2.5 text-[12px] text-slate-400">
				{props.status === 'running'
					? 'Đang dịch — bảng hiện khi translate chạy xong.'
					: 'Chưa có bản dịch — translate chưa chạy xong.'}
			</p>
		)
	}
	if (props.segments.length === 0) {
		return (
			<p className="mt-3 rounded-lg bg-slate-50 px-2.5 py-2.5 text-[12px] text-slate-400">
				Transcript rỗng — không có segment nào để dịch.
			</p>
		)
	}
	return (
		<>
			<div className={`${ROWS_GRID} mt-3 pb-1.5`}>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">#</span>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">Thời gian</span>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">Nguồn</span>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">literal</span>
				<span />
			</div>
			<ul className="thin-scroll max-h-96 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 bg-white">
				{props.segments.map((seg, index) => {
					const defect = seg.flags.length > 0
					return (
						<li key={seg.segmentId} className={`${ROWS_GRID} px-2.5 py-1.5 ${defect ? 'bg-red-50/50' : ''}`}>
							<span className="font-mono text-[12px] text-slate-400">{String(index + 1).padStart(2, '0')}</span>
							<span className="font-mono text-[12px] whitespace-nowrap text-slate-500">
								{fmtCueTime(seg.start)} → {fmtCueTime(seg.end)}
							</span>
							<span className="min-w-0 text-[12px] break-words text-slate-400">{seg.source}</span>
							<span
								className={`min-w-0 text-[12px] break-words ${defect ? 'font-medium text-red-800' : 'text-slate-800'}`}
							>
								{seg.literal}
							</span>
							{defect ? (
								<span
									className="shrink-0 rounded-full border border-red-300 bg-red-50 px-1.5 py-0.5 text-[12px] font-medium whitespace-nowrap text-red-700"
									title={seg.flags.join(', ')}
								>
									{seg.flags.join(', ')}
								</span>
							) : (
								<span />
							)}
						</li>
					)
				})}
			</ul>
		</>
	)
}
