/**
 * 定位 / 地址解析 / POI 搜索 —— 全部走高德。
 *
 * 坐标来自自研 UTS 插件 wm-amap-location（高德定位 SDK，直接出 gcj02）；
 * 地址解析 / POI 搜索走高德「Web 服务」HTTP 接口。
 * 只用到 Web 服务 key：AMAP_WS_KEY；Android 平台 key 配在插件的 AndroidManifest 里。
 *
 * 搜索的关键取舍：
 *   place/around 只在坐标周边半径内找，手机定位一旦漂到别的区，就会返回
 *   一堆完全无关的地点（实测定位在闽侯时只返回 1 条无关结果）。
 *   所以搜索框走 place/text 做城市范围检索，不受当前坐标影响；
 *   城市名拿不到时才退回周边检索。
 */

// #ifdef APP-ANDROID
import { getLocationOnce, LocationResult } from '../uni_modules/wm-amap-location'
// #endif
import { logI, logE } from './logger'

const AMAP_WS_KEY = 'a1c7165ad45beced20b8cf8dd1f36d11'

const AMAP_BASE = 'https://restapi.amap.com/v3'

// 每页条数，高德上限 25
const PAGE_SIZE = 25

export type LocateResult = {
	ok: boolean
	address: string
	msg: string
}

/** POI 搜索结果 */
export type PoiItem = {
	name: string
	address: string
	lat: number
	lon: number
	distance: number
}

function str(v: any): string {
	if (v == null) return ''
	return v.toString()
}

function joinAddress(parts: string[]): string {
	const out: string[] = []
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i]
		if (p.length > 0 && (out.length === 0 || out[out.length - 1] !== p)) {
			out.push(p)
		}
	}
	return out.join('')
}

/** 去掉空格（含全角），高德对带空格的关键词经常直接返回 0 条 */
function stripSpaces(s: string): string {
	return s.split(' ').join('').split('　').join('').split('\t').join('')
}

function isDigitCh(ch: string): boolean {
	return ch >= '0' && ch <= '9'
}

/**
 * 清理地址文本（进入水印前统一过一遍）。
 *
 * 三步，全部来自 1021 条真实地址 + 用户标红批注的验证：
 *   1. 剥导航/方位提示括号 ——「(XX地铁站X口步行40米)」「(XX菜市场旁)」「(XX大厦东侧)」
 *      是高德塞进地址的定位提示，打在水印上纯属噪音；
 *      真实地点描述（如「(五四北院区)」）一律保留。
 *   2. 括号内容重复时删前一个括号组 —— address+POI名 拼接偶尔产生
 *      「XX(龙王头沙滩店)平潭金玉湾酒店(龙王头沙滩店)」这种重复。
 *   3. 折叠相邻重复 ——「XX医院XX医院」「起梦跨境良渚园区起梦跨境.良渚园区3幢」
 *      这类重复会让地址凭空多出一行。
 */
export function cleanAddress(addr: string): string {
	let s = addr

	// 1) 导航/方位提示括号
	let changed = true
	while (changed) {
		changed = false
		for (let i = 0; i < s.length; i++) {
			const open = s.charAt(i)
			if (open !== '(' && open !== '（') continue
			const close = open === '(' ? ')' : '）'
			const end = s.indexOf(close, i + 1)
			if (end < 0) continue

			const inner = s.substring(i + 1, end)
			const last = inner.charAt(inner.length - 1)
			const prev2 = inner.length >= 2 ? inner.charAt(inner.length - 2) : ''
			const isNav =
				(last === '米' && (isDigitCh(prev2) || inner.indexOf('步行') >= 0)) ||
				last === '旁' ||
				(last === '侧' && '东西南北'.indexOf(prev2) >= 0) ||
				(inner.charAt(0) === '近' && last !== '店')
			if (isNav) {
				s = s.substring(0, i) + s.substring(end + 1)
				changed = true
				break
			}
		}
	}

	// 2) 括号内容重复 -> 删前一个括号组
	for (let i = 0; i < s.length; i++) {
		const open = s.charAt(i)
		if (open !== '(' && open !== '（') continue
		const close = open === '(' ? ')' : '）'
		const end = s.indexOf(close, i + 1)
		if (end < 0) continue
		const inner = s.substring(i + 1, end)
		if (inner.length < 2) continue
		const rest = s.substring(0, i) + s.substring(end + 1)
		if (rest.indexOf(inner) >= 0) {
			s = rest
			break
		}
	}

	// 3) 相邻重复折叠：XYXY -> X（第二副本允许多一个标点；只折叠含中文的重复）
	let dedup = true
	while (dedup) {
		dedup = false
		for (let i = 0; i < s.length - 2; i++) {
			const maxLen = Math.min(16, Math.floor((s.length - i) / 2))
			let cut = 0
			for (let len = maxLen; len >= 3 && cut === 0; len--) {
				const a = s.substring(i, i + len)
				let hasCJK = false
				for (let k = 0; k < a.length; k++) {
					if (a.charCodeAt(k) > 127) {
						hasCJK = true
						break
					}
				}
				if (!hasCJK) continue
				const sa = stripPunct(a)
				for (let len2 = len; len2 <= len + 1 && cut === 0; len2++) {
					const b = s.substring(i + len, i + len + len2)
					if (b.length < len2) continue
					const sameExact = len2 === len && b === a
					const sameLoose = stripPunct(b) === sa && sa.length >= 5
					if (!sameExact && !sameLoose) continue
					// 折叠掉第一副本，保留第二副本（它通常来自 POI 名，含原始标点）
					s = s.substring(0, i) + s.substring(i + len)
					cut = len
				}
			}
			if (cut > 0) {
				dedup = true
				break
			}
		}
	}
	return s.trim()
}

