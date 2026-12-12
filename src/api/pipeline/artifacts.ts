// Path helpers + fingerprint cho artifacts trong project dir (spec effort mục
// fingerprints + pipeline-step-spec §1 layout). Mọi path đọc PROJECTS_DIR LÚC
// GỌI HÀM qua project-storage (không cache lúc import) — test trỏ env sang
// temp dir. Pure fs helpers — KHÔNG import Elysia/db (spawn.ts cũng pure).
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'

import { projectDirPath } from '../shared/project-storage'
import type { StageId } from './graph'
import { stageError } from './spawn'
import type {
	DubFitReport,
	DubPlan,
	DubTtsManifest,
	MetadataFile,
	SubtitlesFile,
	TermsCandidates,
	TermsFile,
	ThemeFile,
	Transcript,
	TranslationFile
} from './types'

// ── Artifact paths — layout pipeline-step-spec §1 ───────────────────────────

const ARTIFACT_NAMES = {
	metadata: 'metadata.json',
	originalWav: 'original.wav',
	mutedMp4: 'muted.mp4',
	vocalWav: 'vocal.wav',
	backgroundWav: 'background.wav',
	transcript: 'transcript.json',
	termsCandidates: 'terms-candidates.json',
	terms: 'terms.json',
	theme: 'theme.json',
	translation: 'translation.json',
	subtitles: 'subtitles.json',
	viSrt: 'vi.srt',
	subMp4: 'sub.mp4',
	dubMp4: 'dub.mp4'
} as const

function artifactPath(id: string, name: string): string {
	return path.join(projectDirPath(id), name)
}

export function metadataPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.metadata)
}
export function originalWavPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.originalWav)
}
export function mutedMp4Path(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.mutedMp4)
}
export function vocalWavPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.vocalWav)
}
export function backgroundWavPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.backgroundWav)
}
export function transcriptPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.transcript)
}
export function termsCandidatesPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.termsCandidates)
}
export function termsPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.terms)
}
export function themePath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.theme)
}
export function translationPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.translation)
}
export function subtitlesPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.subtitles)
}
export function viSrtPath(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.viSrt)
}
export function subMp4Path(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.subMp4)
}
export function dubMp4Path(id: string): string {
	return artifactPath(id, ARTIFACT_NAMES.dubMp4)
}

// ── Read/write JSON artifact — generic nội bộ (mọi read*/write* cùng shape) ──

// Parse JSON + check shape tùy chọn; hỏng/thiếu/check fail → null (caller
// quyết HALT với thông báo ngữ cảnh stage)
async function readJsonArtifact<T>(absPath: string, check?: (parsed: T) => boolean): Promise<T | null> {
	try {
		const parsed = JSON.parse(await Bun.file(absPath).text()) as T
		return check && !check(parsed) ? null : parsed
	} catch {
		return null
	}
}

// Ghi JSON pretty 2-space; mkdir dirname recursive (idempotent — file nằm dub/…)
async function writeJsonArtifact(absPath: string, value: unknown): Promise<void> {
	await mkdir(path.dirname(absPath), { recursive: true })
	await Bun.write(absPath, JSON.stringify(value, null, 2))
}

// ── Terms — extract_terms + termbase gate (ticket 04) ───────────────────────

// terms-candidates.json — output extract_terms; parse hỏng/thiếu entries → null
export async function readTermsCandidates(id: string): Promise<TermsCandidates | null> {
	return readJsonArtifact<TermsCandidates>(termsCandidatesPath(id), (parsed) => Array.isArray(parsed.entries))
}

// terms.json — termbase đóng băng sau gate; parse hỏng/thiếu version/entries → null
export async function readTerms(id: string): Promise<TermsFile | null> {
	return readJsonArtifact<TermsFile>(
		termsPath(id),
		(parsed) => typeof parsed.version === 'number' && Array.isArray(parsed.entries)
	)
}

