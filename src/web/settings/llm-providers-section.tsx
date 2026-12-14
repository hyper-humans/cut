// Section LLM Providers của Settings — list entry {name, baseUrl, apiKey,
// models[], concurrency}. Default provider = badge "mặc định" trên entry đó +
// nút "Đặt làm mặc định" cho entry còn lại (không select zone; defaultModel
// reset null khi đổi default → model đầu của entry mới). Edit local state,
// Save → PUT {llmProviders} (deep-merge thay entries array wholesale). Save
// chỉ bật khi có edit; Hoàn tác để revert. Đổi global chỉ là default template
// — project đã tồn tại không đụng (ticket 05).
import { useEffect, useMemo, useState } from 'react'

import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { putGlobalConfig, type GlobalConfigData, type LlmProviderEntry } from './api-client'
import { AddCard, EntryCard, Field, FooterStatus, SectionCard, SecretInput } from './settings-ui'

function newEntry(): LlmProviderEntry {
	return { name: '', baseUrl: '', apiKey: '', models: [''], concurrency: 2 }
}

// Validate client-side — mirror schema backend (name/baseUrl/models ≥1,
// concurrency ≥1); entry sai → Save disable + footer hiện entry lỗi đầu tiên.
function entryProblem(entry: LlmProviderEntry, index: number): string | null {
	if (entry.name.trim().length === 0) return `Entry ${index + 1}: thiếu name`
	if (entry.baseUrl.trim().length === 0) return `Entry ${index + 1}: thiếu base_url`
	const models = entry.models.map((m) => m.trim()).filter(Boolean)
	if (models.length === 0) return `Entry "${entry.name || index + 1}": cần ít nhất 1 model`
	if (!Number.isInteger(entry.concurrency) || entry.concurrency < 1) return `Entry "${entry.name}": concurrency phải là integer ≥ 1`
	return null
}

// leading-5 khớp line-height text-sm — input mono cùng chiều cao input thường cạnh nó.
const MONO_FIELD = 'font-mono text-[12px] leading-5'

