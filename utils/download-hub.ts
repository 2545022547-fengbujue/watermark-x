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
 *
 * 2026-12-01 诊断日志（用户要求「非常非常细」）：
 * 所有可疑点统一打 UPD-DIAG，带相对时间 T+ms、任务序号 seq、尝试次数 attempt。
 * 重点覆盖：①每个回调是否到达 ②序号校验是否丢弃迟到回调 ③进度事件字节有没有增长
 * ④看门狗武装/触发/换通道时机 ⑤切前台后台时下载任务是否还活着 ⑥落盘路径与清理结果。
 */

const DIAG_TAG = 'UPD-DIAG'

/** 本次 startDownload 的起点，日志里 T+ 相对时间 */
let diagStartMs = 0
/** 本次尝试的起点 */
let diagAttemptMs = 0
/** 进度事件计数：前 30 条全打，之后每 20 条打一条，避免 25MB 下载把 200 条持久化冲光 */
let progressEventCount = 0
/** 上一条进度事件的时刻，用来算事件间隔（长时间无事件=连接卡住的直接证据） */
let lastEventMs = 0

function s(v: any): string {
	if (v == null) return ''
	return v.toString()
}

/** 统一诊断日志：T+ 相对时间 + 序号 + 尝试次数 + 当前状态 */
function d(msg: string): void {
	const t = diagStartMs > 0 ? (Date.now() - diagStartMs).toString() : '-'
	logI(DIAG_TAG, 'T+' + t + 'ms seq=' + taskSeq.toString() + ' a=' + attempt.toString() + ' ' + msg)
}

/** 一行打印所有关键状态，任何日志点都能带上，避免「只看到进度 0% 不知道为什么」 */
function state(): string {
	const age = lastProgressMs > 0 ? (Date.now() - lastProgressMs).toString() : '-'
	return '{task=' + (task != null ? 'Y' : 'N') +
		' aborted=' + aborted.toString() +
		' bg=' + bgMode.toString() +
		' visible=' + dlVisible.value.toString() +
		' attempt=' + attempt.toString() +
		' seq=' + taskSeq.toString() +
		' gotBytes=' + gotBytes.toString() +
		' lastBytes=' + lastBytes.toString() +
		' heartbeatAge=' + age + 'ms' +
		' percent=' + dlPercent.value.toString() +
		' stalled=' + dlStalled.value.toString() + '}'
}

/** 供 App.uvue 在前台/后台切换时打状态：切后台后任务是不是被系统收掉了 */
export function downloadDebugState(): string {
	return s(state())
}

/**
 * 通知权限申请（Android 13+ POST_NOTIFICATIONS）——与下载完全解耦。
 *
 * 2026-12-01 根因修复：原先此调用放在 attemptDownload 的 downloadFile 之前，
 * 现场日志显示 requestSystemPermission 在某种状态下不回调，把整个下载函数同步截断
 * （task 一直 N、进度永远 0）。现改为 App 启动后空闲时调一次，失败/不回调都无所谓：
 * ①原生通知栏更新本就有 areNotificationsEnabled 检查，未授权静默跳过；
 * ②进度弹层照常显示，用户下载不受任何影响。因此这里不需要 success/fail 去做任何事，
 * 只记日志，且加 3s 超时兜底防止万一不回调留下悬挂引用。
 */
let notifyPermRequested = false
export function requestNotifyPermissionOnce(): void {
	if (notifyPermRequested) return
	notifyPermRequested = true
	// #ifdef APP-ANDROID
	d('请求通知权限（与下载解耦，失败不影响下载）')
	let done = false
	const guard = setTimeout(() => {
		if (!done) {
			done = true
			d('通知权限 3s 无回调，放弃等待（下载不受影响）')
		}
	}, 3000)
	try {
		uni.requestSystemPermission({
			permissions: ['android.permission.POST_NOTIFICATIONS'],
			success: (res) => {
				done = true
				clearTimeout(guard)
				const n = res.grantedList != null ? res.grantedList.length : 0
				d('通知权限 granted=' + n.toString())
				logI('UPD', '通知权限已授权 ' + n.toString() + ' 项')
			},
			fail: (err) => {
				done = true
				clearTimeout(guard)
				d('通知权限请求失败 err=' + s(err))
				logW('UPD', '通知权限请求失败（不影响下载）')
			}
		})
	} catch (e) {
		done = true
		clearTimeout(guard)
		d('通知权限调用抛异常 err=' + s(e))
	}
	// #endif
}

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
 * 字节没增长就判定停滞、换通道，才覆盖「收到过但停滞」这一类。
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