/** 去掉地址里常见的分隔标点，用于重复文本的宽松比对 */
function stripPunct(t: string): string {
	let out = ''
	for (let i = 0; i < t.length; i++) {
		const ch = t.charAt(i)
		if (ch === '.' || ch === '·' || ch === '、' || ch === '，') continue
		out += ch
	}
	return out
}

/** 高德返回的 pois 数组统一转成 PoiItem，location 为空则丢弃 */
function parsePois(pois: any): PoiItem[] {
	const out: PoiItem[] = []
	if (pois == null) return out
	const arr = pois as any[]
	for (let i = 0; i < arr.length; i++) {
		const p = arr[i]
		const loc = str(p.location)
		const parts = loc.split(',')
		if (parts.length !== 2) continue
		out.push({
			name: str(p.name),
			address: str(p.address),
			lon: parseFloat(parts[0]),
			lat: parseFloat(parts[1]),
			distance: p.distance != null ? parseInt(str(p.distance)) : 0
		} as PoiItem)
	}
	return out
}

/**
 * 高德逆地理：坐标换中文地址。
 *
 * 注意高德的 location 是「经度,纬度」，和腾讯的「纬度,经度」正好相反，
 * 写反了会定位到地球另一端。
 *
 * extensions=all 时 formatted_address 才会带上最近的 POI 名，
 * 实测能直接返回「福建省福州市晋安区新店镇维也纳智好酒店(福州火车站北广场店)」。
 *
 * 参数顺序固定为 (lon, lat)——与高德 location 的「经度,纬度」保持一致。
 * 之前签名写成 (lat, lon) 而调用方按 (lon, lat) 传，导致经纬度对调：
 * 高德对超出范围的纬度不报错，只返回 status=1 + 空 regeocode，
 * 表现就是「定位成功但没拿到地址」。签名与 URL 同序后这类错位不可能再发生。
 */
function byAmap(lon: number, lat: number): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const url =
			AMAP_BASE + '/geocode/regeo?key=' + AMAP_WS_KEY +
			'&location=' + lon + ',' + lat +
			'&extensions=all&radius=1000'

		uni.request({
			url: url,
			method: 'GET',
			timeout: 8000,
			success: (res) => {
				const body = res.data as any
				// 高德出错时 HTTP 也是 200，必须看 status。
				// 所有失败分支都带现场数据（坐标/状态码/高德原始信息），真机 toast 直接可判，不靠猜
				logI('REGE0', '逆地理响应 http=' + str(res.statusCode) + ' loc=' + lon + ',' + lat)
				if (body == null) {
					logE('REGE0', '空响应')
					reject(new Error('地址服务异常: 空响应 http=' + str(res.statusCode)))
					return
				}
				if (str(body.status) !== '1') {
					logE('REGE0', 'status=' + str(body.status) + ' info=' + str(body.info) + ' infocode=' + str(body.infocode))
					reject(new Error('地址服务失败: info=' + str(body.info) + ', infocode=' + str(body.infocode) + ', loc=' + lon + ',' + lat))
					return
				}
				const r = body.regeocode as any
				if (r == null) {
					// status=1 但 regeocode 为空：典型于坐标无效（0,0/NaN/境外），把坐标打出来看
					logE('REGE0', 'regeocode 为空')
					reject(new Error('没拿到地址(regeocode空): loc=' + lon + ',' + lat))
					return
				}

				// 正常情况：formatted_address 已经是完整地址 + POI 名
				const fa = r.formatted_address
				if (typeof fa === 'string' && (fa as string).length > 0) {
					logI('REGE0', '地址: ' + (fa as string))
					resolve(fa as string)
					return
				}

				// 兜底：自己拼省市区镇街
				const ac = r.addressComponent as any
				if (ac != null) {
					const sn = ac.streetNumber as any
					const street = sn != null ? str(sn.street) : ''
					const num = sn != null ? str(sn.number) : ''
					const addr = joinAddress([
						str(ac.province),
						str(ac.city),
						str(ac.district),
						str(ac.township),
						street,
						num
					])
					if (addr.length > 0) {
						logI('REGE0', 'formatted_address 空，用地址组件拼出: ' + addr)
						resolve(addr)
						return
					}
				}
				logE('REGE0', '地址字段全空 fa=' + str(fa))
				reject(new Error('没拿到地址(字段空): loc=' + lon + ',' + lat + ', fa=' + str(fa)))
			},
			fail: (e) => {
				const m = str(e != null ? e.errMsg : '')
				logE('REGE0', '请求失败: ' + m)
				reject(new Error('地址服务请求失败: ' + m))
			}
		})
	})
}

