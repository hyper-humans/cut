// Chi tiết STAGE node đang chọn (ticket pipeline-ui 05): tiến độ/phase +
// progress, nội dung dạng tabs Logs | Artifacts (Logs đứng trước + mặc định,
// nút copy log ở góc panel) — artifact in/out là LIST ROW kiểu file explorer
// (không chip/badge; mirror tĩnh pipeline-graph.ts; hàng có file trên disk
// click được → preview modal + tải qua /media — bytes trực tiếp, exception
// Eden như <video> right-panel) và log panel tail SSE (autoscroll trừ khi
// user đã kéo lên đọc), Error log (GET stages/:stageId/error — envelope
// ticket backend 02) + nút Re-run.
import { useEffect, useMemo, useRef, useState } from 'react'

import { getStageError, type PipelineStage, type StageErrorFile } from './api-client'
import { resolveArtifactName, stageMeta } from './pipeline-graph'
import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'

// URL bytes qua /media (conventions: <img>/<video> load trực tiếp, không treaty)
const mediaUrl = (projectId: string, file: string) => `/media/projects/${projectId}/${file}`

const STATUS_LABEL: Record<string, string> = {
	done: 'Done',
	running: 'Running',
	failed: 'Failed',
	stopped: 'Stopped',
	pending: 'Pending',
	skipped: 'Skipped'
}

// Palette chuẩn dùng chung với DAG + badge (running XANH DƯƠNG, done XANH LÁ,
// failed ĐỎ, stopped amber, pending/skipped xám)
const STATUS_CHIP: Record<string, string> = {
	done: 'border-emerald-300 bg-emerald-50 text-emerald-700',
	running: 'border-blue-600 bg-blue-600 text-white',
	failed: 'border-red-300 bg-red-50 text-red-700',
	stopped: 'border-amber-300 bg-amber-50 text-amber-700',
	pending: 'border-slate-300 bg-white text-slate-600',
	skipped: 'border-slate-200 bg-slate-50 text-slate-400'
}

