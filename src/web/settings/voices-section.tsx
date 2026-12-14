// Section Voices của Settings — giọng Piper curated cho UI picker. `id` là
// voice reference pipertts chấp nhận (hub:<slug>, rhasspy id, bare slug,
// đường dẫn .onnx). Lần đầu synth model tự tải về OS cache (pipertts lo) —
// tra cứu catalog ở đây CHỈ đọc index metadata, không tải model. Dirty
// tracking như section LLM — Save chỉ bật khi có edit. Default = badge
// "mặc định" trên row + button "Đặt làm mặc định" (không select zone).
import { useEffect, useMemo, useState } from 'react'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Modal } from '../components/ui/modal'
import {
	listPiperVoices,
	putGlobalConfig,
	type GlobalConfigData,
	type PiperVoiceCatalogItem,
	type VoiceEntryData
} from './api-client'
import { AddCard, Field, FooterStatus, SectionCard, StatusBanner } from './settings-ui'

// leading-5 khớp line-height text-sm — input mono cùng chiều cao input thường cạnh nó.
const MONO_FIELD = 'font-mono text-[12px] leading-5'

function entryProblem(entry: VoiceEntryData, index: number): string | null {
	if (entry.name.trim().length === 0) return `Entry ${index + 1}: thiếu name`
	if (entry.id.trim().length === 0) return `Entry "${entry.name || index + 1}": thiếu voice id`
	return null
}

function CatalogModal(props: { onClose: () => void; onAdd: (item: PiperVoiceCatalogItem) => void; existingIds: ReadonlySet<string> }) {
	const [language, setLanguage] = useState('vi')
	const [filter, setFilter] = useState('')
	const [items, setItems] = useState<PiperVoiceCatalogItem[] | null>(null)
	const [loading, setLoading] = useState(false)
	const [error, setError] = useState<string | null>(null)
	// Multi-add: thêm xong modal KHÔNG đóng — đánh dấu row đã thêm để chọn
	// tiếp giọng khác; đóng bằng nút Xong / × / ESC.
	const [addedIds, setAddedIds] = useState<ReadonlySet<string>>(new Set())

	const lookup = async () => {
		setLoading(true)
		setError(null)
		try {
			setItems(await listPiperVoices(language.trim().length > 0 ? language : null))
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e))
		} finally {
			setLoading(false)
		}
	}

	const filtered = useMemo(() => {
		if (!items) return []
		const q = filter.trim().toLowerCase()
		if (q === '') return items
		return items.filter((item) => item.name.toLowerCase().includes(q) || item.slug.toLowerCase().includes(q))
	}, [items, filter])

	const add = (item: PiperVoiceCatalogItem) => {
		props.onAdd(item)
		setAddedIds((prev) => new Set(prev).add(item.id))
	}

	return (
		<Modal
			ariaLabel="Tra cứu PiperHub voices"
			title="Tra cứu PiperHub voices"
			onClose={props.onClose}
			className="max-w-2xl"
			footer={
				<Button variant="secondary" onClick={props.onClose}>
					Xong
				</Button>
			}
		>
			<div className="flex items-end gap-2">
				<Field label="Ngôn ngữ (ISO code)" className="min-w-0 flex-1">
					<Input value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="vi" />
				</Field>
				<Button onClick={() => void lookup()} disabled={loading} className="mb-0 shrink-0">
					{loading ? 'Đang tra…' : 'Tra cứu'}
				</Button>
			</div>
			<p className="mt-1 text-[12px] text-slate-400">Để trống lấy toàn bộ catalog (~500 voice). Thêm được nhiều giọng rồi nhấn Xong.</p>
			{error && (
				<div className="mt-3">
					<StatusBanner kind="error" message={error} />
				</div>
			)}
			{items && (
				<>
					<div className="mt-4">
						<div className="relative">
							{/* Icon bọc span riêng — className của Icon áp vào svg trong wrapper,
								không phải wrapper (nên không position được qua Icon trực tiếp) */}
							<span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400">
								<Icon icon="solar:magnifer-linear" size={14} />
							</span>
							<Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Lọc theo tên / slug…" className="pl-8" />
						</div>
					</div>
					<p className="mt-2 font-mono text-[11px] text-slate-400">{filtered.length} voice khớp</p>
					<ul className="thin-scroll mt-1.5 max-h-80 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200">
						{filtered.length === 0 && (
							<li className="px-3 py-6 text-center text-[12px] text-slate-500">Không có voice nào khớp.</li>
						)}
						{filtered.map((item) => {
							const exists = props.existingIds.has(item.id)
							const added = addedIds.has(item.id)
							return (
								<li
									key={item.slug}
									className={`flex items-center justify-between gap-3 px-3 py-2.5 transition-colors ${
										item.usable && !item.piperPlus ? 'hover:bg-slate-50' : 'bg-slate-50/70'
									}`}
								>
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="truncate text-xs font-medium text-slate-900">{item.name}</span>
											{!item.usable && (
												<span className="shrink-0 rounded-full border border-red-200 bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-600">
													hỏng
												</span>
											)}
											{item.piperPlus && (
												<span className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700">
													piper-plus
												</span>
											)}
										</div>
										<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-400">
											<span className="truncate">{item.id}</span>
											{item.lang && <span className="text-slate-300">·</span>}
											{item.lang && <span>{item.lang}</span>}
											{item.quality && <span className="text-slate-300">·</span>}
											{item.quality && <span>{item.quality}</span>}
											{item.numSpeakers != null && item.numSpeakers > 1 && (
												<>
													<span className="text-slate-300">·</span>
													<span>{item.numSpeakers} speakers</span>
												</>
											)}
										</div>
									</div>
									<Button
										variant="secondary"
										size="sm"
										className="shrink-0"
										disabled={!item.usable || item.piperPlus || exists || added}
										onClick={() => add(item)}
									>
										{/* added thắng label: xác nhận ngay hành động vừa bấm (id đã
											lọt existingIds qua entries parent nên không nhánh này thì
											h hiện "Đã có" — vẫn đúng nhưng ít rõ ràng hơn) */}
										{added ? 'Đã thêm' : exists ? 'Đã có' : 'Thêm'}
									</Button>
								</li>
							)
						})}
					</ul>
				</>
			)}
		</Modal>
	)
}