/** 停止当前任务。reason 必填：真凶经常是「谁在什么时候 abort 了新任务」 */
function stopTask(reason: string): void {
	d('stopTask(' + reason + ') 入口 task=' + (task != null ? 'Y' : 'N'))
	if (task != null) {
		const old = task
		task = null
		try {
			old.abort()
			d('stopTask(' + reason + ') abort() 调用完成')
		} catch (e) {
			d('stopTask(' + reason + ') abort() 异常: ' + s(e))
		}
	} else {
		d('stopTask(' + reason + ') 无任务可停')
	}
}

function clearStallTimer(reason: string): void {
	d('clearStallTimer(' + reason + ') timer=' + (stallTimer != null ? 'Y' : 'N'))
	if (stallTimer != null) {
		clearTimeout(stallTimer)
		stallTimer = null
		d('clearStallTimer(' + reason + ') 已清除')
	}
}

function hideLayer(reason: string): void {
	d('hideLayer(' + reason + ') 入口 ' + state())
	stopTask('hideLayer:' + reason)
	clearStallTimer('hideLayer:' + reason)
	dlVisible.value = false
	d('hideLayer(' + reason + ') 弹层已隐藏 visible=' + dlVisible.value.toString())
	// #ifdef APP-ANDROID
	cancelDownloadNotification()
	d('hideLayer(' + reason + ') 通知栏进度已取消')
	// #endif
}

/** 取消下载：中断任务并关闭弹层 */
export function cancelDownload(): void {
	d('用户点取消 ' + state())
	aborted = true
	bgMode = false
	hideLayer('用户取消')
	logI('UPD', '用户取消下载')
	uni.showToast({ title: '已取消', icon: 'none', duration: 1200 })
}

/** 后台运行：只收弹层，下载继续，完成后照常拉起安装器 */
export function runInBackground(): void {
	d('用户点后台运行 ' + state())
	bgMode = true
	dlVisible.value = false
	d('后台运行后弹层已收起 visible=' + dlVisible.value.toString())
	logI('UPD', '下载转后台运行')
	uni.showToast({ title: '后台下载中', icon: 'none', duration: 1200 })
}

/**
 * 用系统浏览器下载。两处入口共用：
 *   1) 更新弹层直接选「浏览器下载」——传 info，不必先启动应用内下载任务；
 *   2) 进度弹层两次尝试都无字节时的兜底按钮——沿用 curInfo。
 */
export function downloadInBrowser(info?: UpdateInfo): void {
	const fromInfo = info != null && info.url.length > 0
	const url = (info != null && info.url.length > 0) ? info.url : (curInfo != null ? curInfo.url : '')
	d('浏览器下载入口 fromInfo=' + fromInfo.toString() + ' curInfo=' + (curInfo != null ? 'Y' : 'N') + ' urlLen=' + url.length.toString())
	if (url.length === 0) {
		d('浏览器下载 URL 为空，直接返回')
		return
	}
	// #ifdef APP-ANDROID
	const ok = openExternalUrl(url)
	d('openExternalUrl 返回=' + ok.toString())
	logI('UPD', '浏览器下载: ' + (ok ? '已拉起' : '拉起失败') + ' ' + url)
	hideLayer('浏览器下载')
	if (!ok) {
		uni.showToast({ title: '没有可用的浏览器', icon: 'none', duration: 1800 })
	}
	// #endif
}