/** 设备定位坐标结果（gcj02）。平台差异收敛在此：Android 走自研插件，鸿蒙走系统定位 */
export type GcjResult = {
	ok: boolean
	lat: number
	lon: number
	msg: string
}

/**
 * 拿设备当前坐标（gcj02），平台差异的唯一入口，页面不要直接碰 uni.getLocation。
 *
 * Android：自研 UTS 插件 wm-amap-location（高德定位 SDK）。
 * 鸿蒙：系统定位直出 gcj02（官方：纯血鸿蒙系统定位 wgs84/gcj02/逆地址解析全支持）。
 */
export function getGcjCoords(source: string, onResult: (r: GcjResult) => void): void {
	logI('LOC', '开始定位 (' + source + ')')
	// #ifdef APP-ANDROID
	getLocationOnce((res: LocationResult) => {
		if (res.ok) {
			logI('LOC', '定位成功 lat=' + res.lat.toString() + ' lon=' + res.lon.toString())
		} else {
			logE('LOC', '定位失败: ' + res.msg)
		}
		const r = { ok: res.ok, lat: res.lat, lon: res.lon, msg: res.msg } as GcjResult
		onResult(r)
	})
	// #endif
	// #ifdef APP-HARMONY
	uni.getLocation({
		type: 'gcj02',
		isHighAccuracy: true,
		success: (pos) => {
			logI('LOC', '定位成功(系统) lat=' + pos.latitude.toString() + ' lon=' + pos.longitude.toString())
			const r = { ok: true, lat: pos.latitude, lon: pos.longitude, msg: '' } as GcjResult
			onResult(r)
		},
		fail: (e) => {
			const m = str(e != null ? e.errMsg : '定位失败')
			logE('LOC', '定位失败(系统): ' + m)
			const r = { ok: false, lat: 0, lon: 0, msg: m } as GcjResult
			onResult(r)
		}
	})
	// #endif
}

/** 定位并解析地址（主页面「定位」按钮用）。坐标来自 getGcjCoords，地址解析走高德 Web */
export function locate(): Promise<LocateResult> {
	return new Promise<LocateResult>((resolve) => {
		getGcjCoords('主页面', (res: GcjResult) => {
			if (!res.ok) {
				resolve({ ok: false, address: '', msg: res.msg })
				return
			}
			byAmap(res.lon, res.lat)
				.then((addr) => {
					resolve({ ok: true, address: cleanAddress(addr), msg: '' })
				})
				.catch((e: Error) => {
					resolve({ ok: false, address: '', msg: e.message })
				})
		})
	})
}

/**
 * 两点间距离（米），球面公式。
 *
 * 高德返回的 distance 是「相对搜索中心」的，不是相对用户位置，
 * 列表里要显示「离我多远」就必须自己算。
 */
export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const R = 6371000
	const rad = Math.PI / 180
	const dLat = (lat2 - lat1) * rad
	const dLon = (lon2 - lon1) * rad
	const s1 = Math.sin(dLat / 2)
	const s2 = Math.sin(dLon / 2)
	const a = s1 * s1 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * s2 * s2
	return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

/** 统一发请求：高德并发超限（infocode 10021）时等 500ms 重试一次 */
function amapGetJson(url: string, retry: boolean): Promise<any> {
	return new Promise<any>((resolve, reject) => {
		uni.request({
			url: url,
			method: 'GET',
			timeout: 8000,
			success: (res) => {
				const body = res.data as any
				if (body == null) {
					reject(new Error('搜索无响应'))
					return
				}
				if (str(body.infocode) === '10021' && retry) {
					setTimeout(() => {
						amapGetJson(url, false)
							.then((b) => resolve(b))
							.catch((e: Error) => reject(e))
					}, 500)
					return
				}
				if (str(body.status) !== '1') {
					reject(new Error(str(body.info)))
					return
				}
				resolve(body)
			},
			fail: () => {
				reject(new Error('网络请求失败'))
			}
		})
	})
}

