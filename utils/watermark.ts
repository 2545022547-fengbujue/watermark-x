/**
 * 水印相关的格式化工具（uni-app x 版）
 *
 * 绘制不在这里做：uni-app x 的 App 端用 view 截图（takeSnapshot）出图，
 * 排版由页面里的 CSS 决定，所见即所得，不必用 canvas 再重绘一遍。
 */

function p2(n: number): string {
	return n < 10 ? '0' + n.toString() : n.toString()
}

/** 2026.11.05 */
export function formatDate(d: Date): string {
	return d.getFullYear().toString() + '.' + p2(d.getMonth() + 1) + '.' + p2(d.getDate())
}

/** 22:30 */
export function formatTime(d: Date): string {
	return p2(d.getHours()) + ':' + p2(d.getMinutes())
}

/** 星期四 */
export function formatWeek(d: Date): string {
	const names = ['日', '一', '二', '三', '四', '五', '六']
	return '星期' + names[d.getDay()]
}

/** 给 picker 用：YYYY-MM-DD */
export function toDateValue(d: Date): string {
	return d.getFullYear().toString() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
}