export function StageDetailCard(props: {
	projectId: string
	stage: PipelineStage
	progress: number
	logs: string[]
	// Tên thật artifact input trên disk (REST /pipeline) — thay placeholder glob
	// 'input.<ext>' của demux; null khi file chưa có (đang upload)
	inputFile: string | null
	// outputs.subtitles (project config) — resolve input 'video nguồn' của mux_dub
	subtitles: boolean
	// "File có trên disk?" — suy từ status stage sinh ra (project-detail) — hàng
	// ready click được để preview/download
	artifactReady: (name: string) => boolean
	// Mirror guard 409 của re-run (pipeline-run-controls 03) — đủ 2 nhánh server:
	// ĐANG có BẤT KỶ stage chạy HOẶC run active (cửa sổ dispatch — chưa executor
	// nào kịp mark) → nút Re-run khoá + tooltip (bấm cũng bị backend 409)
	anyStageRunning: boolean
	onRerun: (stageId: PipelineStage['stageId']) => void
	// Stop 1 stage đang chạy (pipeline-run-controls 01) — chỉ render trên card running
	onStop: (stageId: PipelineStage['stageId']) => void
}) {
	const meta = stageMeta(props.stage.stageId)
	const running = props.stage.status === 'running'
	const done = props.stage.status === 'done'
	// Re-run v2 (pipeline-run-controls 02): mọi status TRỪ running/skipped —
	// luôn chạy thật (không cache hit) + reset EAGER downstream. Guard mirror
	// 409: project đang có stage chạy → khoá nút + tooltip chỉ đường stop.
	const rerunnable = props.stage.status !== 'running' && props.stage.status !== 'skipped'
	const rerunBlocked = props.anyStageRunning
	// Placeholder glob → tên thật ('input.mp4', 'sub.mp4'…) — hiển thị + path /media
	const resolveName = (name: string) =>
		resolveArtifactName(name, { inputFile: props.inputFile, subtitles: props.subtitles })

	// Preview artifact đang mở (tên ĐÃ resolve — đường dẫn tương đối project dir)
	const [preview, setPreview] = useState<string | null>(null)

	// Error log fetch theo cờ error của stage — re-run thành công xoá file +
	// flag → effect dọn state (không giữ error cũ hiển thị)
	const [errorFile, setErrorFile] = useState<StageErrorFile | null>(null)
	useEffect(() => {
		let cancelled = false
		if (!props.stage.error) {
			setErrorFile(null)
			return
		}
		getStageError(props.projectId, props.stage.stageId).then((err) => {
			if (!cancelled) setErrorFile(err)
		})
		return () => {
			cancelled = true
		}
	}, [props.projectId, props.stage.stageId, props.stage.error])

	// Log autoscroll: dừng khi user kéo lên (cách đáy > 24px), resume khi về đáy
	const logRef = useRef<HTMLPreElement | null>(null)
	const pausedRef = useRef(false)
	useEffect(() => {
		const panel = logRef.current
		if (!panel || pausedRef.current) return
		panel.scrollTop = panel.scrollHeight
	}, [props.logs])
	const onLogScroll = () => {
		const panel = logRef.current
		if (!panel) return
		pausedRef.current = panel.scrollTop + panel.clientHeight < panel.scrollHeight - 24
	}

	// Tabs Logs | Artifacts — tab MẶC ĐỊNH theo trạng thái stage: đang running →
	// Logs (nội dung sống cần theo dõi), trạng thái khác → Artifacts. Reset về
	// mặc định khi đổi selection; stage đang chọn bật chạy → nhảy sang Logs một
	// lần. Xong run KHÔNG tự nhảy lại (user đang đọc log thì giữ nguyên chỗ).
	const [tab, setTab] = useState<'logs' | 'artifacts'>(() =>
		props.stage.status === 'running' ? 'logs' : 'artifacts'
	)
	const tabDefaultRef = useRef<{ stageId: string; running: boolean }>({
		stageId: props.stage.stageId,
		running: props.stage.status === 'running'
	})
	useEffect(() => {
		const prev = tabDefaultRef.current
		const running = props.stage.status === 'running'
		tabDefaultRef.current = { stageId: props.stage.stageId, running }
		if (prev.stageId !== props.stage.stageId) {
			setTab(running ? 'logs' : 'artifacts')
		} else if (!prev.running && running) {
			setTab('logs')
		}
	}, [props.stage.stageId, props.stage.status])
	// Copy log — feedback "✓ Đã copy" 1.6s; timer giữ ref để unmount không setState
	const [copied, setCopied] = useState(false)
	const copyTimerRef = useRef<number | null>(null)
	useEffect(
		() => () => {
			if (copyTimerRef.current != null) clearTimeout(copyTimerRef.current)
		},
		[]
	)
	const copyLogs = () => {
		if (props.logs.length === 0) return
		void navigator.clipboard.writeText(props.logs.join('\n')).then(
			() => {
				setCopied(true)
				if (copyTimerRef.current != null) clearTimeout(copyTimerRef.current)
				copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
			},
			() => {} // clipboard fail (non-secure context — hiếm): không feedback
		)
	}

	const progressPercent = Math.max(0, Math.min(100, props.progress))
	// Nút tab dùng chung 1 style — active: gạch chân indigo
	const tabButton = (id: 'logs' | 'artifacts', label: string) => (
		<button
			type="button"
			onClick={() => setTab(id)}
			className={`border-b-2 px-2.5 pb-1.5 text-xs font-medium transition ${
				tab === id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-400 hover:text-slate-600'
			}`}
		>
			{label}
		</button>
	)
	// Hàng artifact kiểu file list (không chip/badge): dot trạng thái + tên file
	// (phần thư mục mờ, chỉ tên file sáng) + affordance phải. Có file trên disk
	// (artifactReady — out: stage done) → button mở preview (tải ở footer modal);
	// chưa có → row tĩnh mờ. Tên hiển thị là tên ĐÃ resolve; key giữ tên gốc
	// (unique trong list).
	const artifactRow = (rawName: string, kind: 'in' | 'out') => {
		const name = resolveName(rawName)
		const ready = kind === 'out' ? done : props.artifactReady(name)
		// Path có thư mục (dub/tts/manifest.json) — dir mờ, chỉ tên file sáng
		const slash = name.lastIndexOf('/')
		const dir = slash === -1 ? null : name.slice(0, slash + 1)
		const base = slash === -1 ? name : name.slice(slash + 1)
		if (!ready) {
			return (
				<div key={rawName} className="flex items-center gap-2 px-2.5 py-2">
					<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full border border-slate-300" />
					<span className="min-w-0 flex-1 truncate font-mono text-xs">
						{dir && <span className="text-slate-400">{dir}</span>}
						<span className="text-slate-400">{base}</span>
					</span>
					<span className="shrink-0 text-[10px] text-slate-300">Chưa có</span>
				</div>
			)
		}
		return (
			<button
				key={rawName}
				type="button"
				title={`${name} — xem trước / tải`}
				onClick={() => setPreview(name)}
				className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-slate-50"
			>
				<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
				<span className="min-w-0 flex-1 truncate font-mono text-xs">
					{dir && <span className="text-slate-400">{dir}</span>}
					<span className="font-medium text-slate-800">{base}</span>
				</span>
				<span className="shrink-0 text-[10px] text-slate-400">Xem trước</span>
				<span aria-hidden="true" className="shrink-0 text-xs text-slate-300">
					›
				</span>
			</button>
		)
	}
	// Nhóm artifact (Đầu vào / Đầu ra) — header kèm count, rows trong khung
	// divide-y; nhóm rỗng không render
	const artifactGroup = (label: string, names: string[], kind: 'in' | 'out') =>
		names.length > 0 && (
			<div key={label}>
				<div className="flex items-baseline gap-1.5">
					<span className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">{label}</span>
					<span className="font-mono text-[9.5px] text-slate-300">{names.length}</span>
				</div>
				<div className="mt-1.5 divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-200">
					{names.map((name) => artifactRow(name, kind))}
				</div>
			</div>
		)

	return (
		<section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<h3 className="text-sm font-semibold text-slate-900">{meta.label}</h3>
					<span className="font-mono text-[10px] text-slate-400">{meta.id}</span>
					<span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${STATUS_CHIP[props.stage.status] ?? STATUS_CHIP.pending}`}>
						{STATUS_LABEL[props.stage.status] ?? props.stage.status}
						{running ? ` · ${progressPercent}%` : ''}
					</span>
					{props.stage.phase && (
						<span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
							phase: {props.stage.phase}
						</span>
					)}
				</div>
				<div className="flex items-center gap-1.5">
					{running && (
						<Button variant="danger" size="sm" onClick={() => props.onStop(props.stage.stageId)}>
							<span aria-hidden="true">■</span> Stop
						</Button>
					)}
					{rerunnable && (
						<Button
							variant="secondary"
							size="sm"
							disabled={rerunBlocked}
							title={rerunBlocked ? 'Đang có step chạy — stop nó trước' : undefined}
							onClick={() => props.onRerun(props.stage.stageId)}
						>
							↺ Re-run
						</Button>
					)}
				</div>
			</div>
			<p className="mt-1 text-xs text-slate-500">{meta.desc}</p>
			{(running || props.stage.status === 'failed') && (
				<div className={`mt-1 h-1.5 w-full overflow-hidden rounded-full ${running ? 'bg-indigo-100' : 'bg-red-100'}`}>
					<div
						className={`h-full rounded-full transition-all duration-300 ${running ? 'bg-indigo-600' : 'bg-red-500'}`}
						style={{ width: `${progressPercent}%` }}
					/>
				</div>
			)}
			{errorFile && (
				<div className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3">
					<div className="flex items-center justify-between gap-2">
						<p className="text-xs font-semibold text-red-800">Error log — errors/{errorFile.stage}.json</p>
						{/* Cùng mirror guard — backend 409 khi có stage chạy, khoá trước ở UI */}
						<Button
							variant="danger"
							size="sm"
							disabled={rerunBlocked}
							title={rerunBlocked ? 'Đang có step chạy — stop nó trước' : undefined}
							onClick={() => props.onRerun(props.stage.stageId)}
						>
							↺ Re-run
						</Button>
					</div>
					<p className="mt-1.5 text-xs text-red-700">
						<span className="font-semibold">{errorFile.message}</span> — phase{' '}
						<span className="font-mono">{errorFile.phase}</span> · fail lúc{' '}
						<span className="font-mono">{errorFile.failedAt}</span>
					</p>
					<pre className="thin-scroll mt-2 max-h-28 overflow-y-auto rounded-lg border border-red-200 bg-slate-900 p-2.5 font-mono text-[10.5px] whitespace-pre-wrap text-red-300">
						{JSON.stringify(errorFile.detail, null, 2)}
					</pre>
				</div>
			)}
			<div className="mt-3">
				<div className="flex items-center justify-between gap-2 border-b border-slate-200">
					<div className="-mb-px flex gap-1">
						{tabButton('logs', `Logs${props.logs.length > 0 ? ` (${props.logs.length})` : ''}`)}
						{tabButton('artifacts', 'Artifacts')}
					</div>
					{tab === 'logs' && (
						<span className="pb-1.5 font-mono text-[9.5px] text-slate-400">SSE · stage {meta.id} · tail 200</span>
					)}
				</div>
				{tab === 'logs' ? (
					<div className="relative mt-3 min-w-0">
						<pre
							ref={logRef}
							onScroll={onLogScroll}
							className="thin-scroll h-56 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900 p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-slate-300"
						>
							{props.logs.length > 0
								? props.logs.join('\n')
								: 'Chưa có log — log chảy qua SSE event log khi stage chạy.'}
						</pre>
						<button
							type="button"
							onClick={copyLogs}
							disabled={props.logs.length === 0}
							title="Copy toàn bộ log"
							className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[9.5px] text-slate-300 transition-colors hover:bg-slate-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
						>
							{copied ? '✓ Đã copy' : '⧉ Copy'}
						</button>
					</div>
				) : (
					<div className="mt-3 space-y-3">
						{artifactGroup('Đầu vào', meta.inputs, 'in')}
						{artifactGroup('Đầu ra', meta.outputs, 'out')}
						<p className="text-[10.5px] text-slate-400">
							Hàng chấm xanh có file trên disk — click để xem trước / tải. Stage{' '}
							<span className="font-mono">done</span> ⟺ lần chạy gần nhất thành công + đủ artifact out
							còn trên disk.
						</p>
					</div>
				)}
			</div>
			{preview && (
				<ArtifactPreviewModal projectId={props.projectId} name={preview} onClose={() => setPreview(null)} />
			)}
		</section>
	)
}

// ── Preview + download artifact (từ chip ở tab Artifacts) ────────────────────

const VIDEO_EXT = new Set(['mp4', 'webm', 'mkv', 'mov'])
const AUDIO_EXT = new Set(['wav'])
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png'])
const TEXT_EXT = new Set(['json', 'srt', 'vtt', 'txt'])
// Cap chiều dài text preview (transcript/subtitles có thể lớn) — phần còn lại
// vẫn tải được đầy đủ qua footer
const PREVIEW_CHAR_LIMIT = 120_000

function extOf(name: string): string {
	const dot = name.lastIndexOf('.')
	return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

function ArtifactPreviewModal(props: { projectId: string; name: string; onClose: () => void }) {
	const ext = extOf(props.name)
	const baseName = props.name.split('/').pop() ?? props.name
	// Text artifact nhỏ — cache-buster thoát entry immutable cũ browser đã giữ
	// từ trước khi media.ts đổi sang ETag (header mới không sửa được entry cũ);
	// video/audio/image lớn để ETag revalidate, không buster (tránh re-download).
	const bust = useMemo(() => Date.now(), [])
	const urlOf = (projectId: string, name: string) =>
		TEXT_EXT.has(ext) ? `${mediaUrl(projectId, name)}?v=${bust}` : mediaUrl(projectId, name)
	const footer = (
		<a
			href={urlOf(props.projectId, props.name)}
			download={baseName}
			className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:border-slate-400 hover:bg-slate-50"
		>
			⬇ Tải {baseName}
		</a>
	)
	return (
		<Modal
			ariaLabel={`Xem trước ${props.name}`}
			title={props.name}
			onClose={props.onClose}
			className="max-w-3xl"
			footer={footer}
		>
			{VIDEO_EXT.has(ext) ? (
				// Không seek v1 (media.ts chưa Range — như play modal right-panel)
				<video controls autoPlay src={mediaUrl(props.projectId, props.name)} className="aspect-video w-full rounded-lg bg-black" />
			) : AUDIO_EXT.has(ext) ? (
				<audio controls autoPlay src={mediaUrl(props.projectId, props.name)} className="w-full" />
			) : IMAGE_EXT.has(ext) ? (
				<img src={mediaUrl(props.projectId, props.name)} alt={props.name} className="max-h-[60vh] w-full rounded-lg object-contain" />
			) : TEXT_EXT.has(ext) ? (
				<TextFilePreview projectId={props.projectId} name={props.name} bust={bust} />
			) : (
				<p className="text-xs text-slate-500">
					Không xem trước được định dạng <span className="font-mono">.{ext || '?'}</span> — dùng nút
					tải bên dưới.
				</p>
			)}
		</Modal>
	)
}

// Text preview (json in đẹp / srt giữ nguyên) — fetch text qua /media khi mở
function TextFilePreview(props: { projectId: string; name: string; bust: number }) {
	const [state, setState] = useState<
		{ kind: 'loading' } | { kind: 'failed' } | { kind: 'text'; content: string }
	>({ kind: 'loading' })
	useEffect(() => {
		let cancelled = false
		setState({ kind: 'loading' })
		fetch(`${mediaUrl(props.projectId, props.name)}?v=${props.bust}`)
			.then((res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				return res.text()
			})
			.then((text) => {
				if (!cancelled) setState({ kind: 'text', content: text })
			})
			.catch(() => {
				if (!cancelled) setState({ kind: 'failed' })
			})
		return () => {
			cancelled = true
		}
	}, [props.projectId, props.name, props.bust])

	if (state.kind === 'loading') {
		return <p className="text-xs text-slate-400">Đang tải nội dung…</p>
	}
	if (state.kind === 'failed') {
		return (
			<p className="text-xs text-red-600">Không tải được nội dung — thử tải file ở footer thay vì xem trước.</p>
		)
	}

	// JSON in đẹp cho đọc (khi chưa cắt); quá limit → cắt thô + ghi chú (JSON cụt
	// parse fail giữ nguyên text thô)
	let display = state.content
	let note: string | null = null
	if (display.length > PREVIEW_CHAR_LIMIT) {
		display = display.slice(0, PREVIEW_CHAR_LIMIT)
		note = '… (cắt bớt — tải file để xem đầy đủ)'
	} else if (extOf(props.name) === 'json') {
		try {
			display = JSON.stringify(JSON.parse(display), null, 2)
		} catch {
			// không phải JSON hợp lệ — hiển thị text thô
		}
	}
	return (
		<>
			<pre className="thin-scroll max-h-[55vh] overflow-y-auto rounded-lg border border-slate-800 bg-slate-900 p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-slate-200">
				{display}
			</pre>
			{note && <p className="mt-1.5 text-[10.5px] text-slate-400">{note}</p>}
		</>
	)
}
