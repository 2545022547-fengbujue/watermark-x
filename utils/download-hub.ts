import { ref } from 'vue'
import { logI, logW, logE } from './logger'
import type { UpdateInfo } from './updater'
// #ifdef APP-ANDROID
import { updateDownloadNotification, cancelDownloadNotification, openExternalUrl, apkCacheSweep, startupSweep } from '../uni_modules/wm-amap-location'
// #endif
// #ifdef APP-HARMONY
import { hmCleanCache, hmCacheStat, hmStartupSweep } from '../uni_modules/wm-hm-compose'
// #endif

/**
 * 更新包下载：状态与任务都集中在这里，页面只负责渲染进度弹层。
 * 放在独立模块是因为「启动自动检测」和「手动点检测」两条入口都要用同一套 UI。
 *
 * 交互参考主流应用更新器：进度条 + 已下载/总大小 + 速度，另有「后台运行」和「取消」。
 * timeout 取 8 分钟——25MB 在 100-300KB/s 的手机网络下约 1.5-8 分钟，
 * 4 分钟实测不够（1.1.2 发版时用户下载超时失败），太短会误杀。
 *
 * 下载落盘（2026-11-15 修存储膨胀）：必须指定 filePath 固定到
 * USER_DATA_PATH/updater/update.apk。不指定时 uni.downloadFile 落到内部临时目录且
 * 安装后永不清理——每次更新残留 ~25MB，十几轮更新累计数百 MB（用户实测缓存 548MB）。
 * 固定路径 = 覆盖式下载，天然不累积；下载前再清一次目录兜底失败残片。
 *
 * 双通道重试（2026-11-16 用户实测「下载一直 0%，连速度都不出」）：现场是一个字节都没
 * 收到，且进度回调与失败回调都没来——说明请求没跑起来而不是下载慢。因此加 12s 无字节
 * 看门狗：第一次（固定路径）拿不到字节就自动换「不指定 filePath」再试一次，两次都不行
 * 才判定线路不通，露出「浏览器下载」按钮（系统浏览器有断点续传，是最后可靠通道）。
 */
export const dlVisible = ref(false)
export const dlPercent = ref(0)
export const dlSizeText = ref('')
export const dlSpeedText = ref('')
/** 弹层底部小字：重试/无数据/失败原因，正常下载时为空 */
export const dlHint = ref('')
/** 两次尝试都拿不到字节 → 视为线路不通，弹层按钮切成「浏览器下载」 */
export const dlStalled = ref(false)

const APK_DIR = uni.env.USER_DATA_PATH + '/updater'
const APK_PATH = APK_DIR + '/update.apk'

/** 12s 内一个字节都没进来就判定这条通道不通（正常网络首个进度事件在 1s 内） */
const STALL_MS = 12000
/** 最多两次尝试：1=固定路径，2=系统临时目录 */
const MAX_ATTEMPT = 2

let task: DownloadTask | null = null
let aborted = false
let lastMs = 0
let lastBytes = 0
/** 是否收到过任何非零字节，仅用于日志区分「没连上」和「下载慢」 */
let gotBytes = false
/**
 * 最后一次字节增长的时刻。看门狗用它判定「停滞」，而不是「是否收到过字节」。
 *
 * 旧版判据 lastBytes > 0：只要收到过一字节（CDN 回源头部的几 KB 也算），
 * 之后哪怕彻底停滞也永不换通道 —— 表现为发版后第一次下载新 APK 时进度卡 0、
 * 重试和清数据都无效（每次都是同一段回源字节）。改成心跳后，只要 STALL_MS 内
 * 字节没增长就判定停滞、换通道，才覆盖「收到几字节后卡死」这一类。
 */
let lastProgressMs = 0
let stallTimer: number | null = null
let attempt = 0
/**
 * 每次尝试分配唯一序号。
 *
 * 底层 downloadFile 的 abort() = OkHttp call.cancel()，会触发 onFailure → onComplete，
 * 而 onComplete 经 Handler 异步投递主线程（javap 验证 5.36 SDK 字节码）。
 * 看门狗 abort 旧任务后立刻启动新任务，旧任务的 fail 回调随后才到；
 * 若回调不校验身份，就会 hideLayer() 把新任务 abort、并清掉新看门狗 —— 表现为进度卡 0。
 */
let taskSeq = 0
let curInfo: UpdateInfo | null = null
/** 用户点了「后台运行」：重试时不要再把弹层弹回来 */
let bgMode = false

/** 下载中（供页面判断是否需要提示已在后台运行） */
export function isDownloading(): boolean {
	return task != null
}

function mb(bytes: number): string {
	return (bytes / 1048576).toFixed(1)
}

function stopTask(): void {
	if (task != null) {
		try {
			task.abort()
		} catch (e) {
			// 任务已结束时 abort 会失败，忽略
		}
		task = null
	}
}

