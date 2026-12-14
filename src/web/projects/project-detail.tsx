// Detail page 3 cột (tickets pipeline-ui 04–06): ProjectRail trái · center
// (header + mini DAG + chi tiết node đang chọn) · RightPanel phải. State từ
// useProjectDetail (REST snapshot + SSE); action Re-run/Stop/Delete ở page,
// Approve ở gate card (cần data terms/cues nó đã load). Run tự start lúc
// tạo project + re-run theo stage — không có nút Start toàn cục. Banner notify
// thay toast (chưa có toast primitive — ui/ chỉ có button/input/modal).
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'

import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'
import {
	deleteProject,
	getProjectConfig,
	rerunStage,
	stopAllStages,
	stopStage,
	type PipelineStage,
	type ProjectConfig
} from './api-client'
import { CreateProjectModal } from './create-project-form'
import { DetailHeader } from './detail-header'
import { artifactProducer } from './pipeline-graph'
import { DagLegend, PipelineDag } from './pipeline-dag'
import { GateDetailCard } from './gate-detail-card'
import { summarizeSnapshot } from './pipeline-badge'
import { ProjectRail } from './project-rail'
import { RightPanel } from './right-panel'
import { StageDetailCard } from './stage-detail-card'
import { TranslationReviewPanel } from './translation-review-panel'
import { useProjectDetail } from './use-project-detail'
import { useProjectsData } from './use-projects-data'

