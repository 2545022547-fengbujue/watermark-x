/**
 * 应用内检测更新（CloudBase 静态托管分发 APK）。
 *
 * 流程：启动时拉 version.json → 比对 versionCode → 弹窗确认 →
 *       uni.downloadFile 下载 APK → uni.installApk 拉起系统安装器。
 * 全部走 uni-app x 内置 API（downloadFile / installApk 均为 Android 3.94+），
 * 不需要 uts 插件，标准基座直接可跑。
 *
 * 发版流程（每次出新包时）：
 *   1. manifest.json 里把 versionCode 加一档（如 100 -> 101）、versionName 升一位
 *   2. HBuilderX 云打包出新 APK
 *   3. 把 APK 上传到静态托管 /wmx/ 目录（文件名带版本号，如 watermark-1.0.1.apk）
 *   4. 更新 /wmx/version.json：versionCode/versionName/url/note 四个字段
 *   5. 用户下次打开 App 就会收到更新弹窗
 *
 * 注意：真机标准基座运行时 appVersionCode 读到的是基座自己的值，
 * 这里用 packageName 判断，基座环境直接跳过检测，避免开发时误弹。
 */

// CloudBase 静态托管（稳定默认域名，无需鉴权）。发版时只改 /wmx/ 目录下的文件。
const UPDATE_BASE = 'https://tencent-yunkaifa2026-d4a512fd020-1409644358.tcloudbaseapp.com/wmx'

import { logI, logW, logE } from './logger'

export type UpdateInfo = {
	versionName: string
	versionCode: number
	url: string
	note: string
	force: boolean
}

function str(v: any): string {
	if (v == null) return ''
	return v.toString()
}

/** 拉取并比对版本，本地已是最新（或处于基座环境/网络失败）返回 null */
export function checkUpdate(): Promise<UpdateInfo | null> {
	return new Promise<UpdateInfo | null>((resolve) => {
		// 标准基座（真机运行/开发环境）不检测：读到的版本号是基座的，不是本应用的
		const info = uni.getAppBaseInfo()
		const pkg = info.packageName != null ? info.packageName : ''
		if (pkg === 'io.dcloud.uniappx') {
			logI('UPD', '标准基座环境，跳过更新检测')
			resolve(null)
			return
		}

		const localCodeStr = info.appVersionCode != null ? str(info.appVersionCode) : '0'
		const localCode = parseInt(localCodeStr)
		if (isNaN(localCode)) {
			logW('UPD', '本地版本号解析失败: ' + localCodeStr)
			resolve(null)
			return
		}

		// 加时间戳防缓存
		const url = UPDATE_BASE + '/version.json?t=' + Date.now().toString()
		logI('UPD', '检测更新: 本地 versionCode=' + localCodeStr)
		uni.request({
			url: url,
			method: 'GET',
			timeout: 8000,
			success: (res) => {
				const body = res.data as any
				if (body == null) {
					logW('UPD', 'version.json 空响应 http=' + str(res.statusCode))
					resolve(null)
					return
				}
				// 静态托管返回 JSON 时通常已解析为对象；字符串则手动解析
				let data: any = body
				if (typeof body === 'string') {
					try {
						data = JSON.parse(body as string)
					} catch (e) {
						logW('UPD', 'version.json 解析失败')
						resolve(null)
						return
					}
				}
				const remoteCode = parseInt(str(data.versionCode))
				if (isNaN(remoteCode) || remoteCode <= localCode) {
					logI('UPD', '已是最新 (远端=' + str(data.versionCode) + ')')
					resolve(null)
					return
				}
				const downloadUrl = str(data.url)
				if (downloadUrl.length === 0) {
					logW('UPD', '远端 url 为空')
					resolve(null)
					return
				}
				logI('UPD', '发现新版本 ' + str(data.versionName) + ' (' + remoteCode + ')')
				resolve({
					versionName: str(data.versionName),
					versionCode: remoteCode,
					url: downloadUrl,
					note: str(data.note),
					force: str(data.force) === 'true' || data.force === true
				} as UpdateInfo)
			},
			fail: (e) => {
				logW('UPD', '检测更新网络失败: ' + str(e != null ? e.errMsg : ''))
				// 网络失败静默跳过，不打扰用户
				resolve(null)
			}
		})
	})
}

/** 下载 APK 并拉起系统安装器 */
export function downloadAndInstall(info: UpdateInfo): void {
	logI('UPD', '开始下载: ' + info.url)
	uni.showLoading({ title: '下载更新包' })
	uni.downloadFile({
		url: info.url,
		timeout: 120000,
		success: (res) => {
			uni.hideLoading()
			if (res.statusCode !== 200) {
				logE('UPD', '下载失败 http=' + str(res.statusCode))
				uni.showToast({ title: '下载失败：' + res.statusCode, icon: 'none' })
				return
			}
			logI('UPD', '下载完成，拉起安装器')
			uni.installApk({
				filePath: res.tempFilePath,
				success: (_res) => {
					logI('UPD', '安装器已拉起')
					// 安装器拉起后应用进入后台，无需额外提示
				},
				fail: (err) => {
					// 常见失败：用户未授权"安装未知应用"，系统会引导，这里只提示
					const msg = err.errMsg != null ? err.errMsg : '安装失败'
					logE('UPD', '安装失败: ' + msg)
					uni.showModal({
						title: '安装未完成',
						content: '如果系统询问"允许安装未知应用"，请允许后重试。错误信息：' + msg,
						showCancel: false,
						confirmText: '知道了'
					})
				}
			})
		},
		fail: (err) => {
			uni.hideLoading()
			const msg = err.errMsg != null ? err.errMsg : '网络异常'
			logE('UPD', '下载失败: ' + msg)
			uni.showToast({ title: '下载失败：' + msg, icon: 'none' })
		}
	})
}

/** 启动时检测并弹窗（带 force 支持：force=true 时没有"下次再说"） */
export function promptUpdate(): void {
	checkUpdate().then((info) => {
		if (info == null) return
		showUpdateDialog(info)
	})
}

/** 手动点「检测更新」：无论有没有新版本都给明确反馈 */
export function promptUpdateManual(): void {
	uni.showLoading({ title: '正在检查更新' })
	checkUpdate().then((info) => {
		uni.hideLoading()
		if (info != null) {
			showUpdateDialog(info)
			return
		}
		const v = str(uni.getAppBaseInfo().appVersion)
		uni.showToast({ title: v.length > 0 ? '已是最新版本 ' + v : '已是最新版本', icon: 'none', duration: 1800 })
	}).catch((e: any) => {
		uni.hideLoading()
		logW('UPD', '手动检测失败: ' + str(e))
		uni.showToast({ title: '检查失败，请检查网络', icon: 'none', duration: 1800 })
	})
}

function showUpdateDialog(info: UpdateInfo): void {
	uni.showModal({
		title: '发现新版本 ' + info.versionName,
		content: info.note.length > 0 ? info.note : '修复已知问题，优化体验。',
		confirmText: '立即更新',
		cancelText: info.force ? '' : '下次再说',
		showCancel: !info.force,
		success: (r) => {
			if (r.confirm) downloadAndInstall(info)
			else if (info.force) {
				// 强制更新：取消也不放行，再次弹窗
				uni.showModal({
					title: '需要更新',
					content: '当前版本过旧，必须更新后才能继续使用。',
					showCancel: false,
					confirmText: '立即更新',
					success: () => downloadAndInstall(info)
				})
			}
		}
	})
}