function clearStallTimer(): void {
	if (stallTimer != null) {
		clearTimeout(stallTimer)
		stallTimer = null
	}
}

function hideLayer(): void {
	stopTask()
	clearStallTimer()
	dlVisible.value = false
	// #ifdef APP-ANDROID
	cancelDownloadNotification()
	// #endif
}

/** 取消下载：中断任务并关闭弹层 */
export function cancelDownload(): void {
	aborted = true
	bgMode = false
	hideLayer()
	logI('UPD', '用户取消下载')
	uni.showToast({ title: '已取消', icon: 'none', duration: 1200 })
}

/** 后台运行：只收弹层，下载继续，完成后照常拉起安装器 */
export function runInBackground(): void {
	bgMode = true
	dlVisible.value = false
	logI('UPD', '下载转后台运行')
	uni.showToast({ title: '后台下载中', icon: 'none', duration: 1200 })
}

/**
 * 用系统浏览器下载。两处入口共用：
 *   1) 更新弹层直接选「浏览器下载」——传 info，不必先启动应用内下载任务；
 *   2) 进度弹层两次尝试都无字节时的兜底按钮——沿用 curInfo。
 */
export function downloadInBrowser(info?: UpdateInfo): void {
	const url = (info != null && info.url.length > 0) ? info.url : (curInfo != null ? curInfo.url : '')
	if (url.length === 0) return
	// #ifdef APP-ANDROID
	const ok = openExternalUrl(url)
	logI('UPD', '浏览器下载: ' + (ok ? '已拉起' : '拉起失败') + ' ' + url)
	hideLayer()
	if (!ok) {
		uni.showToast({ title: '没有可用的浏览器', icon: 'none', duration: 1800 })
	}
	// #endif
}

/** 开始下载更新包（同一时间只允许一个任务） */
export function startDownload(info: UpdateInfo): void {
	aborted = false
	bgMode = false
	attempt = 0
	curInfo = info
	attemptDownload()
}

function attemptDownload(): void {
	stopTask()
	clearStallTimer()
	const info = curInfo
	if (info == null) return
	attempt += 1
	const mySeq = ++taskSeq
	const useFixedPath = attempt === 1
	if (!bgMode) dlVisible.value = true
	dlPercent.value = 0
	dlSizeText.value = ''
	dlSpeedText.value = ''
	dlHint.value = attempt > 1 ? '正在重试（换临时目录）' : ''
	dlStalled.value = false
	lastMs = Date.now()
	lastBytes = 0
	gotBytes = false
	lastProgressMs = Date.now()
	if (useFixedPath) cleanStaleApk()
	// 重试时加随机参数：绕开可能卡住的 CDN 边缘缓存条目（同 URL 换连接不一定换节点）
	const url = attempt > 1
		? info.url + (info.url.indexOf('?') >= 0 ? '&' : '?') + 'r=' + Date.now().toString()
		: info.url
	logI('UPD', '开始下载#' + attempt + ': ' + url + (useFixedPath ? ' -> ' + APK_PATH : ' -> 临时目录'))

	// 通知栏进度条是「后台运行」的唯一可见入口。已授权时系统不弹框、零打扰；
	// 首次下载会请求一次 POST_NOTIFICATIONS（Android 13+ 必需），拒绝不阻塞下载
	if (attempt === 1) {
		uni.requestSystemPermission({
			permissions: ['android.permission.POST_NOTIFICATIONS'],
			success: (res) => {
				logI('UPD', '通知权限 granted=' + res.grantedList.length.toString())
			},
			fail: (_err) => {
				logW('UPD', '通知权限请求失败')
			}
		})
	}

	armStallTimer()

	let t: DownloadTask | null = null
	try {
		if (useFixedPath) {
			t = uni.downloadFile({
				url: url,
				filePath: APK_PATH,
				timeout: 480000,
				success: (res) => {
					if (mySeq !== taskSeq) return
					onSuccess(res.statusCode, res.tempFilePath)
				},
				fail: (err) => {
					if (mySeq !== taskSeq) return
					onFail(err.errMsg)
				}
			})
		} else {
			t = uni.downloadFile({
				url: url,
				timeout: 480000,
				success: (res) => {
					if (mySeq !== taskSeq) return
					onSuccess(res.statusCode, res.tempFilePath)
				},
				fail: (err) => {
					if (mySeq !== taskSeq) return
					onFail(err.errMsg)
				}
			})
		}
	} catch (e) {
		logE('UPD', 'downloadFile 调用异常: ' + String(e))
		if (mySeq === taskSeq) onFail('调用异常')
		return
	}

	task = t
	if (t == null) {
		logE('UPD', 'downloadFile 未返回任务对象')
		return
	}
	t.onProgressUpdate((p) => {
		// 旧任务的迟到进度事件不能覆盖新任务的界面（底层 abort 的回调是异步投递的）
		if (mySeq !== taskSeq) return
		const written = p.totalBytesWritten
		const expected = p.totalBytesExpectedToWrite
		// 只有真的收到字节才算「连上了」。底层在响应头到达、body 未开始时会发一次
		// written=0 的进度事件；若把它当成有字节，看门狗就永远不换通道，进度卡 0 死等。
		// 发版后第一次下载新 APK 要触发 CDN 回源，正是最容易出这种状态的时候。
		if (!gotBytes && written > 0) {
			gotBytes = true
			logI('UPD', '首个有字节的进度事件 ' + written.toString() + '/' + expected.toString() + ' 字节')
		}
		// 百分比只保留一位小数，界面上不需要更细的精度
		dlPercent.value = Math.round(p.progress * 10) / 10
		dlSizeText.value = mb(written) + ' / ' + mb(expected) + ' MB'
		dlHint.value = ''
		const now = Date.now()
		// 字节真的增长了才刷新心跳（used > 上次记录）。用 gotBytes 那个「非零」判断不够：
		// 首字节到达后再无进展，看门狗也必须能识别为停滞。
		if (written > lastBytes) lastProgressMs = now
		const dt = now - lastMs
		if (dt >= 500) {
			const kbps = (written - lastBytes) / 1024 / (dt / 1000)
			if (kbps > 0) dlSpeedText.value = Math.round(kbps).toString() + ' KB/s'
			lastMs = now
			lastBytes = written
			// #ifdef APP-ANDROID
			// 通知栏进度条 0.5s 一次节流更新（same id notify = 原位刷新）
			updateDownloadNotification(p.progress, dlSizeText.value)
			// #endif
		}
	})
}