/** 开始下载更新包（同一时间只允许一个任务） */
export function startDownload(info: UpdateInfo): void {
	diagStartMs = Date.now()
	diagAttemptMs = diagStartMs
	d('=========== startDownload 入口 ===========')
	d('参数 versionName=' + info.versionName + ' versionCode=' + info.versionCode.toString() +
		' urlLen=' + info.url.length.toString() + ' noteLen=' + info.note.length.toString() +
		' force=' + info.force.toString())
	d('参数完整 url=' + info.url)
	d('下载目标固定路径=' + APK_PATH)
	d('入口前状态 ' + state())
	aborted = false
	bgMode = false
	attempt = 0
	curInfo = info
	d('状态已重置 ' + state())
	attemptDownload()
}

function attemptDownload(): void {
	d('----------- attemptDownload 入口 ----------- ' + state())
	stopTask('attemptDownload入口')
	clearStallTimer('attemptDownload入口')
	const info = curInfo
	if (info == null) {
		d('curInfo 为空，放弃下载（这条最可疑：更新弹层传进来的 info 丢了）')
		return
	}
	attempt += 1
	const mySeq = ++taskSeq
	diagAttemptMs = Date.now()
	progressEventCount = 0
	lastEventMs = Date.now()
	const useFixedPath = attempt === 1
	// 重试时加随机参数：绕开可能卡住的 CDN 边缘缓存条目（同 URL 换连接不一定换节点）
	const url = attempt > 1
		? info.url + (info.url.indexOf('?') >= 0 ? '&' : '?') + 'r=' + Date.now().toString()
		: info.url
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
	d('新序列分配 mySeq=' + mySeq.toString() + ' attempt=' + attempt.toString() +
		' fixedPath=' + useFixedPath.toString() + ' bgMode=' + bgMode.toString())
	d('本次 URL=' + url)
	d('本次落盘=' + (useFixedPath ? APK_PATH : '(不指定，系统临时目录)'))
	d('本次参数重置完成 ' + state())
	if (useFixedPath) {
		d('准备调用 cleanStaleApk（下载前清残片）')
		cleanStaleApk()
	}
	logI('UPD', '开始下载#' + attempt + ': ' + url + (useFixedPath ? ' -> ' + APK_PATH : ' -> 临时目录'))

	// 【2026-12-01 根因修复】通知权限申请绝不能放在下载关键路径上。
	// 现场 UPD-DIAG 铁证：日志停在「准备请求 POST_NOTIFICATIONS 权限」，之后
	// armStallTimer/uni.downloadFile 一条都没执行，task 一直 N —— requestSystemPermission
	// 在某种状态下（权限弹窗未回调/被系统策略接管）直接把 attemptDownload 同步截断了，
	// 导致 25MB 包从未开始下载、进度永远 0。且只在 attempt===1 执行，正好解释
	// 「第一次下载必卡、重试偶尔好」的规律。
	// 修法：下载流程里彻底删除该调用；通知栏只是「锦上添花」（原生侧 updateDownloadNotification
	// 本就 areNotificationsEnabled 检查、未授权静默跳过，不阻塞下载）。权限改由 App 启动后
	// 单独空闲申请（requestNotifyPermissionOnce），与下载完全解耦。
	d('武装看门狗 STALL_MS=' + STALL_MS.toString() + 'ms')
	armStallTimer()

	let t: DownloadTask | null = null
	try {
		d('调用 uni.downloadFile 前 url=' + url + ' timeout=480000 filePath=' + (useFixedPath ? APK_PATH : '(不指定)'))
		if (useFixedPath) {
			t = uni.downloadFile({
				url: url,
				filePath: APK_PATH,
				timeout: 480000,
				success: (res) => {
					d('downloadFile success 回调 statusCode=' + s(res.statusCode) + ' tempFilePath=' + s(res.tempFilePath))
					if (mySeq !== taskSeq) {
						d('丢弃迟到 success：mySeq=' + mySeq.toString() + ' 当前 seq=' + taskSeq.toString() + '（不处理，避免杀掉新任务）')
						return
					}
					d('success 序号校验通过，进入 onSuccess')
					onSuccess(res.statusCode, res.tempFilePath)
				},
				fail: (err) => {
					d('downloadFile fail 回调 errMsg=' + s(err.errMsg) + ' 完整err=' + s(err))
					if (mySeq !== taskSeq) {
						d('丢弃迟到 fail：mySeq=' + mySeq.toString() + ' 当前 seq=' + taskSeq.toString() + '（不处理，避免杀掉新任务）')
						return
					}
					d('fail 序号校验通过，进入 onFail')
					onFail(err.errMsg)
				}
			})
		} else {
			t = uni.downloadFile({
				url: url,
				timeout: 480000,
				success: (res) => {
					d('downloadFile success(临时目录) 回调 statusCode=' + s(res.statusCode) + ' tempFilePath=' + s(res.tempFilePath))
					if (mySeq !== taskSeq) {
						d('丢弃迟到 success：mySeq=' + mySeq.toString() + ' 当前 seq=' + taskSeq.toString())
						return
					}
					d('success 序号校验通过，进入 onSuccess')
					onSuccess(res.statusCode, res.tempFilePath)
				},
				fail: (err) => {
					d('downloadFile fail(临时目录) 回调 errMsg=' + s(err.errMsg) + ' 完整err=' + s(err))
					if (mySeq !== taskSeq) {
						d('丢弃迟到 fail：mySeq=' + mySeq.toString() + ' 当前 seq=' + taskSeq.toString())
						return
					}
					d('fail 序号校验通过，进入 onFail')
					onFail(err.errMsg)
				}
			})
		}
	} catch (e) {
		d('downloadFile 调用抛异常: ' + s(e))
		logE('UPD', 'downloadFile 调用异常: ' + s(e))
		if (mySeq === taskSeq) onFail('调用异常')
		return
	}

	task = t
	if (t == null) {
		d('严重：downloadFile 未返回任务对象（后续无任何回调，只能靠看门狗）')
		logE('UPD', 'downloadFile 未返回任务对象')
		return
	}
	d('downloadFile 返回任务对象 typeof=' + typeof t + ' onProgressUpdate=' + typeof t.onProgressUpdate + ' abort=' + typeof t.abort)
	t.onProgressUpdate((p) => {
		if (mySeq !== taskSeq) {
			d('丢弃迟到 progress：mySeq=' + mySeq.toString() + ' 当前 seq=' + taskSeq.toString() + ' written=' + s(p.totalBytesWritten))
			return
		}
		progressEventCount += 1
		const written = p.totalBytesWritten
		const expected = p.totalBytesExpectedToWrite
		const now = Date.now()
		const eventGap = now - lastEventMs
		lastEventMs = now
		const delta = written - lastBytes
		const shouldLog = progressEventCount <= 30 || progressEventCount % 20 === 0 ||
			written === 0 || delta < 0 || (!gotBytes && written > 0)
		if (shouldLog) {
			d('progress#' + progressEventCount.toString() + ' written=' + written.toString() +
				'/' + expected.toString() + ' progress=' + s(p.progress) +
				' delta=' + delta.toString() + ' 距上事件=' + eventGap.toString() + 'ms' +
				' 距尝试开始=' + (now - diagAttemptMs).toString() + 'ms')
		}
		// 只有真的收到字节才算「连上了」。底层在响应头到达、body 未开始时会发一次
		// written=0 的进度事件；若把它当成有字节，看门狗就永远不换通道，进度卡 0 死等。
		// 发版后第一次下载新 APK 要触发 CDN 回源，正是最容易出这种状态的时候。
		if (!gotBytes && written > 0) {
			gotBytes = true
			d('首个字节到达 written=' + written.toString() + ' expected=' + expected.toString())
			logI('UPD', '首个有字节的进度事件 ' + written.toString() + '/' + expected.toString() + ' 字节')
		}
		if (written === 0 && progressEventCount <= 3) {
			d('收到 written=0 事件（响应头到、body 未必开始），不计入心跳')
		}
		if (delta < 0) {
			d('异常：进度字节倒退 delta=' + delta.toString() + '，可能是底层重置或换了任务')
		}
		// 百分比只保留一位小数，界面上不需要更细的精度
		dlPercent.value = Math.round(p.progress * 10) / 10
		dlSizeText.value = mb(written) + ' / ' + mb(expected) + ' MB'
		dlHint.value = ''
		// 字节真的增长了才刷新心跳（used > 上次记录）。用 gotBytes 那个「非零」判断不够：
		// 首字节到达后再无进展，看门狗也必须能识别为停滞。
		if (written > lastBytes) {
			lastProgressMs = now
			if (shouldLog) d('心跳刷新 lastProgressMs +' + delta.toString() + ' 字节')
		}
		const dt = now - lastMs
		if (dt >= 500) {
			const kbps = (written - lastBytes) / 1024 / (dt / 1000)
			if (kbps > 0) dlSpeedText.value = Math.round(kbps).toString() + ' KB/s'
			if (shouldLog) d('500ms 节流点 dt=' + dt.toString() + 'ms delta=' + delta.toString() + ' 速度UI=' + dlSpeedText.value)
			lastMs = now
			lastBytes = written
			// #ifdef APP-ANDROID
			// 通知栏进度条 0.5s 一次节流更新（same id notify = 原位刷新）
			updateDownloadNotification(p.progress, dlSizeText.value)
			// #endif
		}
	})
	d('onProgressUpdate 监听已注册，等待底层回调（若长时间无 progress 日志=底层根本没发事件）' + state())
}

