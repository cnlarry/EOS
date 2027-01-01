import { useId } from 'react'

/**
 * EOS 品牌标记：圆角方形底 + 几何「E」，侧栏与登录页共用。
 * - tone="brand"（默认）：品牌蓝渐变底 + 白 E，用于白色/浅色界面；
 * - tone="light"：白底 + 品牌蓝 E，用于深蓝品牌背景（登录页左侧）。
 * 纯装饰（aria-hidden），品牌名称由调用方以文本给出。
 */
export function BrandMark({
  size = 36,
  tone = 'brand',
  className = '',
}: {
  size?: number
  tone?: 'brand' | 'light'
  className?: string
}) {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <svg
      className={['erp-brand-mark', className].filter(Boolean).join(' ')}
      width={size}
      height={size}
      viewBox="0 0 40 40"
      aria-hidden="true"
      focusable="false"
    >
      {tone === 'brand' ? (
        <>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#3a86df" />
              <stop offset="1" stopColor="#1656a8" />
            </linearGradient>
          </defs>
          <rect width="40" height="40" rx="10" fill={`url(#${gradientId})`} />
          <path d="M12.5 11H27.5V15H17.1V18.1H26V21.9H17.1V25H27.5V29H12.5Z" fill="#fff" />
        </>
      ) : (
        <>
          <rect width="40" height="40" rx="10" fill="#fff" />
          <path d="M12.5 11H27.5V15H17.1V18.1H26V21.9H17.1V25H27.5V29H12.5Z" fill="#1656a8" />
        </>
      )}
    </svg>
  )
}
