// Section ASR của Settings — đơn giản cho use case thực tế: chỉ có adapter
// DashScope (v1) nên UI là 3 field phẳng: API Key (mask + reveal), model ASR,
// gateway override. Dirty tracking như section LLM — Save chỉ bật khi có edit.
// Backend vẫn giữ shape asrProviders flexible (kind → adapter registry) — UI
// cập nhật entry đích trong nguyên danh sách (giữ nguyên entry khác nếu có),
// không xoá máy móc.
import { useEffect, useMemo, useState } from 'react'

import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { putGlobalConfig, type AsrProviderEntryData, type GlobalConfigData } from './api-client'
import { Field, FooterStatus, SectionCard, SecretInput } from './settings-ui'

// leading-5 khớp line-height text-sm — input mono cùng chiều cao input thường cạnh nó.
const MONO_FIELD = 'font-mono text-[12px] leading-5'

// Entry ASR đích mà section này quản: defaultName global → entry dashscope
// đầu tiên → entry đầu → tạo mới 'DashScope' (seed parity — fresh install
// chỉ cần dán key là transcribe chạy).
function targetNameOf(value: GlobalConfigData['asrProviders']): string {
	if (value.defaultName !== null && value.defaultName.length > 0) return value.defaultName
	return (
		value.entries.find((e) => e.kind === 'dashscope')?.name ??
		value.entries[0]?.name ??
		'DashScope'
	)
}

export function AsrProvidersSection(props: {
	value: GlobalConfigData['asrProviders']
	onSaved: (next: GlobalConfigData) => void
	onDirtyChange?: (dirty: boolean) => void
}) {
	const targetName = useMemo(() => targetNameOf(props.value), [props.value])
	const target = useMemo(
		() => props.value.entries.find((e) => e.name === targetName) ?? null,
		[props.value, targetName]
	)

	const [apiKey, setApiKey] = useState(target?.apiKey ?? '')
	const [model, setModel] = useState(
		target?.model ?? 'qwen-audio-3.1-asr-flash-filetrans'
	)
	const [gateway, setGateway] = useState(target?.gateway ?? '')
	const [saving, setSaving] = useState(false)
	const [status, setStatus] = useState<{ kind: 'error' | 'success'; message: string } | null>(null)

	// Dirty = local khác lần save cuối (entry đích trong props.value).
	const isDirty =
		apiKey !== (target?.apiKey ?? '') ||
		model !== (target?.model ?? 'qwen-audio-3.1-asr-flash-filetrans') ||
		gateway !== (target?.gateway ?? '')

	// Báo dirty lên page (leave-guard) + xoá status "Đã lưu" cũ khi edit lại.
	useEffect(() => {
		props.onDirtyChange?.(isDirty)
		if (isDirty) setStatus(null)
	}, [isDirty, props.onDirtyChange])

	// Sync từ props CHỈ khi không dirty — section khác save không được clobber
	// edits đang dở của section này.
	useEffect(() => {
		if (isDirty) return
		setApiKey(target?.apiKey ?? '')
		setModel(target?.model ?? 'qwen-audio-3.1-asr-flash-filetrans')
		setGateway(target?.gateway ?? '')
	}, [target, isDirty])

	const problem = model.trim().length === 0 ? 'Model ASR không được rỗng' : null

	const reset = () => {
		setApiKey(target?.apiKey ?? '')
		setModel(target?.model ?? 'qwen-audio-3.1-asr-flash-filetrans')
		setGateway(target?.gateway ?? '')
		setStatus(null)
	}

	const save = async () => {
		if (problem !== null || saving || !isDirty) return
		setSaving(true)
		setStatus(null)
		try {
			const updated: AsrProviderEntryData = {
				name: targetName,
				kind: 'dashscope',
				apiKey: apiKey,
				model: model.trim(),
				...(gateway.trim().length > 0 ? { gateway: gateway.trim() } : {})
			}
			// Giữ nguyên entry khác (nếu có) — chỉ thay entry đích; defaultName
			// trỏ đúng entry này để transcribe resolve được ngay
			const cleaned = props.value.entries.some((e) => e.name === targetName)
				? props.value.entries.map((e) => (e.name === targetName ? updated : e))
				: [...props.value.entries, updated]
			const next = await putGlobalConfig({ asrProviders: { entries: cleaned, defaultName: targetName } })
			// Set local từ response trước khi parent set — dirty về false đúng
			// giá trị đã PUT (gateway rỗng không nằm trong entry đã lưu).
			const savedEntry = next.asrProviders.entries.find((e) => e.name === targetName) ?? null
			setApiKey(savedEntry?.apiKey ?? '')
			setModel(savedEntry?.model ?? 'qwen-audio-3.1-asr-flash-filetrans')
			setGateway(savedEntry?.gateway ?? '')
			props.onSaved(next)
			setStatus({ kind: 'success', message: 'Đã lưu — transcribe dùng key này lúc stage chạy.' })
		} catch (error) {
			setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
		} finally {
			setSaving(false)
		}
	}

	return (
		<SectionCard
			icon="solar:microphone-linear"
			title="ASR — DashScope"
			note="API key cho stage transcribe (DashScope filetrans). Lưu xong project tạo mới sẽ dùng ngay; project cũ đổi trên panel Project Config."
			footer={
				<>
					<FooterStatus
						status={status ?? (problem !== null ? { kind: 'error', message: problem } : null)}
						hint={`Model ASR: ${model.trim() || '—'}`}
					/>
					<div className="flex shrink-0 items-center gap-2">
						{isDirty && (
							<Button variant="secondary" onClick={reset} disabled={saving}>
								Hoàn tác
							</Button>
						)}
						<Button onClick={() => void save()} disabled={saving || problem !== null || !isDirty}>
							{saving ? 'Đang lưu…' : 'Lưu thay đổi'}
						</Button>
					</div>
				</>
			}
		>
			<Field label="DashScope API Key">
				<SecretInput value={apiKey} onChange={setApiKey} placeholder="sk-…" />
			</Field>
			<div className="grid grid-cols-2 gap-3">
				<Field label="model ASR">
					<Input
						value={model}
						onChange={(e) => setModel(e.target.value)}
						placeholder="qwen-audio-3.1-asr-flash-filetrans"
						className={MONO_FIELD}
					/>
				</Field>
				<Field label="gateway (override)" hint="Để trống = quốc tế. Key CN: dashscope.aliyuncs.com">
					<Input
						value={gateway}
						onChange={(e) => setGateway(e.target.value)}
						placeholder="https://dashscope-intl.aliyuncs.com"
						className={MONO_FIELD}
					/>
				</Field>
			</div>
		</SectionCard>
	)
}