export function ProjectDetailPage(props: {
	projectId: string
	// ?step= từ URL (route wrapper truyền xuống, đã validate id) + callback
	// update ngược khi selection đổi — page giữ router-free
	initialStep?: string
	onSelectStep?: (stageId: string | null) => void
}) {
	const { projects, loading, error, reload } = useProjectsData()
	const detail = useProjectDetail(props.projectId, {
		initialStep: props.initialStep,
		onSelectStep: props.onSelectStep
	})
	const [config, setConfig] = useState<ProjectConfig | null>(null)
	const [banner, setBanner] = useState<{ message: string; seq: number } | null>(null)
	// Modal tạo project mở từ nút "Dự án mới" ở đáy rail — overlay sống ở page
	// (pattern projects-page); onCreated reload list để project mới vào rail.
	const [creating, setCreating] = useState(false)
	// Confirm xoá (pattern projects-page: 1 click trong modal, không gõ tên) —
	// xoá xong navigate về list, lỗi thì banner notify ở trang detail.
	const [pendingDelete, setPendingDelete] = useState(false)
	const navigate = useNavigate()

	const notify = useCallback((message: string) => {
		setBanner({ message, seq: Date.now() })
	}, [])

	// Banner tự ẩn sau 4.2s (prototype toast) — object identity mới mỗi notify
	// để timeout effect luôn refire
	useEffect(() => {
		if (!banner) return
		const timer = setTimeout(() => setBanner(null), 4200)
		return () => clearTimeout(timer)
	}, [banner])

	useEffect(() => {
		let cancelled = false
		getProjectConfig(props.projectId)
			.then((c) => {
				if (!cancelled) setConfig(c)
			})
			.catch(() => {
				/* config load fail — panel tự ẩn section config */
			})
		return () => {
			cancelled = true
		}
	}, [props.projectId])

	const project = projects.find((p) => p.id === props.projectId)

	const handleRerun = async (stageId: PipelineStage['stageId']) => {
		const result = await rerunStage(props.projectId, stageId)
		if (result.result === 'ok') {
			notify(`Re-run ${stageId} — subtree về pending, artifacts + logs cũ đã xoá; chạy lại thật.`)
			detail.reload()
		} else if (result.result === 'conflict') {
			// Guard mirror UI đã khoá nút khi có stage chạy — banner cho lượt bấm
			// lọt qua: message gốc 409 liệt kê danh sách stage đang chạy
			notify(result.message ? `Re-run bị chặn (409) — ${result.message}` : 'Re-run bị chặn (409) — đang có stage chạy.')
		} else {
			notify('Re-run thất bại — thử lại sau.')
		}
	}

	// Stop (pipeline-run-controls 01): kill process con qua pid, stage rơi về
	// `stopped` (amber) khi executor unwind — SSE stage event phản ánh, reload chỉ
	// đồng bộ snapshot REST cho chắc.
	const handleStopStage = async (stageId: PipelineStage['stageId']) => {
		const result = await stopStage(props.projectId, stageId)
		if (result === 'ok') {
			notify(`Stop ${stageId} — process con bị kill, attempt rơi về stopped.`)
			detail.reload()
		} else if (result === 'conflict') {
			notify('Stage không đang chạy — không stop được (409).')
		} else {
			notify('Stop thất bại — thử lại sau.')
		}
	}

	const handleStopAll = async () => {
		const result = await stopAllStages(props.projectId)
		if (result === 'ok') {
			notify('Stop all — mọi stage đang chạy dừng lại (stopped).')
			detail.reload()
		} else {
			notify('Stop all thất bại — thử lại sau.')
		}
	}

	const handleDelete = async () => {
		// Đóng modal trước rồi mới gọi DELETE (pattern projects-page); 404 coi như
		// xoá thành công (deleteProject) — đích đến là list không còn row.
		setPendingDelete(false)
		const result = await deleteProject(props.projectId)
		if (result === 'error') {
			notify('Xoá thất bại — thử lại sau.')
			return
		}
		// List page mount lại useProjectsData khi route đổi — không cần reload tay
		void navigate({ to: '/' })
	}

	const reloadConfig = useCallback(() => {
		getProjectConfig(props.projectId)
			.then((c) => setConfig(c))
			.catch(() => {})
	}, [props.projectId])

	if (!project) {
		// List chưa load xong, hoặc project vừa bị xoá ở tab khác
		return (
			<div className="flex h-full items-center justify-center">
				<p className="text-sm text-slate-400">
					{loading ? 'Đang tải dự án…' : error ? 'Không tải được danh sách dự án.' : 'Không tìm thấy dự án này.'}
				</p>
				{!loading && (
					<button type="button" onClick={reload} className="ml-3 text-xs font-medium text-indigo-600 hover:text-indigo-700">
						Tải lại
					</button>
				)}
			</div>
		)
	}

	const { snapshot } = detail
	const selection = detail.selection

	// Đang chuyển project: snapshot còn hiển thị là của project trước (hook cố
	// ý giữ DOM để không nháy — use-project-detail) — đè mờ vùng nội dung + tạm
	// treo tương tác cho tới khi snapshot của project này về (REST/SSE).
	// currentPipeline cũng gate theo projectId: summary của project trước
	// không được áp lên card rail của project sau.
	const switching = snapshot != null && snapshot.projectId !== props.projectId

	// "Artifact có trên disk" cho chip preview/download ở StageDetailCard — suy từ
	// status stage sinh ra (done ⟺ đủ artifact out — invariant engine); artifact
	// input upload có thật ⟺ inputFile resolve được (findInputArtifact, REST /pipeline)
	const artifactReady = (name: string): boolean => {
		if (snapshot?.inputFile != null && name === snapshot.inputFile) return true
		const producer = artifactProducer(name)
		return (
			producer != null &&
			(snapshot?.stages.some((s) => s.stageId === producer && s.status === 'done') ?? false)
		)
	}

	return (
		<div className="flex h-full min-h-0">
			<ProjectRail
				projects={projects}
				currentId={props.projectId}
				// Summary live từ snapshot SSE — card rail của project đang mở đồng bộ
				// trạng thái với phần detail (badge list tĩnh lúc mount không nhảy theo);
				// đang chuyển project → null: summary snapshot vẫn là của project trước
				currentPipeline={!switching && snapshot ? summarizeSnapshot(snapshot) : null}
				onCreate={() => setCreating(true)}
			/>
			<div
				className={`thin-scroll min-w-0 flex-1 overflow-y-auto bg-slate-50/70 px-5 py-4 transition-opacity duration-150 ${
					switching ? 'pointer-events-none opacity-50' : ''
				}`}
			>
				<div className="mx-auto max-w-[1100px] space-y-4">
					<DetailHeader
						project={project}
						metadata={detail.metadata}
						snapshot={snapshot}
						sseStatus={detail.sseStatus}
						onStopAll={() => void handleStopAll()}
						onDelete={() => setPendingDelete(true)}
					/>
					{detail.loadError && (
						<p className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700">{detail.loadError}</p>
					)}
					<section className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
						<div className="mb-2 flex items-center justify-between gap-2">
							<h2 className="text-xs font-semibold text-slate-800">
								Pipeline{' '}
								<span className="ml-1 font-mono text-[12px] font-normal text-slate-400">11 stage</span>
							</h2>
							<DagLegend />
						</div>
						{snapshot && selection && (
							<PipelineDag
								snapshot={snapshot}
								selection={selection}
								progress={detail.progress}
								onSelect={detail.select}
							/>
						)}
					</section>
					{snapshot && selection?.kind === 'stage' && (() => {
						const stage = snapshot.stages.find((s) => s.stageId === selection.stageId)
						if (!stage) return null
						return (
							<>
								<StageDetailCard
									projectId={props.projectId}
									stage={stage}
									progress={detail.progress[stage.stageId] ?? 0}
									logs={detail.logs[stage.stageId] ?? []}
									inputFile={snapshot.inputFile}
									subtitles={config?.outputs?.subtitles ?? true}
									artifactReady={artifactReady}
								// Mirror guard 409 re-run ĐỦ 2 nhánh server (cùng nguồn signal với
								// nút Stop all ở header — snapshot.active): stage đã mark running
								// HOẶC run active trong cửa sổ dispatch (chưa executor nào kịp
								// mark) — cả hai đều phải khoá nút
								anyStageRunning={snapshot.stages.some((s) => s.status === 'running') || snapshot.active}
									onRerun={handleRerun}
									onStop={handleStopStage}
								/>
								{/* Gate gộp vào step (pipeline-ui 07): review ngay dưới stage card —
								    termbase ở Extract terms, subs ở Build subtitles; gate null =
								    chưa tới lượt */}
								{selection.stageId === 'extract_terms' && snapshot.gates.termbase !== null && (
									<GateDetailCard
										projectId={props.projectId}
										gateId="termbase"
										gateState={snapshot.gates.termbase}
										onNotify={notify}
									/>
								)}
								{selection.stageId === 'build_subtitles' && snapshot.gates.subs !== null && (
									<GateDetailCard
										projectId={props.projectId}
										gateId="subs"
										gateState={snapshot.gates.subs}
										onNotify={notify}
									/>
								)}
								{/* Review bản dịch của translate (cùng pattern gate card — review
								    sống trong chi tiết step): join transcript + literal + flags */}
								{selection.stageId === 'translate' && (
									<TranslationReviewPanel projectId={props.projectId} status={stage.status} />
								)}
							</>
						)
					})()}
					<div className="pb-10" />
				</div>
			</div>
				{snapshot && (
					<RightPanel
						projectId={props.projectId}
						snapshot={snapshot}
						dimmed={switching}
						config={config}
						metadataDuration={detail.metadata?.duration ?? null}
						onNotify={notify}
						// PATCH config xong: refetch config (panel) + projects list — rail
						// badge nhặt skipped/pending mới (useProjectsData không tự refetch)
						onConfigChanged={() => {
							reloadConfig()
							reload()
						}}
					/>
				)}
			{banner && (
				<div className="fixed top-14 left-1/2 z-50 -translate-x-1/2 rounded-xl border border-purple-300 bg-purple-50 px-4 py-2 text-xs font-medium text-purple-900 shadow-lg">
					{banner.message}
				</div>
			)}
			{creating && <CreateProjectModal onClose={() => setCreating(false)} onCreated={reload} />}
			{pendingDelete && (
				<Modal
					ariaLabel={`Xoá ${project.name}`}
					title="Xoá dự án?"
					onClose={() => setPendingDelete(false)}
					footer={
						<>
							<Button variant="secondary" size="md" onClick={() => setPendingDelete(false)}>
								Huỷ
							</Button>
							<Button variant="danger" size="md" onClick={() => void handleDelete()}>
								Xoá
							</Button>
						</>
					}
				>
					<p className="text-sm break-words text-slate-600">
						"{project.name}" sẽ bị xoá vĩnh viễn cùng video, thumbnail và toàn bộ artifacts pipeline.
					</p>
				</Modal>
			)}
		</div>
	)
}
