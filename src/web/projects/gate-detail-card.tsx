// Chi tiết GATE đang chọn (ticket pipeline-ui 05): Termbase — bảng candidates
// EDITABLE (sửa word/vi, thêm/xoá dòng; review sống trong step extract_terms —
// pipeline-ui 07); Subs — cues read-only (cps + flags chỉ flag mềm, không dừng)
// + nút Duyệt khi awaiting (pipeline-run-controls 08 — quyết định UX tách pure
// ở subs-gate-actions). Gate awaiting → Approve gửi entries ĐÃ SỬA (approve
// body nhận sửa thoải mái); đã approved → Lưu thay đổi qua PATCH /terms
// (version++ → translate re-run).
import { useEffect, useState } from 'react'

import {
	approveSubs,
	approveTermbase,
	getCues,
	getTermCandidates,
	patchTerms,
	type CueView,
	type TermEntry
} from './api-client'
import { GATES, type GateMeta } from './pipeline-graph'
import { subsApproveNotice, subsGateAction, type GateStateView } from './subs-gate-actions'
import type { GateIdView } from './use-project-detail'
import { Button } from '../components/ui/button'

// Cue hiển thị "00:03.2 → 00:05.8" từ seconds
function fmtCueTime(seconds: number): string {
	const m = Math.floor(seconds / 60)
	const s = seconds - m * 60
	return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

export function GateDetailCard(props: {
	projectId: string
	gateId: GateIdView
	gateState: GateStateView
	onNotify: (message: string) => void
}) {
	const gate = GATES[props.gateId as GateMeta['id']]

	// Data gate theo lượt tới: extract_terms done → candidates có; build_subtitles
	// done → cues có; chưa tới → 404 → null → empty state "Chưa tới lượt"
	const [entries, setEntries] = useState<TermEntry[] | null>(null)
	const [cues, setCues] = useState<CueView[] | null>(null)
	const [approved, setApproved] = useState(false)
	const [busy, setBusy] = useState(false)
	useEffect(() => {
		let cancelled = false
		setEntries(null)
		setCues(null)
		setApproved(false)
		if (props.gateId === 'termbase') {
			getTermCandidates(props.projectId).then((data) => {
				if (!cancelled) setEntries(data?.entries ?? null)
			})
		} else {
			getCues(props.projectId).then((data) => {
				if (!cancelled) setCues(data?.cues ?? null)
			})
		}
		return () => {
			cancelled = true
		}
	}, [props.projectId, props.gateId])

	// Chờ duyệt: lưu entries vào terms.json (body nhận bản đã sửa). Đã duyệt:
	// PATCH /terms — version++ → translate + downstream reset về pending rồi tự
	// chạy lại (resetSubtreeAndRun — invalidation tường minh, story 17).
	const handleSave = async () => {
		if (entries === null) return
		setBusy(true)
		try {
			if (props.gateState === 'approved' || approved) {
				const result = await patchTerms(props.projectId, entries)
				if (result === 'ok') {
					props.onNotify('Đã lưu termbase — translate + downstream về pending rồi tự chạy lại.')
				} else if (result === 'conflict') {
					props.onNotify('Gate không ở trạng thái approved — không lưu được (409).')
				} else {
					props.onNotify('Lưu termbase thất bại — thử lại sau.')
				}
				return
			}
			const result = await approveTermbase(props.projectId, entries)
			if (result === 'ok') {
				setApproved(true)
				props.onNotify('Đã duyệt Termbase — engine dispatch cascade chạy tiếp.')
			} else if (result === 'conflict') {
				props.onNotify('Gate chưa tới lượt hoặc đã approved — không duyệt lại được (409).')
			} else {
				props.onNotify('Approve thất bại — thử lại sau.')
			}
		} finally {
			setBusy(false)
		}
	}

	// Subs: approve không body (server regen vi.srt) — gate approved + engine
	// dispatch cascade; resume thấy được qua SSE (stages pending → running).
	const handleApproveSubs = async () => {
		setBusy(true)
		try {
			const result = await approveSubs(props.projectId)
			if (result === 'ok') setApproved(true)
			props.onNotify(subsApproveNotice(result))
		} finally {
			setBusy(false)
		}
	}

	const awaiting = props.gateState === 'awaiting-review'
	const isApproved = props.gateState === 'approved' || approved
	const isTermbase = props.gateId === 'termbase'
	// Nút Duyệt chỉ cho subs gate (termbase có nút riêng ở branch trên);
	// null = không ở awaiting (hint dưới) — file test: subs-gate-actions.
	const subsAction = isTermbase ? null : subsGateAction(props.gateState, approved, busy)
	// Server 400 word/vi rỗng — chặn nút trước, kèm hint
	const invalidRows = isTermbase && entries !== null ? entries.filter((e) => !e.word.trim() || !e.vi.trim()).length : 0
	const canSave = isTermbase && entries !== null && invalidRows === 0 && !busy
	const stateChip = isApproved ? (
		<span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
			Approved
		</span>
	) : awaiting ? (
		<span className="inline-flex animate-pulse items-center rounded-full border border-purple-300 bg-purple-50 px-2 py-0.5 text-[10px] font-medium text-purple-700">
			Awaiting review
		</span>
	) : (
		<span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">
			Chưa tới lượt
		</span>
	)

	return (
		<section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<span
						className={`flex h-5 w-5 rotate-45 items-center justify-center rounded-sm ${
							isApproved ? 'bg-emerald-500' : awaiting ? 'bg-purple-500' : 'bg-slate-300'
						}`}
					>
						<span className={`-rotate-45 text-[10px] font-bold ${isApproved || awaiting ? 'text-white' : 'text-slate-600'}`}>
							{isApproved ? '✓' : '!'}
						</span>
					</span>
					<h3 className="text-sm font-semibold text-slate-900">{gate.label}</h3>
					{stateChip}
				</div>
				<div className="flex items-center gap-2">
					{isTermbase && entries !== null && (
						<Button
							size="sm"
							variant="secondary"
							disabled={!canSave}
							onClick={() => setEntries((current) => [...(current ?? []), { word: '', vi: '' }])}
						>
							+ Thêm dòng
						</Button>
					)}
					{isTermbase && entries !== null && (awaiting || isApproved) ? (
						<Button size="sm" className="bg-purple-600 hover:bg-purple-700" disabled={!canSave} onClick={handleSave}>
							{busy ? 'Đang lưu…' : awaiting ? 'Duyệt — chạy tiếp' : 'Lưu thay đổi'}
						</Button>
					) : subsAction ? (
						<Button size="sm" className="bg-purple-600 hover:bg-purple-700" disabled={busy} onClick={handleApproveSubs}>
							{subsAction.label}
						</Button>
					) : (
						<span className="text-[10.5px] text-slate-400">
							{isTermbase ? '' : isApproved ? 'Đã duyệt — pipeline đã qua điểm dừng này' : 'Gate chưa tới lượt trên đường đi'}
						</span>
					)}
				</div>
			</div>
			<p className="mt-1 text-xs text-slate-500">
				{isTermbase
					? 'Sửa bản dịch, thêm/xoá dòng ngay tại đây. Duyệt (hoặc Lưu sau duyệt) thì translate mới dùng danh sách này — engine dispatch cascade.'
					: `${gate.desc}. Approve thì stage sau mới đủ điều kiện chạy (engine dispatch cascade).`}
			</p>
			<div className="mt-3">
				{props.gateId === 'termbase' ? (
					<TermbaseTable
						entries={entries}
						invalidRows={invalidRows}
						onUpdate={(index, patch) =>
							setEntries((current) => current?.map((e, i) => (i === index ? { ...e, ...patch } : e)) ?? current)
						}
						onRemove={(index) => setEntries((current) => current?.filter((_, i) => i !== index) ?? current)}
					/>
				) : (
					<CueList cues={cues} />
				)}
			</div>
		</section>
	)
}

function TermbaseTable(props: {
	entries: TermEntry[] | null
	invalidRows: number
	onUpdate: (index: number, patch: Partial<TermEntry>) => void
	onRemove: (index: number) => void
}) {
	if (props.entries === null) {
		return (
			<p className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-3 text-[11px] text-slate-400">
				Chưa tới lượt — candidate xuất hiện sau khi extract_terms done.
			</p>
		)
	}
	const inputClass = (invalid: boolean) =>
		`w-full rounded-md border px-1.5 py-1 text-[11px] transition focus:outline-none focus:ring-2 ${
			invalid
				? 'border-amber-300 bg-amber-50/50 text-amber-900 focus:ring-amber-400'
				: 'border-slate-200 bg-white text-slate-800 focus:ring-purple-400'
		}`
	return (
		<>
			<div className="overflow-hidden rounded-xl border border-slate-200">
				<table className="w-full text-left">
					<thead>
						<tr className="border-b border-slate-200 bg-slate-50 text-[10px] font-semibold tracking-wider text-slate-500 uppercase">
							<th className="px-2.5 py-1.5">Word (nguồn)</th>
							<th className="px-2.5 py-1.5">vi — bản dịch bắt buộc</th>
							<th className="w-8 px-1.5 py-1.5" />
						</tr>
					</thead>
					<tbody className="divide-y divide-slate-100">
						{props.entries.map((entry, index) => (
							<tr key={index}>
								<td className="px-2.5 py-1">
									<input
										type="text"
										value={entry.word}
										onChange={(event) => props.onUpdate(index, { word: event.target.value })}
										className={`${inputClass(!entry.word.trim())} font-mono`}
										aria-label="word"
									/>
								</td>
								<td className="px-2.5 py-1">
									<input
										type="text"
										value={entry.vi}
										onChange={(event) => props.onUpdate(index, { vi: event.target.value })}
										className={inputClass(!entry.vi.trim())}
										aria-label="vi"
									/>
								</td>
								<td className="px-1.5 py-1 text-center">
									<button
										type="button"
										title="Xoá dòng"
										onClick={() => props.onRemove(index)}
										className="rounded px-1 text-[12px] leading-none text-slate-300 transition hover:text-red-500"
									>
										✕
									</button>
								</td>
							</tr>
						))}
						{props.entries.length === 0 && (
							<tr>
								<td colSpan={3} className="px-2.5 py-4 text-center text-[11px] text-slate-400">
									Danh sách rỗng (hợp lệ — translate dịch tự do). Bấm “+ Thêm dòng” để ép thuật ngữ.
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>
			{props.invalidRows > 0 && (
				<p className="mt-1.5 text-[10.5px] text-amber-700">
					{props.invalidRows} dòng còn word/vi rỗng — điền đủ rồi mới Duyệt/Lưu được (server 400 nếu rỗng).
				</p>
			)}
		</>
	)
}

function CueList(props: { cues: CueView[] | null }) {
	if (!props.cues) {
		return (
			<p className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-3 text-[11px] text-slate-400">
				Chưa tới lượt — Cue xuất hiện sau khi build_subtitles done.
			</p>
		)
	}
	return (
		<>
			<ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
				{props.cues.map((cue) => (
					<li key={cue.id} className="flex items-baseline gap-2.5 px-2.5 py-1.5">
						<span className="shrink-0 font-mono text-[10px] text-slate-400">
							{fmtCueTime(cue.start)} → {fmtCueTime(cue.end)}
						</span>
						<span className="min-w-0 flex-1 text-[11px] text-slate-700">{cue.text}</span>
						{cue.flags.length > 0 ? (
							<span
								className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-700"
								title={cue.flags.join(', ')}
							>
								{cue.flags.join(', ')}
							</span>
						) : (
							<span className="shrink-0 rounded-full border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[9.5px] text-slate-400">
								CPS {cue.cps}
							</span>
						)}
					</li>
				))}
			</ul>
			<p className="mt-1.5 text-[10.5px] text-slate-400">
				Read-only v1 — cue editor để sau (map: out of scope). Vi phạm CPS mềm chỉ flag, không dừng pipeline.
			</p>
		</>
	)
}