/** 看门狗：STALL_MS 内没有任何字节就换通道，两次都不行才露出浏览器入口 */
function armStallTimer(): void {
	const n = attempt
	const mySeq = taskSeq
	const age = lastProgressMs > 0 ? (Date.now() - lastProgressMs).toString() : '-'
	d('armStallTimer 武装 seq=' + mySeq.toString() + ' attempt=' + n.toString() +
		' 心跳年龄=' + age + 'ms gotBytes=' + gotBytes.toString() + ' lastBytes=' + lastBytes.toString())
	stallTimer = setTimeout(() => {
		stallTimer = null
		const firedAge = Date.now() - lastProgressMs
		d('看门狗触发 seq=' + mySeq.toString() + ' 当前seq=' + taskSeq.toString() +
			' 心跳年龄=' + firedAge.toString() + 'ms gotBytes=' + gotBytes.toString() +
			' lastBytes=' + lastBytes.toString() + ' 进度=' + dlPercent.value.toString() + ' ' + state())
		if (aborted) {
			d('看门狗发现 aborted=true，直接返回（用户已取消）')
			return
		}
		if (mySeq !== taskSeq) {
			d('看门狗序号过期 mySeq=' + mySeq.toString() + ' 当前seq=' + taskSeq.toString() + '，不干预新任务')
			return
		}
		// 心跳判据：STALL_MS 内字节还在增长就重新武装看门狗继续等；一次都没增长才换通道。
		// 不能用「是否收到过字节」（gotBytes/lastBytes）：发版后 CDN 回源常先吐几 KB 就停住，
		// 那种「收到过但停滞」正是进度卡 0 的真凶，用 gotBytes 会被永久放行。
		if (firedAge < STALL_MS) {
			d('字节仍在增长（年龄 ' + firedAge.toString() + 'ms < ' + STALL_MS.toString() + 'ms），重新武装')
			armStallTimer()
			return
		}
		logW('UPD', '第 ' + n.toString() + ' 次尝试 ' + (STALL_MS / 1000).toString() + 's 字节无增长')
		if (n < MAX_ATTEMPT) {
			d('看门狗决定换通道：停止旧任务后重开 attempt=' + (n + 1).toString())
			stopTask('看门狗超时换通道')
			attemptDownload()
			return
		}
		d('看门狗判定两次均失败，露出浏览器入口 dlStalled=true')
		dlStalled.value = true
		dlHint.value = '连不上下载服务器'
		if (!bgMode) dlVisible.value = true
		logE('UPD', '两次尝试均无字节，等待用户改用浏览器')
	}, STALL_MS)
}