export async function writeTerms(id: string, terms: TermsFile): Promise<void> {
	await writeJsonArtifact(termsPath(id), terms)
}

// ── Theme — extract_terms (translate-quality 03); consumer translate (ticket 04)
//    + build_subtitles (ticket 05) ─────────────────────────────────────────────

// theme.json — Theme tóm tắt 2 câu; parse hỏng/thiếu text/text rỗng → null
// (text rỗng vi phạm non-empty output §2.3 — caller HALT với message ngữ cảnh)
export async function readTheme(id: string): Promise<ThemeFile | null> {
	return readJsonArtifact<ThemeFile>(
		themePath(id),
		(parsed) => typeof parsed.text === 'string' && parsed.text.trim().length > 0
	)
}

// ── Translation — translate (ticket 05); consumer build_subtitles (ticket 06) ─

// translation.json — {segments: [{segmentId, textLiteral}]}; parse hỏng/thiếu
// segments → null
export async function readTranslation(id: string): Promise<TranslationFile | null> {
	return readJsonArtifact<TranslationFile>(translationPath(id), (parsed) => Array.isArray(parsed.segments))
}

// ── Subtitles — build_subtitles + subs gate (ticket 06) ─────────────────────

// subtitles.json — {segments, cues}; parse hỏng/thiếu segments/cues → null.
// Hand-edit subs gate sống trong đây; build_subtitles re-run ghi đè (spec §5.2).
export async function readSubtitles(id: string): Promise<SubtitlesFile | null> {
	return readJsonArtifact<SubtitlesFile>(
		subtitlesPath(id),
		(parsed) => Array.isArray(parsed.segments) && Array.isArray(parsed.cues)
	)
}

export async function writeSubtitles(id: string, subtitles: SubtitlesFile): Promise<void> {
	await writeJsonArtifact(subtitlesPath(id), subtitles)
}

// vi.srt — derivation của subtitles.json (serialize_vi_srt); sinh lần đầu trong
// build_subtitles, regenerate sau subs gate approve. UTF-8 + CRLF (serializer).
export async function writeViSrt(id: string, content: string): Promise<void> {
	await Bun.write(viSrtPath(id), content)
}

// Dub chain sống trong dub/ (pipeline-step-spec §1 layout)
export function dubPlanPath(id: string): string {
	return path.join(projectDirPath(id), 'dub', 'plan.json')
}
export function dubTtsDir(id: string): string {
	return path.join(projectDirPath(id), 'dub', 'tts')
}
export function dubTtsManifestPath(id: string): string {
	return path.join(dubTtsDir(id), 'manifest.json')
}
export function dubVocalFittedPath(id: string): string {
	return path.join(projectDirPath(id), 'dub', 'vocal-fitted.wav')
}
export function dubFitReportPath(id: string): string {
	return path.join(projectDirPath(id), 'dub', 'fit-report.json')
}

// ── Metadata — demux (ticket 02); consumer dub_fit (duration video §4.10) ───

// metadata.json — parse hỏng → null
export async function readMetadata(id: string): Promise<MetadataFile | null> {
	return readJsonArtifact<MetadataFile>(metadataPath(id))
}

// ── Transcript — transcribe (ticket 03); consumer extract_terms/translate/ dub_plan ──

// transcript.json — parse hỏng/thiếu segments → null
export async function readTranscript(id: string): Promise<Transcript | null> {
	return readJsonArtifact<Transcript>(transcriptPath(id), (parsed) => Array.isArray(parsed.segments))
}

// transcript.json BẮT BUỘC cho stage (extract_terms/translate/build_subtitles)
// — hỏng/thiếu segments → throw stageError(phase, message) để engine ghi
// errors/<stageId>.json đúng phase. Phase + message là ngữ cảnh của caller.
export async function readTranscriptRequired(id: string, phase: string, message: string): Promise<Transcript> {
	const transcript = await readTranscript(id)
	if (!transcript) throw stageError(phase, message)
	return transcript
}