/** 看门狗：STALL_MS 内没有任何字节就换通道，两次都不行才露出浏览器入口 */
function armStallTimer(): void {
	const n = attempt
	stallTimer = setTimeout(() => {
		stallTimer = null
		if (aborted) return
		// 心跳判据：STALL_MS 内字节还在增长就重新武装看门狗继续等；一次都没增长才换通道。
		// 不能用「是否收到过字节」（gotBytes/lastBytes）：发版后 CDN 回源常先吐几 KB 就停住，
		// 那种「收到过但停滞」正是进度卡 0 的真凶，用 gotBytes 会被永久放行。
		if (Date.now() - lastProgressMs < STALL_MS) {
			armStallTimer()
			return
		}
		logW('UPD', '第 ' + n.toString() + ' 次尝试 ' + (STALL_MS / 1000).toString() + 's 字节无增长')
		if (n < MAX_ATTEMPT) {
			stopTask()
			attemptDownload()
			return
		}
		dlStalled.value = true
		dlHint.value = '连不上下载服务器'
		if (!bgMode) dlVisible.value = true
		logE('UPD', '两次尝试均无字节，等待用户改用浏览器')
	}, STALL_MS)
}

function onSuccess(statusCode: number, filePath: string): void {
	hideLayer()
	if (statusCode !== 200) {
		logE('UPD', '下载失败 http=' + statusCode.toString())
		uni.showToast({ title: '下载失败', icon: 'none', duration: 1800 })
		return
	}
	logI('UPD', '下载完成，拉起安装器')
	install(filePath)
}

function onFail(errMsg: string): void {
	hideLayer()
	if (aborted) return
	logE('UPD', '下载失败: ' + (errMsg.length > 0 ? errMsg : '未知错误'))
	// 失败但还没用尽通道：立刻换下一条通道重试，不打扰用户
	if (attempt < MAX_ATTEMPT && !dlStalled.value) {
		attemptDownload()
		return
	}
	dlStalled.value = true
	dlHint.value = '下载出错'
	if (!bgMode) dlVisible.value = true
	uni.showToast({ title: '下载失败', icon: 'none', duration: 1800 })
}

/**
 * 清理更新残留 APK。
 *
 * 触发时机（用户 2026-11-15 要求「安装完即删」的落地方式）：
 * 1. 新版本首次启动（App onLaunch，atLaunch=true）——覆盖安装必然重启应用，此刻上次下载的
 *    安装包已装完，立即删除（安装器读文件期间物理上不能删，这是最早可靠时机）；
 * 2. 每次开始下载前——兜底清理失败残片。
 *
 * 2026-11-16 修：只扫 USER_DATA_PATH/updater 与 TEMP_PATH 顶层是不够的。
 * uni.downloadFile 无论是否传 filePath，都先在 externalCacheDir/uni-download/
 * 写临时文件再拷到目标路径，这份副本 25MB/次且框架不清——用户实测 APK 仍在累积。
 * 该目录 JS 拿不到，交给原生 apkCacheSweep 递归扫（私有目录，不需要存储权限）。
 *
 * 2026-11-18 扩围：扫的不再只有 .apk。水印合成的中间图（wm_compose_*）每保存一张
 * 就留一份全尺寸 JPEG，之前从不回收，几十张就是几百 MB。启动时额外连带上一会话
 * 遗留的相机快照（wm_shot_*）——那时没有任何照片被引用，删了不影响界面。
 */
