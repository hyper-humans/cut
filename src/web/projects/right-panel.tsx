// RightPanel phải của detail page (ticket pipeline-ui 06 — như reference qua
// prototype variant A): Quick Preview hero (Sub/Dub switcher + play modal —
// không seek v1), Deliverables list (trạng thái suy từ stage status + config
// outputs), Project Config (structured + { } Raw; outputs toggles + lựa chọn
// provider/model/ASR/voice sửa được — PATCH config → engine evaluate lại, UI
// phản ánh qua SSE).
import { useEffect, useState } from 'react'

import type { PipelineDetail, ProjectConfig, ProjectConfigPatch } from './api-client'
import { patchProjectConfig } from './api-client'
import { Modal } from '../components/ui/modal'
import { Select } from '../components/ui/select'
import { formatDuration } from '../shared/format'
import { getGlobalConfig, type GlobalConfigData } from '../shared/global-config'

// URL bytes qua /media (conventions: <img>/<video> load trực tiếp, không treaty)
const mediaUrl = (projectId: string, file: string) => `/media/projects/${projectId}/${file}`

type HeroKind = 'sub' | 'dub'

export function RightPanel(props: {
	projectId: string
	snapshot: PipelineDetail
	config: ProjectConfig | null
	metadataDuration: number | null
	// Đang chuyển project — snapshot còn là của project trước (page giữ DOM để
	// không nháy): đè mờ + treo tương tác tới khi snapshot mới về
	dimmed?: boolean
	onNotify: (message: string) => void
	onConfigChanged: () => void
}) {
	const [hero, setHero] = useState<HeroKind>('sub')
	const [playing, setPlaying] = useState<string | null>(null)
	const [rawConfig, setRawConfig] = useState(false)
	const [patching, setPatching] = useState(false)
	// Global config — nguồn options cho selects (entries LLM/ASR + voices).
	// Reload sau mỗi PATCH (options có thể vừa đổi trên /settings).
	const [globalConfig, setGlobalConfig] = useState<GlobalConfigData | null>(null)

	useEffect(() => {
		let cancelled = false
		getGlobalConfig()
			.then((data) => {
				if (!cancelled) setGlobalConfig(data)
			})
			.catch(() => {
				// Global config load hỏng — selects ẩn option (hiển thị giá trị hiện
				// tại thôi); không chặn phần còn lại của panel
			})
		return () => {
			cancelled = true
		}
	}, [props.config])

	const stageDone = (stageId: string) => props.snapshot.stages.find((s) => s.stageId === stageId)?.status === 'done'
	const outputs = props.config?.outputs ?? { subtitles: true, dub: true }

	// models của provider entry hiện tại — tra global theo providerName (resolved
	// provider chỉ mang 1 model đã chọn, không đủ làm options)
	const providerEntryModels: string[] = (() => {
		const name = props.config?.providerName
		if (!globalConfig || !name) return []
		return globalConfig.llmProviders.entries.find((e) => e.name === name)?.models ?? []
	})()

	// Deliverables: tên file cố định trên disk — trạng thái suy từ stage
	// (mux_sub → sub.mp4, mux_dub → dub.mp4, build_subtitles → vi.srt) + config
	// outputs (tắt → skipped, kèm note)
	const deliverables = [
		{
			name: 'sub.mp4',
			label: 'Video phụ đề',
			video: true,
			skipped: outputs.subtitles === false,
			ready: stageDone('mux_sub'),
			skipNote: 'Đã tắt theo config (outputs.subtitles)'
		},
		{
			name: 'dub.mp4',
			label: 'Video lồng tiếng',
			video: true,
			skipped: outputs.dub === false,
			ready: stageDone('mux_dub'),
			skipNote: 'Đã tắt theo config (outputs.dub)'
		},
		{
			name: 'vi.srt',
			label: 'Phụ đề SRT',
			video: false,
			skipped: outputs.subtitles === false,
			ready: stageDone('build_subtitles'),
			skipNote: 'Đã tắt theo config (outputs.subtitles)'
		}
	]

	const heroFile = hero === 'dub' ? 'dub.mp4' : 'sub.mp4'
	const heroDeliverable = deliverables.find((d) => d.name === heroFile)!
	const heroPlayable = heroDeliverable.ready && !heroDeliverable.skipped
	const heroMsg = heroDeliverable.skipped
		? 'Đã tắt theo config'
		: props.snapshot.active
			? `Đang ở ${props.snapshot.stages.find((s) => s.status === 'running')?.stageId ?? 'pipeline'} — output chưa tạo`
			: 'Video output chưa tạo'

	const handleToggleOutput = async (key: 'subtitles' | 'dub') => {
		await handlePatch({ outputs: { [key]: !outputs[key] } }, `outputs.${key} → ${!outputs[key]}`)
	}

	// Patch chung — 1 PATCH per thay đổi; thành công → notify + reload config
	// (selects phản ánh từ props.config mới); lỗi → notify message của server
	// (providerName/modelName lạ → 400 tường minh).
	const handlePatch = async (patch: ProjectConfigPatch, description: string) => {
		if (patching) return
		setPatching(true)
		const result = await patchProjectConfig(props.projectId, patch)
		setPatching(false)
		if (result.ok) {
			props.onNotify(`${description} — engine evaluate lại đồ thị (SSE phản ánh trên DAG).`)
			props.onConfigChanged()
		} else {
			props.onNotify(result.message)
		}
	}

	const readyCount = deliverables.filter((d) => d.ready && !d.skipped).length
	const eligibleCount = deliverables.filter((d) => !d.skipped).length

	return (
		<aside
			className={`thin-scroll flex h-full w-[348px] shrink-0 flex-col overflow-y-auto border-l border-slate-200 bg-white transition-opacity duration-150 ${
				props.dimmed ? 'pointer-events-none opacity-50' : ''
			}`}
		>
			{/* 1. Quick Preview hero */}
			<section className="border-b border-slate-100 p-3.5">
				<div className="mb-2 flex items-center justify-between gap-2">
					<h2 className="text-xs font-semibold text-slate-800">Quick Preview</h2>
					<div className="flex items-center gap-1 font-mono text-[12px]">
						{(['sub', 'dub'] as HeroKind[]).map((kind) => (
							<button
								key={kind}
								type="button"
								aria-pressed={hero === kind}
								onClick={() => setHero(kind)}
								className={`rounded-md px-2 py-0.5 font-medium transition ${
									hero === kind ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
								}`}
							>
								{kind === 'dub' ? 'Dub' : 'Sub'}
							</button>
						))}
					</div>
				</div>
				<div className="relative aspect-video w-full overflow-hidden rounded-xl border border-slate-200 bg-slate-900">
					<img
						src={mediaUrl(props.projectId, 'thumbnail.jpg')}
						alt=""
						className={`h-full w-full object-cover ${heroPlayable ? '' : 'opacity-60'}`}
						onError={(event) => {
							// thumbnail chưa có (create fail-safe) — ẩn thay vì icon gãy
							event.currentTarget.style.display = 'none'
						}}
					/>
					{heroPlayable ? (
						<button
							type="button"
							onClick={() => setPlaying(heroFile)}
							className="group absolute inset-0 flex flex-col items-center justify-center bg-black/25 transition hover:bg-black/35"
						>
							<span className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-sm text-slate-900 shadow-lg transition group-hover:scale-105">
								▶
							</span>
							<span className="mt-1.5 rounded bg-black/70 px-2 py-0.5 font-mono text-[12px] text-white">{heroFile}</span>
						</button>
					) : (
						<div className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center">
							<span className="rounded-full bg-black/65 px-2.5 py-1 text-[12px] font-medium text-white">{heroMsg}</span>
						</div>
					)}
				</div>
			</section>

			{/* 2. Deliverables */}
			<section className="border-b border-slate-100 p-3.5">
				<div className="mb-2 flex items-baseline justify-between gap-2">
					<h2 className="text-xs font-semibold text-slate-800">Deliverables</h2>
					<span className="text-[12px] text-slate-400">Tên file trên disk giữ nguyên</span>
				</div>
				<p className="mb-2.5 text-[12px] text-slate-500">
					Sẵn sàng{' '}
					<strong className="font-mono text-slate-800">
						{readyCount}/{eligibleCount}
					</strong>{' '}
					sản phẩm
				</p>
				<ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
					{deliverables.map((d) => (
						<li key={d.name} className={`flex items-center justify-between gap-2 px-2.5 py-2 ${d.skipped ? 'bg-slate-50/70 opacity-65' : ''}`}>
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5">
									<span className={`text-[12px] ${d.ready ? 'text-indigo-600' : 'text-slate-400'}`}>{d.video ? '▶' : '≡'}</span>
									<span className={`truncate text-xs font-medium ${d.ready ? 'text-slate-900' : 'text-slate-500'}`}>
										{d.label}
									</span>
								</div>
								<div className="mt-0.5 flex items-center gap-1.5 pl-4 font-mono text-[12px] text-slate-400">
									<span className="truncate">{d.name}</span>
								</div>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								{d.ready && !d.skipped && d.video && (
									<button
										type="button"
										onClick={() => setPlaying(d.name)}
										className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[12px] font-medium text-slate-700 transition hover:border-indigo-300 hover:text-indigo-700"
									>
										Xem
									</button>
								)}
								{d.ready && !d.skipped && (
									<a
										href={mediaUrl(props.projectId, d.name)}
										download={d.name}
										title={`Tải ${d.name}`}
										className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[12px] font-medium text-slate-600 transition hover:border-indigo-300 hover:text-indigo-700"
									>
										↓
									</a>
								)}
								{d.skipped && (
									<span title={d.skipNote} className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[12px] font-medium text-slate-500">
										skipped
									</span>
								)}
								{!d.ready && !d.skipped && (
									<span className="rounded-full border border-dashed border-slate-300 bg-slate-50 px-2 py-0.5 text-[12px] text-slate-400">
										chưa tạo
									</span>
								)}
							</div>
						</li>
					))}
				</ul>
			</section>

			{/* 3. Project Config */}
			{props.config && (
				<section className="p-3.5">
					<div className="mb-2.5 flex items-center justify-between gap-2">
						<h2 className="text-xs font-semibold text-slate-800">Project Config</h2>
						<button
							type="button"
							onClick={() => setRawConfig((v) => !v)}
							className="rounded-md border border-slate-200 bg-white px-2 py-0.5 font-mono text-[12px] font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
						>
							{'{ } Raw'}
						</button>
					</div>
					{!rawConfig ? (
						<div className="space-y-2.5 text-xs">
							<ConfigRow label="Ngôn ngữ" value={`${props.config.sourceLanguage} → ${props.config.targetLanguage}`} />
							{/* Lựa chọn provider/model/ASR/voice — PATCH ngay khi đổi (provider
								đổi kèm reset modelName null → resolve defaultModel/models[0]) */}
							<ConfigSelectRow
								label="LLM provider"
								value={props.config.providerName ?? ''}
								options={(globalConfig?.llmProviders.entries ?? []).map((e) => ({ value: e.name, label: e.name }))}
								currentLabel={props.config.provider ? `${props.config.providerName} · ${props.config.provider.model}` : (props.config.providerName ?? '—')}
								disabled={patching}
								onChange={(value) =>
									void handlePatch(
										{ providerName: value === '' ? null : value, modelName: null },
										value === '' ? 'providerName → null (default)' : `providerName → ${value} (modelName reset default)`
									)
								}
							/>
							<ConfigSelectRow
								label="Model"
								value={props.config.modelName ?? ''}
								options={providerEntryModels.map((m) => ({ value: m, label: m }))}
								currentLabel={props.config.provider?.model ?? props.config.modelName ?? '— (model đầu của entry)'}
								disabled={patching}
								onChange={(value) => void handlePatch({ modelName: value === '' ? null : value }, value === '' ? 'modelName → null (default)' : `modelName → ${value}`)}
							/>
							<ConfigSelectRow
								label="ASR provider"
								value={props.config.asrProviderName ?? ''}
								options={(globalConfig?.asrProviders.entries ?? []).map((e) => ({ value: e.name, label: `${e.name} (${e.kind})` }))}
								currentLabel={props.config.asrProviderName ?? '— (default)'}
								disabled={patching}
								onChange={(value) => void handlePatch({ asrProviderName: value === '' ? null : value }, value === '' ? 'asrProviderName → null (default)' : `asrProviderName → ${value}`)}
							/>
							<ConfigSelectRow
								label="Giọng dub"
								value={props.config.voice}
								options={(globalConfig?.voices.entries ?? []).map((v) => ({ value: v.id, label: v.name }))}
								currentLabel={props.config.voice}
								disabled={patching}
								onChange={(value) => void handlePatch({ voice: value === '' ? null : value }, `voice → ${value === '' ? 'null (default)' : value}`)}
							/>
							{props.config.stylePrompt && <ConfigRow label="stylePrompt" value={props.config.stylePrompt} />}
							<ConfigRow label="Volumes" value={`vocal ${props.config.volumeVocal} · bg ${props.config.backgroundVolume}`} />
							<div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
								<span className="text-slate-500">Outputs</span>
								<div className="flex items-center gap-1.5">
									{(['subtitles', 'dub'] as const).map((key) => (
										<button
											key={key}
											type="button"
											disabled={patching}
											onClick={() => handleToggleOutput(key)}
											className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px] font-medium transition ${
												outputs[key]
													? 'border-indigo-300 bg-indigo-50 text-indigo-700'
													: 'border-slate-200 bg-slate-50 text-slate-400'
											}`}
										>
											{outputs[key] ? '✓' : '○'} {key}
										</button>
									))}
								</div>
							</div>
							<p className="text-[12px] text-slate-400">
								Provider/model/ASR/voice + outputs sửa được — PATCH → engine evaluate lại (SSE phản ánh trên DAG).
							</p>
						</div>
					) : (
						<pre className="thin-scroll max-h-64 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900 p-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-slate-300">
							{JSON.stringify(props.config, null, 2)}
						</pre>
					)}
				</section>
			)}

			{/* Play modal — không seek v1 (media.ts chưa Range — map: out of scope) */}
			{playing && (
				<Modal ariaLabel={`Xem ${playing}`} title={playing} onClose={() => setPlaying(null)} className="max-w-3xl">
					<video controls autoPlay src={mediaUrl(props.projectId, playing)} className="aspect-video w-full rounded-lg bg-black" />
					<p className="mt-3 border-t border-slate-200 pt-3 text-[12px] text-slate-500">
						{props.metadataDuration != null && (
							<span className="mr-3 font-mono">Thời lượng: {formatDuration(props.metadataDuration)}</span>
						)}
						Phát đơn giản — <span className="font-medium">không seek v1</span> (HTTP Range cho /media để sau).
					</p>
				</Modal>
			)}
		</aside>
	)
}

function ConfigRow(props: { label: string; value: string }) {
	return (
		<div className="flex items-center justify-between gap-2">
			<span className="shrink-0 whitespace-nowrap text-slate-500">{props.label}</span>
			<span className="min-w-0 truncate text-right font-mono text-[12px] text-slate-800" title={props.value}>
				{props.value}
			</span>
		</div>
	)
}

// Row select sửa-nhanh: label trái + select phải (primitive ui/select — compact
// mono cho giá trị kỹ thuật). Khi giá trị hiện tại không nằm trong options
// (entry bị xoá khỏi global / legacy) — option disabled hiển thị giá trị thật
// thay vì im lặng nhảy về option đầu.
function ConfigSelectRow(props: {
	label: string
	value: string
	options: ReadonlyArray<{ value: string; label: string }>
	currentLabel: string
	disabled: boolean
	onChange: (value: string) => void
}) {
	const known = props.options.some((o) => o.value === props.value)
	return (
		<div className="flex items-center justify-between gap-2">
			<span className="shrink-0 whitespace-nowrap text-slate-500">{props.label}</span>
			<Select
				value={props.value}
				disabled={props.disabled}
				onChange={(event) => props.onChange(event.target.value)}
				className="min-w-0 max-w-[200px] py-1 font-mono text-[12px]"
			>
				{!known && <option value={props.value}>{props.currentLabel}</option>}
				<option value="">— default —</option>
				{props.options.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</Select>
		</div>
	)
}