// ── Dub plan / tts manifest / fit report — dub chain (ticket 07) ────────────

// dub/plan.json — parse hỏng/thiếu units → null
export async function readDubPlan(id: string): Promise<DubPlan | null> {
	return readJsonArtifact<DubPlan>(dubPlanPath(id), (parsed) => Array.isArray(parsed.units))
}

export async function writeDubPlan(id: string, plan: DubPlan): Promise<void> {
	await writeJsonArtifact(dubPlanPath(id), plan)
}

// dub/tts/manifest.json — parse hỏng/thiếu units → null
export async function readDubTtsManifest(id: string): Promise<DubTtsManifest | null> {
	return readJsonArtifact<DubTtsManifest>(dubTtsManifestPath(id), (parsed) => Array.isArray(parsed.units))
}

export async function writeDubTtsManifest(id: string, manifest: DubTtsManifest): Promise<void> {
	await writeJsonArtifact(dubTtsManifestPath(id), manifest)
}

// dub/fit-report.json — parse hỏng/thiếu units → null
export async function readDubFitReport(id: string): Promise<DubFitReport | null> {
	return readJsonArtifact<DubFitReport>(dubFitReportPath(id), (parsed) => Array.isArray(parsed.units))
}

export async function writeDubFitReport(id: string, report: DubFitReport): Promise<void> {
	await writeJsonArtifact(dubFitReportPath(id), report)
}

// ── WAV header decode — realDur đo từ wav thật (§4.9/§4.10) ─────────────────
// ffmpeg normalize ghi PCM WAV canonical (RIFF + fmt + data) — decode header
// nhanh hơn ffprobe spawn. duration = dataSize / byteRate. File hỏng/không
// phải WAV → null (không throw).

const WAV_HEADER_SCAN_LIMIT = 64 * 1024 // tìm chunk 'data' trong 64 KB đầu

export async function wavDurationSeconds(absPath: string): Promise<number | null> {
	let head: Uint8Array
	try {
		head = new Uint8Array(await Bun.file(absPath).slice(0, WAV_HEADER_SCAN_LIMIT).arrayBuffer())
	} catch {
		return null
	}
	const ascii = (offset: number): string => String.fromCharCode(head[offset], head[offset + 1], head[offset + 2], head[offset + 3])
	if (head.length < 44 || ascii(0) !== 'RIFF' || ascii(8) !== 'WAVE') return null

	let byteRate = 0
	let offset = 12
	while (offset + 8 <= head.length) {
		const chunkId = ascii(offset)
		const chunkSize = head[offset + 4] | (head[offset + 5] << 8) | (head[offset + 6] << 16) | (head[offset + 7] << 24)
		if (chunkId === 'fmt ') {
			if (chunkSize < 16 || offset + 8 + chunkSize > head.length) return null
			byteRate = head[offset + 16] | (head[offset + 17] << 8) | (head[offset + 18] << 16) | (head[offset + 19] << 24)
		} else if (chunkId === 'data') {
			if (chunkSize <= 0 || byteRate <= 0) return null
			return chunkSize / byteRate
		}
		offset += 8 + chunkSize + (chunkSize % 2) // RIFF pad odd chunk tới even
	}
	return null // không thấy chunk data
}

// ── Error log — errors/<stageId>.json (GLOSSARY Error log) ──────────────────

export function errorsDirPath(id: string): string {
	return path.join(projectDirPath(id), 'errors')
}

export function stageErrorPath(id: string, stageId: StageId): string {
	return path.join(errorsDirPath(id), `${stageId}.json`)
}

export interface StageError {
	stage: string
	phase: string
	message: string
	detail: unknown
	failedAt: string
}

