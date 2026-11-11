import { ref } from 'vue'
import { logI, logW, logE } from './logger'
import type { UpdateInfo } from './updater'

/**
 * 更新包下载：状态与任务都集中在这里，页面只负责渲染进度弹层。
 * 放在独立模块是因为「启动自动检测」和「手动点检测」两条入口都要用同一套 UI。
 *
 * 交互参考主流应用更新器：进度条 + 已下载/总大小 + 速度，另有「后台运行」和「取消」。
 * timeout 取 4 分钟——25MB 在 100-300KB/s 的手机网络下约 1.5-4 分钟，超时太短会误杀，
 * 太长则用户干等无反馈。
 */
export const dlVisible = ref(false)
export const dlPercent = ref(0)
export const dlSizeText = ref('')
export const dlSpeedText = ref('')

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
	logI('UPD', '开始下载: ' + info.url)

	const t = uni.downloadFile({
		url: info.url,
		timeout: 240000,
		success: (res) => {
			task = null
			dlVisible.value = false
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
			}
		})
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
