// UI primitive: Button (Phase C — user-mandated convention, xem
// docs/conventions.md Code organization). Dumb + props-driven, không domain
// logic; scale compact + palette slate/indigo đồng bộ ngôn ngữ UI mẫu
// "hypercreator" (nút text-xs, hành động chính indigo đậm + shadow-sm).
//
// variant:
// - primary   — nút hành động chính (bg indigo — accent chính của app).
// - secondary — nút phụ có viền (cancel, chọn ảnh…), hover đậm viền + nền.
// - danger    — nút phá hủy điền đỏ (confirm xoá).
// - ghost     — trong suốt, chỉ màu chữ; caller TỰ thêm hover affordance
//               (hover:bg-*/hover:text-*) — không hard-code hover để caller
//               override được mà không va chạm utility (không có tailwind-merge).
// - overlay   — icon-nút nổi trên thumbnail/card (bg trắng mờ + ring, hover
//               đỏ cho hành động xoá — style riêng của nút xoá overlay).
//
// focus: primary dùng ring indigo mềm (ring-indigo-500/50), các variant khác
// dùng outline indigo (overlay dùng outline trắng — nổi trên ảnh tối) — tách
// focus class vào từng variant (không để chung BASE) để outline-none của
// primary không xung đột cascade với outline-2 của BASE.
//
// size:
// - md (mặc định) — h-8 px-3.5 text-xs, nút hành động chính (form, header).
// - sm            — px-2.5 py-1 text-xs, nút gọn trong modal/segment.
// - icon          — p-1.5 vuông icon.
// - circle        — h-8 w-8 tròn (nút overlay icon trên card).
// - none          — trần: caller tự providing display/spacing (kể cả rounding
//                   nếu cần — interactive card).
//
// rounding thuộc SIZE (shape là việc của size — md/sm/icon rounded-lg, circle
// rounded-full) chứ không BASE: không có tailwind-merge, 2 class border-radius
// cùng tồn tại trên 1 nút thì winner phụ thuộc thứ tự CSS sinh ra, không đảm
// bảo. Variant chỉ giữ màu + focus.
//
// className caller ghép CUỐI — chỉ thêm utility KHÔNG trùng lớp variant/size
// đã set (contract, không có merge lib).
import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'overlay'
export type ButtonSize = 'md' | 'sm' | 'icon' | 'circle' | 'none'

const FOCUS_OUTLINE = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500'

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
	primary:
		'bg-indigo-600 text-white shadow-sm hover:bg-indigo-700 disabled:bg-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-indigo-500/50',
	secondary: `border border-slate-300 bg-white text-slate-700 hover:border-slate-400 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 ${FOCUS_OUTLINE}`,
	danger: `bg-red-600 text-white hover:bg-red-500 disabled:bg-red-300 ${FOCUS_OUTLINE}`,
	ghost: `text-slate-500 ${FOCUS_OUTLINE}`,
	overlay:
		'bg-white/95 text-slate-800 shadow-sm ring-1 ring-slate-950/10 backdrop-blur-sm hover:bg-white hover:text-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white'
}

const SIZE_CLASSES: Record<ButtonSize, string> = {
	md: 'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold',
	sm: 'inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium',
	icon: 'inline-flex items-center justify-center rounded-lg p-1.5',
	circle: 'flex h-8 w-8 items-center justify-center rounded-full',
	none: ''
}

const BASE_CLASSES = 'cursor-pointer transition-colors disabled:cursor-not-allowed'

export function Button(props: ButtonHTMLAttributes<HTMLButtonElement> & {
	variant?: ButtonVariant
	size?: ButtonSize
}) {
	const { variant = 'primary', size = 'md', className, type = 'button', ...rest } = props
	return (
		<button
			type={type}
			className={[BASE_CLASSES, VARIANT_CLASSES[variant], SIZE_CLASSES[size], className].filter(Boolean).join(' ')}
			{...rest}
		/>
	)
}