function onSuccess(statusCode: number, filePath: string): void {
	d('onSuccess 入口 statusCode=' + statusCode.toString() + ' filePath=' + filePath +
		' pathLen=' + filePath.length.toString() + ' ' + state())
	hideLayer('下载成功回调')
	if (statusCode !== 200) {
		d('HTTP 非 200，判失败')
		logE('UPD', '下载失败 http=' + statusCode.toString())
		uni.showToast({ title: '下载失败', icon: 'none', duration: 1800 })
		return
	}
	logI('UPD', '下载完成，拉起安装器')
	install(filePath)
}

function onFail(errMsg: string): void {
	d('onFail 入口 errMsg=' + errMsg + ' ' + state())
	hideLayer('下载失败回调')
	if (aborted) {
		d('aborted=true，忽略失败提示')
		return
	}
	logE('UPD', '下载失败: ' + (errMsg.length > 0 ? errMsg : '未知错误'))
	// 失败但还没用尽通道：立刻换下一条通道重试，不打扰用户
	if (attempt < MAX_ATTEMPT && !dlStalled.value) {
		d('onFail 决定自动换通道重试（attempt=' + attempt.toString() + ' < ' + MAX_ATTEMPT.toString() + '）')
		attemptDownload()
		return
	}
	d('onFail 用尽通道 dlStalled=true，提示用户')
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
 * 写临时文件再拷到目标路径，这份 25MB/次且框架不清——用户实测 APK 仍在累积。
 * 该目录 JS 拿不到，交给原生 apkCacheSweep 递归扫（私有目录，不需要存储权限）。
 *
 * 2026-11-18 扩围：扫的不再只有 .apk。水印合成的中间图（wm_compose_*）每保存一张
 * 就留一份全尺寸 JPEG，之前从不回收，几十张就是几百 MB。启动时额外连带上一会话
 * 遗留的相机快照（wm_shot_*）——那时没有任何照片被引用，删了不影响界面。
 */
export function cleanStaleApk(atLaunch: boolean = false): void {
	d('cleanStaleApk 入口 atLaunch=' + atLaunch.toString())
	// #ifdef APP-ANDROID
	const raw = atLaunch ? startupSweep() : apkCacheSweep(true)
	d('原生清扫返回 raw=' + raw)
	const parts = raw.split(',')
	if (parts.length === 2) {
		const bytes = parseInt(parts[0])
		const count = parseInt(parts[1])
		if (!isNaN(count) && count > 0 && !isNaN(bytes)) {
			d('原生清扫释放 ' + count.toString() + ' 项 ' + mb(bytes) + ' MB')
			logI('UPD', '已清理缓存残留 ' + count.toString() + ' 个 (' + mb(bytes) + ' MB)')
		}
	} else {
		d('原生清扫返回值格式异常 parts=' + parts.length.toString())
	}
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 可清，对应的是合成中间图与上一会话遗留的快照
	if (atLaunch) {
		const n = hmStartupSweep()
		d('鸿蒙启动清扫 ' + n.toString() + ' 项')
		if (n > 0) logI('UPD', '启动清理鸿蒙缓存 ' + n.toString() + ' 个文件')
	}
	// #endif
	// #ifdef APP-ANDROID
	const fsm = uni.getFileSystemManager()
	// 固定下载目录：全清（固定路径覆盖式下载，目录里只可能有失败残片）
	try {
		const names = fsm.readdirSync(APK_DIR)
		d('固定目录 ' + APK_DIR + ' 条目数=' + names.length.toString())
		for (let i = 0; i < names.length; i++) {
			const name = names[i]
			try {
				fsm.unlinkSync(APK_DIR + '/' + name)
				d('删除残片 ' + name)
			} catch (e) {
				d('删除残片失败 ' + name + ' err=' + s(e))
				// 单个文件删除失败不阻塞
			}
		}
		if (names.length > 0) {
			logI('UPD', '已清理更新残留 ' + names.length.toString() + ' 项')
			d('固定目录清理完成 ' + names.length.toString() + ' 项')
		}
	} catch (e) {
		d('读取固定目录失败（目录不存在属正常）err=' + s(e))
		// 目录不存在 = 无残留，正常
	}
	// #endif
	d('cleanStaleApk 结束')
}

/** 当前私有目录里的更新包残留（字节 / 个数），供设置页显示 */
export const cacheBytes = ref(0)
export const cacheCount = ref(0)

/** 重新统计残留占用（不删除） */
export function refreshCacheStat(): void {
	// #ifdef APP-ANDROID
	const parts = apkCacheSweep(false).split(',')
	d('refreshCacheStat rawParts=' + parts.length.toString() + ' [' + parts.join(',') + ']')
	if (parts.length !== 2) return
	const bytes = parseInt(parts[0])
	const count = parseInt(parts[1])
	cacheBytes.value = isNaN(bytes) ? 0 : bytes
	cacheCount.value = isNaN(count) ? 0 : count
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 残留这回事，清的是水印合成的中间图（wm_compose_*.jpg）
	// 与临时文件，走原生 fileIo（JS 层的路径翻译在鸿蒙上不可靠）
	const hp = hmCacheStat().split(',')
	d('鸿蒙缓存统计 raw=[' + hp.join(',') + ']')
	if (hp.length !== 2) return
	const hb = parseInt(hp[0])
	const hc = parseInt(hp[1])
	cacheBytes.value = isNaN(hb) ? 0 : hb
	cacheCount.value = isNaN(hc) ? 0 : hc
	// #endif
}

/** 设置页「清理缓存」：删掉残留安装包并提示释放量 */
export function cleanCache(): void {
	d('cleanCache 入口')
	// #ifdef APP-ANDROID
	refreshCacheStat()
	const beforeBytes = cacheBytes.value
	const beforeCount = cacheCount.value
	apkCacheSweep(true)
	refreshCacheStat()
	if (beforeCount === 0) {
		d('清理前计数为 0，提示没有缓存')
		uni.showToast({ title: '没有缓存', icon: 'none', duration: 1200 })
		return
	}
	d('缓存清理释放 ' + beforeBytes.toString() + ' 字节 / ' + beforeCount.toString() + ' 项')
	logI('UPD', '缓存清理: 释放 ' + mb(beforeBytes) + ' MB (' + beforeCount.toString() + ' 个安装包)')
	uni.showToast({ title: '已清理 ' + mb(beforeBytes) + ' MB', icon: 'none', duration: 1500 })
	// #endif
	// #ifdef APP-HARMONY
	// 鸿蒙没有 APK 残留这回事，清的是水印合成的中间图（wm_compose_*.jpg）
	// 与临时文件，走原生 fileIo（JS 层的路径翻译在鸿蒙上不可靠）
	const n = hmCleanCache()
	// 清完立刻回读，别让设置页停在清理前的数字上
	refreshCacheStat()
	d('鸿蒙缓存清理 ' + n.toString() + ' 项')
	logI('UPD', '鸿蒙缓存清理: ' + n.toString() + ' 个文件')
	uni.showToast({ title: n > 0 ? '已清理 ' + n.toString() + ' 项' : '没有缓存', icon: 'none', duration: 1500 })
	// #endif
}

function install(filePath: string): void {
	d('install 入口 filePath=' + filePath)
	uni.installApk({
		filePath: filePath,
		success: (_res) => {
			d('安装器拉起成功 res=' + s(_res))
			logI('UPD', '安装器已拉起')
		},
		fail: (err) => {
			// 常见失败：用户未授权"安装未知应用"，系统会引导，这里只提示
			const msg = err.errMsg != null ? err.errMsg : '安装失败'
			d('安装器拉起失败 msg=' + msg)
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