export function VoicesSection(props: {
	value: GlobalConfigData['voices']
	onSaved: (next: GlobalConfigData) => void
	onDirtyChange?: (dirty: boolean) => void
}) {
	const [entries, setEntries] = useState<VoiceEntryData[]>(props.value.entries)
	const [defaultVoice, setDefaultVoice] = useState<string>(props.value.defaultVoice)
	const [saving, setSaving] = useState(false)
	const [status, setStatus] = useState<{ kind: 'error' | 'success'; message: string } | null>(null)
	const [catalogOpen, setCatalogOpen] = useState(false)

	// Dirty = local khác lần save cuối (props.value) — JSON compare 2 vế cùng shape.
	const isDirty = useMemo(
		() =>
			JSON.stringify({ entries, defaultVoice }) !==
			JSON.stringify({ entries: props.value.entries, defaultVoice: props.value.defaultVoice }),
		[entries, defaultVoice, props.value]
	)

	// Báo dirty lên page (leave-guard) + xoá status "Đã lưu" cũ khi edit lại.
	useEffect(() => {
		props.onDirtyChange?.(isDirty)
		if (isDirty) setStatus(null)
	}, [isDirty, props.onDirtyChange])

	// Sync từ props CHỈ khi không dirty — section khác save không được clobber
	// edits đang dở của section này.
	useEffect(() => {
		if (isDirty) return
		setEntries(props.value.entries)
		setDefaultVoice(props.value.defaultVoice)
	}, [props.value, isDirty])

	const problems = entries
		.map((entry, index) => entryProblem(entry, index))
		.filter((p): p is string => p !== null)

	const existingIds = useMemo(() => new Set(entries.map((e) => e.id.trim())), [entries])

	const update = (index: number, patch: Partial<VoiceEntryData>) => {
		// Đổi voice id của giọng đang là default → dõi defaultVoice theo id mới
		// (default trỏ id cũ sẽ mất badge và materialize sai giọng).
		if (patch.id !== undefined && entries[index]?.id.trim() === defaultVoice.trim()) {
			setDefaultVoice(patch.id)
		}
		setEntries((prev) => prev.map((e, i) => (i === index ? { ...e, ...patch } : e)))
	}

	const reset = () => {
		setEntries(props.value.entries)
		setDefaultVoice(props.value.defaultVoice)
		setStatus(null)
	}

	const save = async () => {
		if (problems.length > 0 || saving || !isDirty) return
		setSaving(true)
		setStatus(null)
		try {
			const cleaned = entries.map((e) => ({ name: e.name.trim(), id: e.id.trim() }))
			const next = await putGlobalConfig({ voices: { entries: cleaned, defaultVoice: defaultVoice.trim() } })
			// Set local từ response trước khi parent set — dirty về false đúng
			// giá trị đã PUT.
			setEntries(next.voices.entries)
			setDefaultVoice(next.voices.defaultVoice)
			props.onSaved(next)
			setStatus({ kind: 'success', message: 'Đã lưu — project mới materialize giọng này.' })
		} catch (error) {
			setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
		} finally {
			setSaving(false)
		}
	}

	return (
		<SectionCard
			icon="solar:soundwave-linear"
			title="Voices (Piper)"
			badge={`${entries.length} voice`}
			note="Giọng curated cho picker. Model tự tải về máy lần đầu synth (pipertts tự quản, OS cache) — tra cứu chỉ đọc catalog metadata."
			footer={
				<>
					<FooterStatus
						status={status ?? (problems.length > 0 ? { kind: 'error', message: problems[0] } : null)}
						hint="Giọng có badge = default mà project mới materialize; project cũ đổi trên panel Project Config."
					/>
					<div className="flex shrink-0 items-center gap-2">
						{isDirty && (
							<Button variant="secondary" onClick={reset} disabled={saving}>
								Hoàn tác
							</Button>
						)}
						<Button onClick={() => void save()} disabled={saving || problems.length > 0 || !isDirty}>
							{saving ? 'Đang lưu…' : 'Lưu thay đổi'}
						</Button>
					</div>
				</>
			}
		>
			{entries.length === 0 && (
				<p className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 px-4 py-6 text-center text-[12px] text-slate-500">
					Chưa có giọng nào — nhập tay voice id hoặc tra cứu catalog PiperHub.
				</p>
			)}
			{entries.map((entry, index) => {
				const trimmedId = entry.id.trim()
				const isDefault = trimmedId.length > 0 && trimmedId === defaultVoice.trim()
				return (
					// 1 dòng duy nhất, mọi control cùng trục items-center — không bọc hộp
					// (input đã có border riêng, hộp ngoài là trùng lớp). Badge/button
					// cột cố định để 2 ô input thẳng hàng giữa các row.
					<div key={index} className="flex items-center gap-2">
						<Input
							value={entry.name}
							onChange={(e) => update(index, { name: e.target.value })}
							placeholder="Tên giọng (hiển thị trong picker)"
							title="Tên hiển thị trong picker"
							className="min-w-0 flex-1"
						/>
						<Input
							value={entry.id}
							onChange={(e) => update(index, { id: e.target.value })}
							placeholder="hub:voice-id (Piper)"
							title="Voice id Piper: hub:<slug>, id rhasspy, hoặc đường dẫn .onnx"
							className={`min-w-0 flex-[2] ${MONO_FIELD}`}
						/>
						{/* Default: badge trên row đang là default, nút cho row còn lại
								(state local — Lưu thay đổi mới ghi xuống) */}
						<div className="flex w-[120px] shrink-0 justify-center">
							{isDefault ? (
								<span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[12px] font-medium text-indigo-700">
									mặc định
								</span>
							) : (
								<Button
									variant="secondary"
									size="sm"
									className="whitespace-nowrap"
									disabled={trimmedId.length === 0 || saving}
									title={trimmedId.length === 0 ? 'Nhập voice id trước' : 'Project mới sẽ materialize giọng này'}
									onClick={() => setDefaultVoice(trimmedId)}
								>
									Đặt làm mặc định
								</Button>
							)}
						</div>
						<Button
							variant="ghost"
							size="icon"
							aria-label="Xoá giọng"
							title="Xoá giọng này"
							className="shrink-0 rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"
							onClick={() => {
								setEntries((prev) => prev.filter((_, i) => i !== index))
								if (isDefault) setDefaultVoice('')
							}}
						>
							<Icon icon="solar:trash-bin-trash-linear" size={15} />
						</Button>
					</div>
				)
			})}
			<div className="grid grid-cols-2 gap-3">
				<AddCard label="Thêm giọng" onClick={() => setEntries((prev) => [...prev, { name: '', id: '' }])} />
				<AddCard
					icon={<Icon icon="solar:magnifer-linear" size={16} />}
					label="Tra cứu catalog PiperHub…"
					onClick={() => setCatalogOpen(true)}
				/>
			</div>

			{catalogOpen && (
				<CatalogModal
					onClose={() => setCatalogOpen(false)}
					existingIds={existingIds}
					onAdd={(item) => setEntries((prev) => [...prev, { name: item.name, id: item.id }])}
				/>
			)}
		</SectionCard>
	)
}
