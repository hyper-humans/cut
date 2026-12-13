// Chi tiết GATE đang chọn (ticket pipeline-ui 05): Termbase — bảng terms
// EDITABLE (sửa word/vi, thêm/xoá dòng; review sống trong step extract_terms —
// pipeline-ui 07); Subs — cues read-only (cps + flags chỉ flag mềm, không dừng)
// + nút Duyệt khi awaiting (pipeline-run-controls 08 — quyết định UX tách pure
// ở subs-gate-actions). Gate awaiting → Duyệt gửi entries ĐÃ SỬA (server ghi đè
// terms.json); đã approved (user duyệt, hoặc pipeline TỰ duyệt khi flag review
// tắt) → Lưu thay đổi qua PATCH /terms (ghi đè entries → translate re-run).
// Card hiện ở CẢ 2 chế độ — flag review chỉ quyết pipeline có DỪNG chờ hay
// không, còn bảng terms luôn xem/sửa được sau khi stage giữ gate done.
import { useEffect, useState } from 'react'

import {
	approveSubs,
	approveTermbase,
	getCues,
	getTerms,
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
	// 59.96 → toFixed(1) ra "60.0" — carry sang phút thay vì hiển thị 00:60.0
	if (Math.round(s * 10) >= 600) return `${String(m + 1).padStart(2, '0')}:00.0`
	return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}