export async function writeStageError(
	id: string,
	stageId: StageId,
	payload: { phase: string; message: string; detail?: unknown }
): Promise<void> {
	await mkdir(errorsDirPath(id), { recursive: true })
	const error: StageError = {
		stage: stageId,
		phase: payload.phase,
		message: payload.message,
		detail: payload.detail ?? null,
		failedAt: new Date().toISOString()
	}
	await writeFile(stageErrorPath(id, stageId), JSON.stringify(error, null, 2))
}

export async function stageErrorExists(id: string, stageId: StageId): Promise<boolean> {
	try {
		await stat(stageErrorPath(id, stageId))
		return true
	} catch {
		return false
	}
}

export async function readStageError(id: string, stageId: StageId): Promise<StageError | null> {
	try {
		return JSON.parse(await Bun.file(stageErrorPath(id, stageId)).text()) as StageError
	} catch {
		return null
	}
}

// Lifecycle error log: xoá khi re-run BẮT ĐẦU (runStage — panel sạch từ lúc
// bấm) hoặc khi re-run thành công (finalizeStage) — không giữ history
// (GLOSSARY). force: idempotent.
export async function removeStageError(id: string, stageId: StageId): Promise<void> {
	await rm(stageErrorPath(id, stageId), { force: true })
}

// ── Input artifact — tên cố định input.<ext> (create-projects layout) ───────

// `input.<ext>.part` (đang stream) KHÔNG khớp pattern — chỉ file final
const INPUT_PATTERN = /^input\.[a-z0-9]{1,5}$/

export interface InputArtifact {
	name: string
	ext: string
	path: string
}

export async function findInputArtifact(id: string): Promise<InputArtifact | null> {
	let entries: string[]
	try {
		entries = await readdir(projectDirPath(id))
	} catch {
		return null // project dir chưa tồn tại
	}
	const name = entries.filter((e) => INPUT_PATTERN.test(e)).sort()[0]
	if (!name) return null
	const ext = name.slice('input'.length) // '.mp4' — đã khớp pattern ở trên
	return { name, ext, path: path.join(projectDirPath(id), name) }
}

// ── Fingerprint (spec effort §5) ────────────────────────────────────────────
// content sha256 stream cho file ≤ 16 MB; mtime (ns) + size cho binary lớn hơn.
// Semantics ràng buộc duy nhất: input đổi → key đổi; input giữ nguyên → key
// giữ nguyên (touch không đổi key với file nhỏ — content hash).

const FINGERPRINT_SIZE_LIMIT = 16 * 1024 * 1024

export async function fingerprintFile(absPath: string): Promise<string | null> {
	let size: number
	let mtimeNs: string
	try {
		// bigint: true → mtimeNs chính xác ns (mtimeMs số thực mất precision)
		const s = await stat(absPath, { bigint: true })
		size = Number(s.size)
		mtimeNs = s.mtimeNs.toString()
	} catch {
		return null // ENOENT — artifact vắng
	}
	if (size > FINGERPRINT_SIZE_LIMIT) return `m:${mtimeNs}:${size}`
	const hasher = new Bun.CryptoHasher('sha256')
	const stream = Bun.file(absPath).stream()
	for await (const chunk of stream) hasher.update(chunk as Uint8Array)
	return `c:${hasher.digest('hex')}`
}

// Artifact relative layout §1 tồn tại trên disk (done ⟺ đủ artifacts — engine
// dùng mỗi evaluate)
export async function artifactExistsRel(projectId: string, relPath: string): Promise<boolean> {
	try {
		const s = await stat(path.join(projectDirPath(projectId), relPath))
		return s.isFile()
	} catch {
		return false
	}
}

// Xoá 1 artifact theo path relative project dir (force — idempotent, file vắng
// là ok). Consumer: Stop dọn outputs nửa vời của attempt chết (pipeline-run-
// controls 01) — không để file dở dang giả "có kết quả" trên disk.
export async function removeArtifactRel(projectId: string, relPath: string): Promise<void> {
	await rm(path.join(projectDirPath(projectId), relPath), { force: true })
}