/** 输入提示的 tips 数组转 PoiItem：没有坐标的（行政区之类）直接丢掉 */
function parseTips(tips: any): PoiItem[] {
	const out: PoiItem[] = []
	if (tips == null) return out
	const arr = tips as any[]
	for (let i = 0; i < arr.length; i++) {
		const t = arr[i]
		const loc = t.location
		// 有的提示只给行政区名，location 是空数组，这种用不了
		if (loc == null || typeof loc !== 'string') continue
		const parts = (loc as string).split(',')
		if (parts.length !== 2) continue

		const district = str(t.district)
		const addr = str(t.address)
		let full = addr
		if (district.length > 0 && addr.indexOf(district) < 0) full = district + addr

		out.push({
			name: str(t.name),
			address: full,
			lon: parseFloat(parts[0]),
			lat: parseFloat(parts[1]),
			distance: 0
		} as PoiItem)
	}
	return out
}

/**
 * 输入提示：专门给「边输边出结果」用。
 *
 * 实测比 place/text 准得多：
 *   「福州市中」→ 福州市中医院排第一（place/text 前两条是福州第四中学、福州市中心）
 *   「酒店」→ 附近的三坊七巷全季、南门兜亚朵（place/text 给的是 65 公里外的平潭岛）
 *
 * 不限定城市，全国都能搜（「天安门」能搜到北京的结果）；
 * 传 location 只是让附近的排在前面，不会把范围限制住。
 */
function amapInputTips(keyword: string, lat: number, lon: number): Promise<PoiItem[]> {
	let url =
		AMAP_BASE + '/assistant/inputtips?key=' + AMAP_WS_KEY +
		'&keywords=' + encodeURIComponent(keyword) + '&datatype=poi'

	// 有坐标就带上，用来给附近的加权；没坐标也能搜，只是少了距离偏好
	if (lat !== 0 || lon !== 0) {
		url += '&location=' + lon + ',' + lat
	}

	return amapGetJson(url, true).then((body) => parseTips(body.tips))
}

/** 城市范围文本检索：按名称匹配，不受当前坐标限制 */
function amapText(keyword: string): Promise<PoiItem[]> {
	const url =
		AMAP_BASE + '/place/text?key=' + AMAP_WS_KEY +
		'&keywords=' + encodeURIComponent(keyword) +
		'&offset=' + PAGE_SIZE + '&page=1&extensions=base'

	return amapGetJson(url, true).then((body) => parsePois(body.pois))
}

/** 周边检索：半径 50km，只在拿不到城市名时当兜底 */
function amapAround(keyword: string, lat: number, lon: number): Promise<PoiItem[]> {
	const url =
		AMAP_BASE + '/place/around?key=' + AMAP_WS_KEY +
		'&location=' + lon + ',' + lat +
		'&keywords=' + encodeURIComponent(keyword) +
		'&radius=50000&offset=' + PAGE_SIZE + '&page=1&extensions=base'

	return amapGetJson(url, true).then((body) => parsePois(body.pois))
}

/**
 * 搜索地点，全国范围，不合并、不过滤、不分页。
 *
 * 先走输入提示（最准），没有再退回文本检索，最后退回周边。
 */
export function searchPlaces(keyword: string, lat: number, lon: number): Promise<PoiItem[]> {
	const kw = stripSpaces(keyword.trim())
	logI('SRCH', '搜索: ' + kw + (lat !== 0 || lon !== 0 ? ' (带定位加权)' : ''))

	return amapInputTips(kw, lat, lon).then((tips) => {
		if (tips.length > 0) {
			logI('SRCH', '输入提示 ' + tips.length.toString() + ' 条')
			return tips
		}
		logI('SRCH', '输入提示 0 条，退回文本检索')
		return amapText(kw).then((list) => {
			if (list.length > 0) {
				logI('SRCH', '文本检索 ' + list.length.toString() + ' 条')
				return list
			}
			logI('SRCH', '文本检索 0 条' + (lat === 0 && lon === 0 ? '（无坐标，结束）' : '，退回周边检索'))
			if (lat === 0 && lon === 0) return list
			return amapAround(kw, lat, lon).then((around) => {
				logI('SRCH', '周边检索 ' + around.length.toString() + ' 条')
				return around
			})
		})
	})
}
