/**
 * 页面间传值。
 *
 * uni-app x 没有 $emit/$on，返回上一页也拿不到 eventChannel，
 * 所以用模块级变量中转：选点页写入，主页面 onShow 时取走并清空。
 */

export type MapPickResult = {
	has: boolean
	address: string
	/** 选中 POI 的坐标（gcj02）。EXIF GPS 与水印地点用它，避免坐标用完即丢 */
	lat: number
	lon: number
}

export const mapPick: MapPickResult = {
	has: false,
	address: '',
	lat: 0,
	lon: 0
}

/** 取走选点结果并清空。没选过返回 has=false，其余字段无意义 */
export function takeMapPick(): MapPickResult {
	if (!mapPick.has) {
		const none = { has: false, address: '', lat: 0, lon: 0 } as MapPickResult
		return none
	}
	const r = { has: true, address: mapPick.address, lat: mapPick.lat, lon: mapPick.lon } as MapPickResult
	mapPick.has = false
	mapPick.address = ''
	mapPick.lat = 0
	mapPick.lon = 0
	return r
}
