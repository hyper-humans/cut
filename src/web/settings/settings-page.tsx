// Trang /settings — quản lý Global config (4 section: LLM providers, ASR
// providers, voices, subtitles style). GET /api/config lúc mở; mỗi section edit
// local + PUT riêng partial section của nó; save xong parent set config mới
// (response full merged) → sections sync lại qua props. Global config chỉ là
// default template — đổi không đụng project đã tồn tại (ticket 05).
//
// Leave-guard: page gom cờ dirty của 3 section (mỗi section tự báo qua
// onDirtyChange). Có edit chưa lưu → useBlocker chặn điều hướng nội bộ
// (dialog xác nhận) + enableBeforeUnload chặn đóng/refresh tab. useBlocker
// là hook router — page khác vẫn router-free, riêng trang này giữ guard tại
// đây vì dirty state sống trong các section con.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useBlocker } from '@tanstack/react-router'

import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'
import { getGlobalConfig, type GlobalConfigData } from './api-client'
import { AsrProvidersSection } from './asr-providers-section'
import { LlmProvidersSection } from './llm-providers-section'
import { StatusBanner } from './settings-ui'
import { SubtitlesStyleSection } from './subtitles-style-section'
import { VoicesSection } from './voices-section'

// Nhãn section hiển thị trong dialog guard.
const DIRTY_LABELS = { llm: 'LLM Providers', asr: 'ASR', voices: 'Voices', style: 'Subtitles style' } as const

export function SettingsPage() {
	const [config, setConfig] = useState<GlobalConfigData | null>(null)
	const [loadError, setLoadError] = useState<string | null>(null)
	const [dirtyFlags, setDirtyFlags] = useState({ llm: false, asr: false, voices: false, style: false })
	const anyDirty = Object.values(dirtyFlags).some(Boolean)
	// Ref cho shouldBlockFn/enableBeforeUnload — callback của blocker đọc giá trị
	// mới nhất mà không cần re-register.
	const anyDirtyRef = useRef(false)
	useEffect(() => {
		anyDirtyRef.current = anyDirty
	}, [anyDirty])

	const load = useCallback(() => {
		setLoadError(null)
		getGlobalConfig()
			.then(setConfig)
			.catch((error) => setLoadError(error instanceof Error ? error.message : String(error)))
	}, [])
	useEffect(() => {
		load()
	}, [load])

	// Callback ổn định từng section — setDirtyFlags identity-check để tránh
	// re-render thừa khi dirty không đổi.
	const onLlmDirty = useCallback((dirty: boolean) => {
		setDirtyFlags((prev) => (prev.llm === dirty ? prev : { ...prev, llm: dirty }))
	}, [])
	const onAsrDirty = useCallback((dirty: boolean) => {
		setDirtyFlags((prev) => (prev.asr === dirty ? prev : { ...prev, asr: dirty }))
	}, [])
	const onVoicesDirty = useCallback((dirty: boolean) => {
		setDirtyFlags((prev) => (prev.voices === dirty ? prev : { ...prev, voices: dirty }))
	}, [])
	const onStyleDirty = useCallback((dirty: boolean) => {
		setDirtyFlags((prev) => (prev.style === dirty ? prev : { ...prev, style: dirty }))
	}, [])

	// Blocker điều hướng nội bộ + beforeunload (đóng/refresh tab) khi dirty.
	const blocker = useBlocker({
		shouldBlockFn: () => anyDirtyRef.current,
		enableBeforeUnload: () => anyDirtyRef.current,
		withResolver: true
	})

	if (loadError) {
		return (
			<div className="mx-auto max-w-3xl space-y-4 px-6 py-8">
				<StatusBanner kind="error" message={loadError} />
				<div>
					<Button variant="secondary" onClick={load}>
						Thử lại
					</Button>
				</div>
			</div>
		)
	}
	if (!config) {
		return (
			<div className="flex h-full items-center justify-center text-sm text-slate-500">Đang tải global config…</div>
		)
	}

	const dirtyNames = (Object.keys(dirtyFlags) as Array<keyof typeof dirtyFlags>)
		.filter((key) => dirtyFlags[key])
		.map((key) => DIRTY_LABELS[key])
		.join(', ')

	return (
		<>
			<div className="thin-scroll h-full overflow-y-auto">
				<div className="mx-auto max-w-3xl space-y-6 px-6 py-8">
					<header className="border-b border-slate-200 pb-5">
						<h1 className="text-lg font-bold tracking-tight text-slate-900">Cài đặt</h1>
						<p className="mt-1 text-[13px] text-slate-500">
							Global config — default template cho project tạo mới; API keys giữ global-only, resolve lúc stage chạy.
						</p>
					</header>
					<LlmProvidersSection value={config.llmProviders} onSaved={setConfig} onDirtyChange={onLlmDirty} />
					<AsrProvidersSection value={config.asrProviders} onSaved={setConfig} onDirtyChange={onAsrDirty} />
					<VoicesSection value={config.voices} onSaved={setConfig} onDirtyChange={onVoicesDirty} />
					<SubtitlesStyleSection value={config.subtitles.style} onSaved={setConfig} onDirtyChange={onStyleDirty} />
				</div>
			</div>
			{blocker.status === 'blocked' && (
				<Modal
					ariaLabel="Thay đổi chưa lưu"
					title="Thay đổi chưa lưu?"
					onClose={blocker.reset}
					footer={
						<>
							<Button variant="secondary" onClick={blocker.reset}>
								Ở lại trang
							</Button>
							<Button variant="danger" onClick={blocker.proceed}>
								Rời trang
							</Button>
						</>
					}
				>
					<p className="text-[13px] leading-relaxed text-slate-600">
						Các phần <span className="font-semibold text-slate-900">{dirtyNames}</span> có thay đổi chưa lưu. Rời
						trang sẽ mất những thay đổi này.
					</p>
				</Modal>
			)}
		</>
	)
}
