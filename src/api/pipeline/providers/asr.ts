// ASR adapter registry (global-config reshape): mỗi ASR provider 1 adapter
// code riêng — kind → AsrAdapter. Thêm provider mới = viết adapter implement
// AsrAdapter + đăng ký ASR_ADAPTERS + thêm kind vào AsrProviderKind
// (global-config.ts). Config DB chỉ lưu credentials/tham số — KHÔNG thể thêm
// provider chỉ bằng thêm entry (shape API khác nhau giữa các provider: mode
// upload, submit/poll task hay sync, shape result…).
import type { AsrProviderEntry, AsrProviderKind } from '../../config/global-config'
import type { Transcript } from '../types'
import {
	dashscopeAsrAdapter,
	type NormalizeInput,
	type SubmitResult,
	type TaskStatus
} from './dashscope'

// Deps HTTP shared của adapter — stage inject (seam test: fetchImpl trỏ mock
// server; litterbox/tmpfiles/gateway URL injectable). entry.gateway (config)
// override default gateway của kind.
export interface AsrHttpDeps {
	fetchImpl: typeof fetch
	litterboxUrl: string
	tmpfilesUrl: string
	dashscopeGateway: string
}

export interface AsrUploadInput {
	fileName: string
	content: Uint8Array
	sizeBytes: number
	publishLog: (line: string) => void
}

export interface AsrSubmitInput {
	fileUrl: string
	language: string
}

// Result shape canonical — NormalizeInput giữ tên export cũ của dashscope.ts
// (test + normalizeTranscriptionResult dùng nguyên).
export type { NormalizeInput, SubmitResult, TaskStatus }

// 1 adapter = trọn vòng đời 1 provider: đưa file tới chỗ provider đọc được →
// submit task → poll task status → download result → normalize về Transcript
// canonical. Poll loop (backoff/timeout/log-state-change) là của stage —
// adapter chỉ chịu 1 lần getTask.
export interface AsrAdapter {
	kind: AsrProviderKind
	// Upload bytes audio tới host công khai provider fetch được → URL. Với
	// provider nhận upload trực tiếp (multipart…) impl sẽ khác — đây chính là
	// lý do adapter phải là code riêng, không config-only.
	upload(deps: AsrHttpDeps, entry: AsrProviderEntry, input: AsrUploadInput): Promise<string>
	submit(deps: AsrHttpDeps, entry: AsrProviderEntry, input: AsrSubmitInput): Promise<SubmitResult>
	getTask(deps: AsrHttpDeps, entry: AsrProviderEntry, taskId: string): Promise<TaskStatus>
	// Download result NGAY khi SUCCEEDED (URL provider cấp có hạn — DashScope
	// 24h) → raw provider JSON.
	fetchResult(deps: AsrHttpDeps, entry: AsrProviderEntry, url: string): Promise<unknown>
	// Pure conversion provider JSON → Transcript canonical — adapter duy nhất
	// biết shape provider (backend type không dính provider).
	normalize(provider: unknown, input: NormalizeInput): Transcript
}

// Registry — key = AsrProviderKind. Object literal mutable có chủ ý? KHÔNG —
// registry test seam qua deps.fetchImpl/mock server, không cần ghi runtime.
export const ASR_ADAPTERS: Record<AsrProviderKind, AsrAdapter> = {
	dashscope: dashscopeAsrAdapter
}
