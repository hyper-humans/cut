import { Icon as IconifyIcon, iconLoaded, type IconProps } from '@iconify/react'
import { useState } from 'react'

type AppIconProps = Omit<IconProps, 'onLoad'> & {
	// Kích thước KHUNG wrapper, áp cho cả width & height (mặc định '1em' để scale
	// theo font-size); width/height truyền riêng sẽ ghi đè từng chiều — dùng cho
	// icon không vuông. % resolve MỘT LẦN trên khung cha (vd '50%' của box cha) —
	// svg luôn lấp đầy khung nên % không bao giờ bị nhân đôi (double-scale).
	size?: IconProps['width']
}

// Icon mặc định của dự án — bọc `Icon` của @iconify/react (load data từ Iconify API/CDN).
// Bộ icon chuẩn của app là SOLAR (prefix `solar:*`, style `-linear` cho icon
// thường / `-bold` cho điểm nhấn) — đừng trộn bộ khác (cũ là lucide:*, đã bỏ).
// Vì data về không đồng bộ, component luôn reserve chỗ sẵn qua width/height của wrapper
// và render 1 skeleton cùng kích thước cho tới khi icon sẵn sàng → không nhấp nháy, không nhảy layout.
export function Icon({ icon, size = '1em', width, height, className, style, ...rest }: AppIconProps) {
	// width/height của Iconify nhận cả null — coi null như không đặt
	const w = width ?? size
	const h = height ?? size

	// Icon dạng object có data sẵn nên render được ngay; icon dạng string phải load qua API.
	// `iconLoaded()` check sync storage toàn cục — icon đã load lần nào thì hiện ngay, không skeleton.
	const isNamed = typeof icon === 'string'
	const [prevIcon, setPrevIcon] = useState(icon)
	const [loaded, setLoaded] = useState(!isNamed || iconLoaded(icon))
	// Đổi icon giữa chừng: tính lại `loaded` ngay trong render theo pattern chuẩn của React
	if (icon !== prevIcon) {
		setPrevIcon(icon)
		setLoaded(!isNamed || iconLoaded(icon))
	}

	// Wrapper = khung reserve chỗ đúng kích thước `size`; svg LUÔN lấp đầy khung
	// (width/height 100%) nên `size` chỉ resolve một lần — không còn trường hợp
	// % bị scale kép (trước đây wrapper 60% + svg 60% của wrapper → ~36% quá nhỏ
	// và lệch). Icon không vuông: svg letterbox centered (preserveAspectRatio
	// mặc định xMidYMid) — giống hệt khi trước đây svg nhận width/height riêng.
	// items/justify-center là no-op khi svg tràn khung nhưng giữ cho skeleton
	// absolute inset-0 và mọi trường hợp khác luôn centered.
	return (
		<span className="relative inline-flex shrink-0 items-center justify-center" style={{ width: w, height: h, ...style }}>
			<IconifyIcon
				{...rest}
				icon={icon}
				width="100%"
				height="100%"
				// Giấu icon tới khi data sẵn sàng để không pop-in đè lên skeleton
				className={`${loaded ? '' : 'opacity-0'} transition-opacity duration-150 ${className ?? ''}`}
				// `onLoad` chỉ fire với icon load từ API (icon cached không fire) —
				// trường hợp cached đã được che bởi `iconLoaded()` lúc mount
				onLoad={() => setLoaded(true)}
			/>
			{!loaded && (
				<span
					aria-hidden="true"
					className="absolute inset-0 animate-pulse rounded-sm bg-current opacity-10"
				/>
			)}
		</span>
	)
}