export function cleanStaleApk(atLaunch: boolean = false): void {
	// #ifdef APP-ANDROID
	const raw = atLaunch ? startupSweep() : apkCacheSweep(true)
	const parts = raw.split(',')
	if (parts.length === 2) {
		const bytes = parseInt(parts[0])
		const count = parseInt(parts[1])
		if (!isNaN(count) && count > 0 && !isNaN(bytes)) {
			logI('UPD', '已清理缓存残留 ' + count.toString() + ' 个 (' + mb(bytes) + ' MB)')
		}
	}
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 可清，对应的是合成中间图与上一会话遗留的快照
	if (atLaunch) {
		const n = hmStartupSweep()
		if (n > 0) logI('UPD', '启动清理鸿蒙缓存 ' + n.toString() + ' 个文件')
	}
	// #endif
	// #ifdef APP-ANDROID
	const fsm = uni.getFileSystemManager()
	// 固定下载目录：全清（固定路径覆盖式下载，目录里只可能有失败残片）
	try {
		const names = fsm.readdirSync(APK_DIR)
		for (const name of names) {
			try {
				fsm.unlinkSync(APK_DIR + '/' + name)
			} catch (e) {
				// 单个文件删除失败不阻塞
			}
		}
		if (names.length > 0) logI('UPD', '已清理更新残留 ' + names.length.toString() + ' 项')
	} catch (e) {
		// 目录不存在 = 无残留，正常
	}
	// #endif
}

/** 当前私有目录里的更新包残留（字节 / 个数），供设置页显示 */
export const cacheBytes = ref(0)
export const cacheCount = ref(0)

/** 重新统计残留占用（不删除） */
export function refreshCacheStat(): void {
	// #ifdef APP-ANDROID
	const parts = apkCacheSweep(false).split(',')
	if (parts.length !== 2) return
	const bytes = parseInt(parts[0])
	const count = parseInt(parts[1])
	cacheBytes.value = isNaN(bytes) ? 0 : bytes
	cacheCount.value = isNaN(count) ? 0 : count
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 残留，统计的是合成中间图与临时文件。
	// 不接这一段的话（stat 恒为 0）设置页会一直显示「干净」，
	// 用户点清理却真删掉了文件，属于自相矛盾。
	const hp = hmCacheStat().split(',')
	if (hp.length !== 2) return
	const hb = parseInt(hp[0])
	const hc = parseInt(hp[1])
	cacheBytes.value = isNaN(hb) ? 0 : hb
	cacheCount.value = isNaN(hc) ? 0 : hc
	// #endif
}

/** 设置页「清理缓存」：删掉残留安装包并提示释放量 */
export function cleanCache(): void {
	// #ifdef APP-ANDROID
	refreshCacheStat()
	const beforeBytes = cacheBytes.value
	const beforeCount = cacheCount.value
	apkCacheSweep(true)
	refreshCacheStat()
	if (beforeCount === 0) {
		uni.showToast({ title: '没有缓存', icon: 'none', duration: 1200 })
		return
	}
	logI('UPD', '缓存清理: 释放 ' + mb(beforeBytes) + ' MB (' + beforeCount.toString() + ' 个安装包)')
	uni.showToast({ title: '已清理 ' + mb(beforeBytes) + ' MB', icon: 'none', duration: 1500 })
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 残留这回事，清的是水印合成的中间图（wm_compose_*.jpg）
	// 与临时文件，走原生 fileIo（JS 层的路径翻译在鸿蒙上不可靠）
	const n = hmCleanCache()
	// 清完立刻回读，别让设置页停在清理前的数字上
	refreshCacheStat()
	logI('UPD', '鸿蒙缓存清理: ' + n.toString() + ' 个文件')
	uni.showToast({ title: n > 0 ? '已清理 ' + n.toString() + ' 项' : '没有缓存', icon: 'none', duration: 1500 })
	// #endif
}

function install(filePath: string): void {
	uni.installApk({
		filePath: filePath,
		success: (_res) => {
			logI('UPD', '安装器已拉起')
		},
		fail: (err) => {
			// 常见失败：用户未授权"安装未知应用"，系统会引导，这里只提示
			const msg = err.errMsg != null ? err.errMsg : '安装失败'
			logE('UPD', '安装失败: ' + msg)
			uni.showModal({
				title: '安装未完成',
				content: '请允许安装未知应用后重试',
				showCancel: false,
				confirmText: '好'
			})
		}
	})
}
