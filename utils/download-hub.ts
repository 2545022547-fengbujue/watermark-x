import { ref } from 'vue'
import { logI, logW, logE } from './logger'
import type { UpdateInfo } from './updater'
// #ifdef APP-ANDROID
import { updateDownloadNotification, cancelDownloadNotification } from '../uni_modules/wm-amap-location'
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
 */
export const dlVisible = ref(false)
export const dlPercent = ref(0)
export const dlSizeText = ref('')
export const dlSpeedText = ref('')

const APK_DIR = uni.env.USER_DATA_PATH + '/updater'
const APK_PATH = APK_DIR + '/update.apk'

let task: DownloadTask | null = null
let aborted = false
let lastMs = 0
let lastBytes = 0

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

/** 取消下载：中断任务并关闭弹层 */
export function cancelDownload(): void {
	aborted = true
	stopTask()
	dlVisible.value = false
	// #ifdef APP-ANDROID
	cancelDownloadNotification()
	// #endif
	logI('UPD', '用户取消下载')
	uni.showToast({ title: '已取消', icon: 'none', duration: 1200 })
}

/** 后台运行：只收弹层，下载继续，完成后照常拉起安装器 */
export function runInBackground(): void {
	dlVisible.value = false
	logI('UPD', '下载转后台运行')
	uni.showToast({ title: '后台下载中', icon: 'none', duration: 1200 })
}

/** 开始下载更新包（同一时间只允许一个任务） */
export function startDownload(info: UpdateInfo): void {
	stopTask()
	aborted = false
	dlVisible.value = true
	dlPercent.value = 0
	dlSizeText.value = ''
	dlSpeedText.value = ''
	lastMs = Date.now()
	lastBytes = 0
	cleanStaleApk()
	logI('UPD', '开始下载: ' + info.url)

	// 通知栏进度条是「后台运行」的唯一可见入口。已授权时系统不弹框、零打扰；
	// 首次下载会请求一次 POST_NOTIFICATIONS（Android 13+ 必需），拒绝不阻塞下载
	uni.requestSystemPermission({
		permissions: ['android.permission.POST_NOTIFICATIONS'],
		success: (res) => {
			logI('UPD', '通知权限 granted=' + res.grantedList.length.toString())
		},
		fail: (_err) => {
			logW('UPD', '通知权限请求失败')
		}
	})

	const t = uni.downloadFile({
		url: info.url,
		filePath: APK_PATH,
		timeout: 480000,
		success: (res) => {
			task = null
			dlVisible.value = false
			// #ifdef APP-ANDROID
			cancelDownloadNotification()
			// #endif
			if (res.statusCode !== 200) {
				logE('UPD', '下载失败 http=' + res.statusCode.toString())
				uni.showToast({ title: '下载失败', icon: 'none', duration: 1800 })
				return
			}
			logI('UPD', '下载完成，拉起安装器')
			install(res.tempFilePath)
		},
		fail: (err) => {
			task = null
			dlVisible.value = false
			// #ifdef APP-ANDROID
			cancelDownloadNotification()
			// #endif
			if (aborted) return
			const msg = err.errMsg != null ? err.errMsg : '未知错误'
			logE('UPD', '下载失败: ' + msg)
			uni.showToast({ title: '下载失败', icon: 'none', duration: 1800 })
		}
	})
	task = t
	if (t != null) {
		t.onProgressUpdate((p) => {
			// 百分比只保留一位小数，界面上不需要更细的精度
			dlPercent.value = Math.round(p.progress * 10) / 10
			dlSizeText.value = mb(p.totalBytesWritten) + ' / ' + mb(p.totalBytesExpectedToWrite) + ' MB'
			const now = Date.now()
			const dt = now - lastMs
			if (dt >= 500) {
				const kbps = (p.totalBytesWritten - lastBytes) / 1024 / (dt / 1000)
				if (kbps > 0) dlSpeedText.value = Math.round(kbps).toString() + ' KB/s'
				lastMs = now
				lastBytes = p.totalBytesWritten
				// #ifdef APP-ANDROID
				// 通知栏进度条 0.5s 一次节流更新（same id notify = 原位刷新）
				updateDownloadNotification(p.progress, dlSizeText.value)
				// #endif
			}
		})
	}
}

/**
 * 清理更新残留 APK。
 *
 * 触发时机（用户 2026-11-15 要求「安装完即删」的落地方式）：
 * 1. 新版本首次启动（App onLaunch）——覆盖安装必然重启应用，此刻上次下载的
 *    安装包已装完，立即删除（安装器读文件期间物理上不能删，这是最早可靠时机）；
 * 2. 每次开始下载前——兜底清理失败残片。
 * 同时扫描 TEMP_PATH 顶层的 *.apk（老版本不指定 filePath 时 downloadFile 的
 * 历史泄漏落点），把升级前积攒的几百 MB 旧包一并回收。
 */
export function cleanStaleApk(): void {
	const fsm = uni.getFileSystemManager()
	// 1) 固定下载目录：全清（固定路径覆盖式下载，目录里只可能有失败残片）
	try {
		const names = fsm.readdirSync(APK_DIR)
		for (const name of names) {
			try {
				fsm.unlinkSync(APK_DIR + '/' + name)
			} catch (e) {
				// 单个文件删除失败不阻塞
			}
		}
		if (names.length > 0) logI('UPD', '已清理更新残留 ' + names.length + ' 项')
	} catch (e) {
		// 目录不存在 = 无残留，正常
	}
	// 2) 临时目录顶层的历史安装包（1.1.2 及以前不指定 filePath 的下载落点）
	try {
		const names = fsm.readdirSync(uni.env.TEMP_PATH)
		for (const name of names) {
			if (name.endsWith('.apk')) {
				try {
					fsm.unlinkSync(uni.env.TEMP_PATH + '/' + name)
				} catch (e) {
					// 删除失败不阻塞
				}
			}
		}
	} catch (e) {
		// 临时目录不可访问时忽略（历史残片由系统「清除缓存」兜底）
	}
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
