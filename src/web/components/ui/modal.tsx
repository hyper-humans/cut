// UI primitive: Modal shell (Phase C — user-mandated convention). Anatomy theo
// ngôn ngữ UI mẫu "hypercreator": panel `rounded-2xl` trắng shadow-2xl, header
// (title + nút ×, viền đáy), body scroll nội bộ (`thin-scroll`, max-h trừ
// viewport), footer ghim đáy (viền trên, nút căn phải). Chỉ owns khung — nội
// dung do caller compose; đóng modal = unmount (caller điều kiện render) →
// <video> tự pause (spec Q11). ESC / click backdrop / nút × đều đóng.
import { useEffect, type ReactNode } from 'react'

export function Modal(props: {
	ariaLabel: string
	onClose: () => void
	// Header: title + nút × (viền đáy) — không truyền thì không có header.
	title?: string
	// Footer ghim đáy (viền trên, nội dung căn phải — hàng nút Huỷ/Xoá…).
	footer?: ReactNode
	// override width panel (mặc định max-w-sm cho confirm; play modal truyền max-w-3xl)
	className?: string
	children: ReactNode
}) {
	const { ariaLabel, onClose, title, footer, className, children } = props

	// ESC để đóng — pointer events trên backdrop + nút × là đường chính
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') onClose()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [onClose])

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={ariaLabel}
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6"
			onClick={onClose}
		>
			<div
				className={[
					// overflow-hidden: clip con về bo góc panel — không có nó thì footer
					// bg-white vuông góc sơn đè đường viền, góc dưới "thò" ra ngoài curve
					'flex max-h-[calc(100vh-3rem)] w-full flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl',
					className ?? 'max-w-sm'
				]
					.filter(Boolean)
					.join(' ')}
				onClick={(event) => event.stopPropagation()}
			>
				{title !== undefined && (
					<div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
						<h2 className="min-w-0 truncate text-base font-semibold text-slate-900">{title}</h2>
						<button
							type="button"
							onClick={onClose}
							aria-label="Đóng"
							className="cursor-pointer rounded-md px-2 py-1 text-xl leading-none text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
						>
							×
						</button>
					</div>
				)}
				<div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
				{footer !== undefined && (
					<div className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-200 bg-white px-5 py-3">
						{footer}
					</div>
				)}
			</div>
		</div>
	)
}
