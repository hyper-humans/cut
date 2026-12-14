// Helpers UI dùng chung 3 section của Settings — ngôn ngữ "hypercreator" của
// app: khối trắng viền slate-200 trên canvas slate-50, icon chip indigo-50,
// badge mono, footer ghim đáy (status trái + nút Save phải). Dumb — không state
// (trừ SecretInput: state reveal thuần UI).
import { useState, type ReactNode } from 'react'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'

// Card 1 section: header (icon chip + title + badge count + note), body,
// footer ghim đáy (status banner / hint trái, action phải).
export function SectionCard(props: {
	icon: string
	title: string
	badge?: string
	note: string
	children: ReactNode
	footer?: ReactNode
}) {
	return (
		<section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
			<header className="flex items-center gap-3 border-b border-slate-100 px-5 py-4">
				<span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
					<Icon icon={props.icon} size={20} />
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex items-baseline gap-2">
						<h2 className="text-sm font-semibold text-slate-900">{props.title}</h2>
						{props.badge && (
							<span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-500">
								{props.badge}
							</span>
						)}
					</div>
					<p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">{props.note}</p>
				</div>
			</header>
			<div className="space-y-3 p-5">{props.children}</div>
			{props.footer && (
				<div className="flex items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/60 px-5 py-3">
					{props.footer}
				</div>
			)}
		</section>
	)
}

// Footer trái: banner trạng thái gọn (inline, không full-width) — lỗi đỏ,
// thành công xanh nhạt; không có gì → hint tĩnh. aria-live để screen reader
// đọc kết quả save mà không cần focus.
export function FooterStatus(props: { status: { kind: 'error' | 'success'; message: string } | null; hint: string }) {
	if (props.status?.kind === 'error') {
		return (
			<p aria-live="polite" className="min-w-0 truncate text-[12px] font-medium text-red-600" title={props.status.message}>
				{props.status.message}
			</p>
		)
	}
	if (props.status?.kind === 'success') {
		return (
			<p aria-live="polite" className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-emerald-600">
				<Icon icon="solar:check-circle-linear" size={14} />
				<span className="min-w-0 truncate">{props.status.message}</span>
			</p>
		)
	}
	return <p className="min-w-0 truncate text-[12px] text-slate-400">{props.hint}</p>
}

// Field row: label + control + hint ngắn. className đặt span grid của caller.
export function Field(props: { label: string; hint?: string; className?: string; children: ReactNode }) {
	return (
		<label className={`block ${props.className ?? ''}`}>
			<span className="mb-1 block text-[12px] font-medium text-slate-600">{props.label}</span>
			{props.children}
			{props.hint && <span className="mt-1 block text-[12px] leading-snug text-slate-400">{props.hint}</span>}
		</label>
	)
}

// Card 1 entry trong body — nền tinted nhẹ nổi trên body trắng. Hàng đầu chỉ
// có actions (defaultSlot + nút xoá icon) căn phải; fields nằm dưới. defaultSlot
// là chỗ caller đặt badge "mặc định" / nút "Đặt làm mặc định".
export function EntryCard(props: { onRemove: () => void; defaultSlot?: ReactNode; children: ReactNode }) {
	return (
		<div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
			<div className="mb-3 flex items-center justify-end gap-1.5">
				{props.defaultSlot}
				<Button
					variant="ghost"
					size="icon"
					aria-label="Xoá entry"
					title="Xoá entry này"
					className="rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"
					onClick={props.onRemove}
				>
					<Icon icon="solar:trash-bin-trash-linear" size={15} />
				</Button>
			</div>
			<div className="grid grid-cols-12 gap-3">{props.children}</div>
		</div>
	)
}

// Nút thêm — dashed full-width, cùng ngôn ngữ empty-state của app. icon tùy
// chọn (mặc định dấu cộng) để các nút dashed cùng hàng trong thấy nhất quán
// (cao độ, chữ, hover).
export function AddCard(props: { label: string; onClick: () => void; icon?: ReactNode }) {
	return (
		<button
			type="button"
			onClick={props.onClick}
			className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-slate-300 bg-white py-2.5 text-xs font-medium text-slate-500 transition-colors hover:border-indigo-300 hover:bg-indigo-50/40 hover:text-indigo-600"
		>
			{props.icon ?? <Icon icon="solar:add-linear" size={16} />}
			{props.label}
		</button>
	)
}

// Input secret (API key) — mask password, nút mắt reveal. Mặc định ẩn để tránh
// shoulder-surf; giá trị vẫn plaintext phía client/server (tool cá nhân,
// GET config cũng trả plaintext — quyết định của backend, không đổi ở đây).
export function SecretInput(props: { value: string; onChange: (value: string) => void; placeholder?: string }) {
	const [revealed, setRevealed] = useState(false)
	const toggleLabel = revealed ? 'Ẩn giá trị' : 'Hiện giá trị'
	return (
		<div className="relative">
			<Input
				type={revealed ? 'text' : 'password'}
				value={props.value}
				onChange={(e) => props.onChange(e.target.value)}
				placeholder={props.placeholder}
				autoComplete="new-password"
				// leading-5 khớp line-height của text-sm — input mono cùng chiều cao
				// với input thường đứng cạnh (text-[12px] không đè line-height).
				className="pr-9 font-mono text-[12px] leading-5"
			/>
			<button
				type="button"
				onClick={() => setRevealed((v) => !v)}
				aria-label={toggleLabel}
				title={toggleLabel}
				className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
			>
				<Icon icon={revealed ? 'solar:eye-closed-linear' : 'solar:eye-linear'} size={15} />
			</button>
		</div>
	)
}

// Banner lỗi block (catalog modal / load lỗi trang) — giữ cho case cần nổi bật
// ngoài footer.
export function StatusBanner(props: { kind: 'error' | 'success'; message: string }) {
	return (
		<p
			className={`rounded-lg border px-3 py-2 text-[12px] font-medium ${
				props.kind === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-emerald-200 bg-emerald-50 text-emerald-700'
			}`}
		>
			{props.message}
		</p>
	)
}