export function LlmProvidersSection(props: {
	value: GlobalConfigData['llmProviders']
	onSaved: (next: GlobalConfigData) => void
	onDirtyChange?: (dirty: boolean) => void
}) {
	const [entries, setEntries] = useState<LlmProviderEntry[]>(props.value.entries)
	const [defaultName, setDefaultName] = useState<string | null>(props.value.defaultName)
	const [defaultModel, setDefaultModel] = useState<string | null>(props.value.defaultModel)
	const [saving, setSaving] = useState(false)
	const [status, setStatus] = useState<{ kind: 'error' | 'success'; message: string } | null>(null)

	// Dirty = local khác lần save cuối (props.value) — JSON compare 2 vế cùng
	// shape nên key order khớp. Save disable khi clean: không có gì để PUT.
	const isDirty = useMemo(
		() =>
			JSON.stringify({ entries, defaultName, defaultModel }) !==
			JSON.stringify({
				entries: props.value.entries,
				defaultName: props.value.defaultName,
				defaultModel: props.value.defaultModel
			}),
		[entries, defaultName, defaultModel, props.value]
	)

	// Báo dirty lên page (leave-guard) + xoá status "Đã lưu" cũ khi bắt đầu edit lại.
	useEffect(() => {
		props.onDirtyChange?.(isDirty)
		if (isDirty) setStatus(null)
	}, [isDirty, props.onDirtyChange])

	// Sync từ props CHỈ khi không dirty — parent set config mới khi section
	// khác save không được clobber edits đang dở của section này.
	useEffect(() => {
		if (isDirty) return
		setEntries(props.value.entries)
		setDefaultName(props.value.defaultName)
		setDefaultModel(props.value.defaultModel)
	}, [props.value, isDirty])

	const problems = useMemo(
		() => entries.map((entry, index) => entryProblem(entry, index)).filter((p): p is string => p !== null),
		[entries]
	)

	const update = (index: number, patch: Partial<LlmProviderEntry>) => {
		// Rename entry đang là default → dõi defaultName theo tên mới, nếu không
		// default trỏ tên cũ không còn tồn tại (select rơi về "— không default —",
		// save bị backend từ chối).
		if (patch.name !== undefined && entries[index]?.name === defaultName) {
			setDefaultName(patch.name)
		}
		setEntries((prev) => prev.map((e, i) => (i === index ? { ...e, ...patch } : e)))
	}

	const reset = () => {
		setEntries(props.value.entries)
		setDefaultName(props.value.defaultName)
		setDefaultModel(props.value.defaultModel)
		setStatus(null)
	}

	const save = async () => {
		if (problems.length > 0 || saving || !isDirty) return
		setSaving(true)
		setStatus(null)
		try {
			const cleaned: LlmProviderEntry[] = entries.map((e) => ({
				name: e.name.trim(),
				baseUrl: e.baseUrl.trim(),
				apiKey: e.apiKey,
				models: e.models.map((m) => m.trim()).filter(Boolean),
				concurrency: e.concurrency
			}))
			const next = await putGlobalConfig({
				llmProviders: { entries: cleaned, defaultName, defaultModel }
			})
			// Set local từ response TRƯỚC khi parent set — state khớp lần save
			// cuối ngay lập tức (dirty về false đúng giá trị đã PUT).
			setEntries(next.llmProviders.entries)
			setDefaultName(next.llmProviders.defaultName)
			setDefaultModel(next.llmProviders.defaultModel)
			props.onSaved(next)
			setStatus({ kind: 'success', message: 'Đã lưu — project mới nhận defaults này, project cũ giữ nguyên.' })
		} catch (error) {
			setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
		} finally {
			setSaving(false)
		}
	}

	return (
		<SectionCard
			icon="solar:cpu-bolt-linear"
			title="LLM Providers"
			badge={`${entries.length} entry`}
			note="1 entry = 1 base_url + N models cùng account. Project tạo mới lấy default; key giữ global-only — không materialize xuống project."
			footer={
				<>
					<FooterStatus
						status={status ?? (problems.length > 0 ? { kind: 'error', message: problems[0] } : null)}
						hint="Mỗi LLM call của pipeline đi qua entry default (hoặc entry project chọn)."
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
					Chưa có provider nào — thêm entry để pipeline dịch được.
				</p>
			)}
			{entries.map((entry, index) => {
				const isDefault = entry.name.length > 0 && entry.name === defaultName
				return (
					<EntryCard
						key={index}
						onRemove={() => {
							setEntries((prev) => prev.filter((_, i) => i !== index))
							if (defaultName === entry.name) {
								setDefaultName(null)
								setDefaultModel(null)
							}
						}}
						defaultSlot={
							// Default = badge trên entry đang là default, nút cho entry còn
							// lại (state local — Lưu thay đổi mới ghi xuống). Đổi default
							// reset defaultModel → model đầu của entry mới.
							isDefault ? (
								<span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[12px] font-medium text-indigo-700">
									mặc định
								</span>
							) : (
								<Button
									variant="secondary"
									size="sm"
									disabled={entry.name.trim().length === 0 || saving}
									title={entry.name.trim().length === 0 ? 'Nhập name trước' : 'Project mới sẽ dùng entry này'}
									onClick={() => {
										setDefaultName(entry.name)
										setDefaultModel(null)
									}}
								>
									Đặt làm mặc định
								</Button>
							)
						}
					>
					<Field label="name" className="col-span-4">
						<Input value={entry.name} onChange={(e) => update(index, { name: e.target.value })} placeholder="openrouter" />
					</Field>
					<Field label="base_url" className="col-span-8">
						<Input value={entry.baseUrl} onChange={(e) => update(index, { baseUrl: e.target.value })} placeholder="https://openrouter.ai/api/v1" className={MONO_FIELD} />
					</Field>
					<Field label="api_key" className="col-span-8">
						<SecretInput value={entry.apiKey} onChange={(apiKey) => update(index, { apiKey })} placeholder="sk-… (rỗng cho local Ollama/vLLM)" />
					</Field>
					<Field label="concurrency" className="col-span-4">
						<Input
							type="number"
							min={1}
							value={entry.concurrency}
							onChange={(e) => update(index, { concurrency: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
						/>
					</Field>
					<Field label="models — 1 model mỗi dòng" className="col-span-12">
						<textarea
							rows={Math.max(2, entry.models.length)}
							value={entry.models.join('\n')}
							onChange={(e) => update(index, { models: e.target.value.split('\n') })}
							placeholder={'deepseek/deepseek-chat-v3.1\nqwen/qwen3-235b'}
							className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[12px] text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
						/>
					</Field>
					</EntryCard>
				)
			})}
			<AddCard label="Thêm provider" onClick={() => setEntries((prev) => [...prev, newEntry()])} />
		</SectionCard>
	)
}