export function GateDetailCard(props: {
	projectId: string
	gateId: GateIdView
	gateState: GateStateView
	onNotify: (message: string) => void
}) {
	const gate = GATES[props.gateId as GateMeta['id']]

	// Data gate theo lượt tới: extract_terms done → terms có; build_subtitles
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
			getTerms(props.projectId).then((data) => {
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

	// Chờ duyệt: Duyệt — server ghi đè terms.json với entries đã sửa. Đã duyệt:
	// PATCH /terms — ghi đè entries → translate + downstream reset về pending
	// rồi tự chạy lại (resetSubtreeAndRun — invalidation tường minh).
	const handleSave = async () => {
		if (entries === null) return
		setBusy(true)
		try {
			if (props.gateState === 'approved' || approved) {
				const result = await patchTerms(props.projectId, entries)
				if (result === 'ok') {
					props.onNotify('Đã lưu termbase — các bước sau chạy lại với danh sách mới.')
				} else if (result === 'conflict') {
					props.onNotify('Không lưu được — gate không ở trạng thái đã duyệt.')
				} else {
					props.onNotify('Lưu termbase thất bại — thử lại sau.')
				}
				return
			}
			const result = await approveTermbase(props.projectId, entries)
			if (result === 'ok') {
				setApproved(true)
				props.onNotify('Đã duyệt Termbase — pipeline chạy tiếp.')
			} else if (result === 'conflict') {
				props.onNotify('Không duyệt được — đã duyệt rồi hoặc chưa tới lượt.')
			} else {
				props.onNotify('Duyệt thất bại — thử lại sau.')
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
		<span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[12px] font-medium text-emerald-700">
			Đã duyệt
		</span>
	) : awaiting ? (
		<span className="inline-flex items-center rounded-full border border-purple-300 bg-purple-50 px-2 py-0.5 text-[12px] font-medium text-purple-700">
			Chờ duyệt
		</span>
	) : (
		<span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[12px] font-medium text-slate-500">
			Chưa tới lượt
		</span>
	)

	return (
		<section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden="true"
						className={`h-2 w-2 shrink-0 rounded-full ${isApproved ? 'bg-emerald-500' : awaiting ? 'bg-purple-500' : 'bg-slate-300'}`}
					/>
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
							{busy ? (awaiting ? 'Đang duyệt…' : 'Đang lưu…') : awaiting ? 'Duyệt' : 'Lưu thay đổi'}
						</Button>
					) : subsAction ? (
						<Button size="sm" className="bg-purple-600 hover:bg-purple-700" disabled={busy} onClick={handleApproveSubs}>
							{subsAction.label}
						</Button>
					) : (
						<span className="text-[12px] text-slate-400">
							{isTermbase ? '' : isApproved ? 'Đã duyệt — pipeline chạy tiếp' : 'Chưa tới lượt'}
						</span>
					)}
				</div>
			</div>
			<p className="mt-1 text-xs text-slate-500">
				{isTermbase
					? 'Sửa bản dịch, thêm/xoá dòng ngay trong bảng — Duyệt để chạy tiếp với danh sách này.'
					: `${gate.desc}. Duyệt để các bước sau chạy tiếp.`}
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
			<p className="rounded-lg bg-slate-50 px-2.5 py-2.5 text-[12px] text-slate-400">
				Chưa tới lượt — dữ liệu hiện sau khi Extract terms chạy xong.
			</p>
		)
	}
	// Ô nhập = BOX viền nhẹ — ngôn ngữ input chuẩn (Airtable/Google Sheets),
	// affordance "edit được" không thể nhầm với text hiển thị. Bài học từ 2 lần
	// duyệt trước: underline/plain-text người dùng KHÔNG đọc là editable; nhưng
	// vấn đề "border lồng" gốc nằm ở KHUNG BẢNG + divider + nền header bọc
	// quanh, không phải ở viền của ô. Nên: giữ box của ô, xoá sạch phần bao
	// ngoài (không khung bảng, không divider — khoảng cách tạo lưới, header
	// chỉ là text mờ). Card là viền duy nhất bao ngoài.
	// Cột # (STT) chỉ display — đánh số theo index render, không nằm trong data
	// (xoá/thêm dòng tự renumber; approve/patch vẫn gửi đúng shape {word, vi})
	const ROWS_GRID = 'grid grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,1fr)_2rem] items-center gap-x-2'
	const inputClass = (invalid: boolean) =>
		`w-full rounded-lg border bg-white px-2.5 py-1.5 text-xs transition-colors placeholder:text-slate-300 focus:outline-none focus:ring-2 ${
			invalid
				? 'border-amber-300 text-amber-900 placeholder:text-amber-300 focus:border-amber-400 focus:ring-amber-100'
				: 'border-slate-200 text-slate-800 hover:border-slate-300 focus:border-purple-400 focus:ring-purple-100'
		}`
	return (
		<>
			<div className={`${ROWS_GRID} pb-1.5`}>
				<span className="text-center text-[12px] font-semibold tracking-wider text-slate-400 uppercase">#</span>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">Thuật ngữ (nguồn)</span>
				<span className="text-[12px] font-semibold tracking-wider text-slate-400 uppercase">Bản dịch (vi)</span>
				<span />
			</div>
			<div className="space-y-1.5">
				{props.entries.map((entry, index) => (
					<div key={index} className={ROWS_GRID}>
						<span aria-hidden="true" className="text-center font-mono text-[12px] text-slate-300 select-none">
							{index + 1}
						</span>
						<input
							type="text"
							value={entry.word}
							onChange={(event) => props.onUpdate(index, { word: event.target.value })}
							className={`${inputClass(!entry.word.trim())} font-mono`}
							placeholder="Thuật ngữ nguồn"
							aria-label="Thuật ngữ nguồn"
						/>
						<input
							type="text"
							value={entry.vi}
							onChange={(event) => props.onUpdate(index, { vi: event.target.value })}
							className={inputClass(!entry.vi.trim())}
							placeholder="Bản dịch tiếng Việt"
							aria-label="Bản dịch tiếng Việt"
						/>
						<button
							type="button"
							title="Xoá dòng"
							onClick={() => props.onRemove(index)}
							className="mx-auto flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-slate-300 transition-colors hover:bg-red-50 hover:text-red-500"
						>
							✕
						</button>
					</div>
				))}
				{props.entries.length === 0 && (
					<p className="rounded-lg border border-dashed border-slate-200 px-2.5 py-4 text-center text-[12px] text-slate-400">
						Danh sách rỗng — translate sẽ dịch tự do. Bấm “+ Thêm dòng” để ép thuật ngữ.
					</p>
				)}
			</div>
			{props.invalidRows > 0 && (
				<p className="mt-1.5 text-[12px] text-amber-700">
					{props.invalidRows} dòng chưa điền đủ — điền đủ rồi bấm Duyệt.
				</p>
			)}
		</>
	)
}

function CueList(props: { cues: CueView[] | null }) {
	if (!props.cues) {
		return (
			<p className="rounded-lg bg-slate-50 px-2.5 py-2.5 text-[12px] text-slate-400">
				Chưa tới lượt — hiện sau khi Build subtitles chạy xong.
			</p>
		)
	}
	return (
		<>
			<ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
				{props.cues.map((cue) => (
					<li key={cue.id} className="flex items-baseline gap-2.5 px-2.5 py-1.5">
						<span className="shrink-0 font-mono text-[12px] text-slate-400">
							{fmtCueTime(cue.start)} → {fmtCueTime(cue.end)}
						</span>
						<span className="min-w-0 flex-1 text-[12px] text-slate-700">{cue.text}</span>
						{cue.flags.length > 0 ? (
							<span
								className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[12px] font-medium text-amber-700"
								title={cue.flags.join(', ')}
							>
								{cue.flags.join(', ')}
							</span>
						) : (
							<span className="shrink-0 rounded-full border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[12px] text-slate-400">
								CPS {cue.cps}
							</span>
						)}
					</li>
				))}
			</ul>
			<p className="mt-1.5 text-[12px] text-slate-400">
				Chỉ xem — vi phạm CPS mềm chỉ được đánh dấu, không dừng pipeline.
			</p>
		</>
	)
}
