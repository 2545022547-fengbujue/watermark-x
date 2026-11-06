/**
 * 页面间传值。
 *
 * uni-app x 没有 $emit/$on，返回上一页也拿不到 eventChannel，
 * 所以用模块级变量中转：选点页写入，主页面 onShow 时取走并清空。
 */

export type MapPickResult = {
	has: boolean
	address: string
}

export const mapPick: MapPickResult = {
	has: false,
	address: ''
}

export function takeMapPick(): string {
	if (!mapPick.has) return ''
	const a = mapPick.address
	mapPick.has = false
	mapPick.address = ''
	return a
}
