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
 *
 * 2026-12-01 诊断日志：用户反馈「应用内下载一直 0%」，这里把检测/弹窗/选通道
 * 每一步都打 UPD-DIAG，和 download-hub.ts 的详细下载日志串成一条完整链路。
 */

// CloudBase 静态托管（稳定默认域名，无需鉴权）。发版时只改 /wmx/ 目录下的文件。
const UPDATE_BASE = 'https://tencent-yunkaifa2026-d4a512fd020-1409644358.tcloudbaseapp.com/wmx'

import { logI, logW, logE } from './logger'
import { startDownload, downloadInBrowser } from './download-hub'
// #ifdef APP-HARMONY
import { hmOpenUrl, hmMarketUpdate } from '../uni_modules/wm-hm-compose'
// #endif

/**
 * 鸿蒙版下载页。
 *
 * 与 Android 的 /wmx/（APK）分开：.hap 不能应用内安装，只能让用户去浏览器下载。
 * 发鸿蒙版时把 hap 与说明页放到这个目录下。
 */
const HM_UPDATE_PAGE = 'https://tencent-yunkaifa2026-d4a512fd020-1409644358.tcloudbaseapp.com/hm/'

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

function d(msg: string): void {
	logI('UPD-DIAG', 'UPDATER ' + msg)
}

/** 最近一次检测失败的原因（空字符串=没有失败）；手动检测用它区分「已是最新」和「检查失败」 */
let lastCheckError = ''
export function getLastCheckError(): string {
	return lastCheckError
}

/** 拉取并比对版本，本地已是最新（或处于基座环境/网络失败）返回 null */
export function checkUpdate(): Promise<UpdateInfo | null> {
	lastCheckError = ''
	d('checkUpdate 入口 UPDATE_BASE=' + UPDATE_BASE)
	return new Promise<UpdateInfo | null>((resolve) => {
		// 标准基座（真机运行/开发环境）不检测：读到的版本号是基座的，不是本应用的
		const info = uni.getAppBaseInfo()
		const pkg = info.packageName != null ? info.packageName : ''
		d('getAppBaseInfo pkg=' + pkg + ' appVersionName=' + str(info.appVersionName) + ' appVersionCode=' + str(info.appVersionCode))
		if (pkg === 'io.dcloud.uniappx') {
			d('标准基座环境，跳过更新检测')
			logI('UPD', '标准基座环境，跳过更新检测')
			resolve(null)
			return
		}

		const localCodeStr = info.appVersionCode != null ? str(info.appVersionCode) : '0'
		const localCode = parseInt(localCodeStr)
		if (isNaN(localCode)) {
			d('本地版本号解析失败 localCodeStr=' + localCodeStr)
			logW('UPD', '本地版本号解析失败')
			resolve(null)
			return
		}
		d('本地版本 code=' + localCode.toString())

		// 加时间戳防缓存
		const url = UPDATE_BASE + '/version.json?t=' + Date.now().toString()
		d('发起 uni.request GET ' + url + ' timeout=8000')
		logI('UPD', '检测更新: 本地 versionCode=' + localCodeStr)
		uni.request({
			url: url,
			method: 'GET',
			timeout: 8000,
			success: (res) => {
				d('version.json 响应 statusCode=' + str(res.statusCode) + ' dataType=' + typeof res.data + ' header=' + str(res.header))
				const body = res.data as any
				if (body == null) {
					d('version.json 响应体为 null，判失败')
					logW('UPD', 'version.json 空响应 http=' + str(res.statusCode))
					lastCheckError = '服务器异常'
					resolve(null)
					return
				}
				// 静态托管返回 JSON 时通常已解析为对象；字符串则手动解析
				let data: any = body
				if (typeof body === 'string') {
					d('version.json 响应是字符串，长度=' + (body as string).length.toString() + ' 内容=' + (body as string))
					try {
						data = JSON.parse(body as string)
					} catch (e) {
						d('version.json JSON.parse 异常=' + str(e))
						logW('UPD', 'version.json 解析失败')
						lastCheckError = '服务器异常'
						resolve(null)
						return
					}
				} else {
					d('version.json 响应是对象 versionName=' + str(data.versionName) + ' versionCode=' + str(data.versionCode) + ' url=' + str(data.url) + ' note=' + str(data.note) + ' force=' + str(data.force))
				}
				const remoteCode = parseInt(str(data.versionCode))
				d('版本比对 localCode=' + localCode.toString() + ' remoteCode=' + remoteCode.toString() + ' 需要更新=' + (remoteCode > localCode).toString())
				if (isNaN(remoteCode) || remoteCode <= localCode) {
					d('判定已是最新，返回 null')
					logI('UPD', '已是最新 (远端=' + str(data.versionCode) + ')')
					resolve(null)
					return
				}
				const downloadUrl = str(data.url)
				d('下载 URL=' + downloadUrl + ' len=' + downloadUrl.length.toString())
				if (downloadUrl.length === 0) {
					d('下载 URL 为空，判失败')
					logW('UPD', '远端 url 为空')
					lastCheckError = '服务器异常'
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
				const msg = str(e != null ? e.errMsg : '')
				d('version.json 网络失败 err=' + str(e) + ' errMsg=' + msg)
				logW('UPD', '检测更新网络失败: ' + msg)
				lastCheckError = '网络连接失败'
				// 启动时静默跳过，不打扰用户；手动检测会读 lastCheckError 给出提示
				resolve(null)
			}
		})
	})
}

/**
 * 下载并安装。两个平台能力完全不同，这里按平台分叉：
 *   Android：下 APK 交给系统安装器（download-hub 驱动弹层进度）。
 *   鸿蒙：先走应用市场更新（市场托管下载安装，用户目录不留安装包）；
 *         未上架或市场服务不可用才退回浏览器下载页。
 */
export function downloadAndInstall(info: UpdateInfo): void {
	d('downloadAndInstall 入口 info=' + info.versionName + '/' + info.versionCode.toString() + ' url=' + info.url)
	// #ifdef APP-HARMONY
	logI('UPD', '鸿蒙更新：优先应用市场')
	hmMarketUpdate((code: string) => {
		d('鸿蒙市场更新回调 code=' + code)
		logI('UPD', '市场更新结果: ' + code)
		// 市场升级框已弹出，交给市场走完
		if (code === 'updating') return
		uni.showModal({
			title: '更新到 ' + info.versionName,
			content: '鸿蒙版需要在浏览器里下载安装包，点「去下载」后按提示安装。',
			confirmText: '去下载',
			cancelText: '稍后',
			success: (r) => {
				d('鸿蒙浏览器下载弹层结果 confirm=' + r.confirm.toString())
				if (r.confirm) hmOpenUrl(HM_UPDATE_PAGE)
			}
		})
	})
	// #endif
	// #ifndef APP-HARMONY
	d('Android 分支，调用 startDownload')
	startDownload(info)
	// #endif
}

/** 启动时检测并弹窗（带 force 支持：force=true 时没有"下次再说"） */
export function promptUpdate(): void {
	d('promptUpdate 启动自动检测')
	checkUpdate().then((info) => {
		d('promptUpdate checkUpdate 完成 info=' + (info != null ? info.versionName + '/' + info.versionCode.toString() : 'null'))
		if (info == null) return
		showUpdateDialog(info)
	})
}

/** 手动点「检测更新」：无论有没有新版本都给明确反馈 */
export function promptUpdateManual(): void {
	d('promptUpdateManual 手动检测')
	uni.showLoading({ title: '检查中' })
	checkUpdate().then((info) => {
		uni.hideLoading()
		d('手动检测完成 info=' + (info != null ? info.versionName + '/' + info.versionCode.toString() : 'null') + ' lastCheckError=' + lastCheckError)
		if (info != null) {
			showUpdateDialog(info)
			return
		}
		// 区分「确实是最新」与「没查成」：后者直接说原因，不糊成「已是最新」
		const err = getLastCheckError()
		if (err.length > 0) {
			d('手动检测失败提示=' + err)
			uni.showToast({ title: err, icon: 'none', duration: 1800 })
			return
		}
		d('手动检测判定已是最新')
		uni.showToast({ title: '当前已是最新版本', icon: 'none', duration: 1500 })
	})
}

/**
 * 立即更新后让用户选下载通道（2026-12-01 用户要求）。
 *
 * 背景：应用内 downloadFile 在发版后 CDN 首次回源时多次卡 0%，反复重试无效。
 * 系统浏览器自带断点续传、不受应用内网络栈影响，是最可靠的通道，排第一。
 * 应用内下载保留（有进度条、下完自动拉起安装器），作为备选。
 */
function chooseDownloadWay(info: UpdateInfo): void {
	d('chooseDownloadWay 弹下载方式选择 title=选择下载方式 itemList=[浏览器下载,应用内下载]')
	uni.showActionSheet({
		title: '选择下载方式',
		itemList: ['浏览器下载', '应用内下载'],
		cancelText: '稍后',
		success: (r) => {
			d('下载方式选择结果 tapIndex=' + str(r.tapIndex) + '（0=浏览器,1=应用内）')
			if (r.tapIndex === 0) {
				d('用户选浏览器下载，调 downloadInBrowser(info)')
				logI('UPD', '用户选浏览器下载')
				// #ifdef APP-ANDROID
				// 直接传 info，不必先启动应用内下载任务
				downloadInBrowser(info)
				// #endif
				// #ifdef APP-HARMONY
				// 鸿蒙不装 APK，走浏览器下载页；hmOpenUrl 已在文件顶部按平台导入
				d('鸿蒙分支，hmOpenUrl=' + HM_UPDATE_PAGE)
				hmOpenUrl(HM_UPDATE_PAGE)
				// #endif
			} else if (r.tapIndex === 1) {
				d('用户选应用内下载，调 downloadAndInstall(info)')
				logI('UPD', '用户选应用内下载')
				downloadAndInstall(info)
			} else {
				d('tapIndex 非 0/1，未触发任何下载分支')
			}
		},
		fail: (e) => {
			const msg = str(e != null ? e.errMsg : '')
			d('下载方式选择失败 err=' + str(e) + ' errMsg=' + msg + ' force=' + info.force.toString())
			// 只有用户主动取消才重弹；API 本身调用失败时重弹会无限循环
			if (info.force && msg.indexOf('cancel') >= 0) {
				d('强制更新且用户取消，重新弹选择（注意可能死循环）')
				logI('UPD', '强制更新，重新选择下载方式')
				chooseDownloadWay(info)
			} else {
				d('不重弹，流程结束')
				logI('UPD', '取消下载方式选择: ' + msg)
			}
		}
	})
}

function showUpdateDialog(info: UpdateInfo): void {
	d('showUpdateDialog 弹更新确认 title=' + info.versionName + ' force=' + info.force.toString() + ' noteLen=' + info.note.length.toString())
	uni.showModal({
		title: '发现新版本 ' + info.versionName,
		content: info.note.length > 0 ? info.note : '修复已知问题，优化体验。',
		confirmText: '立即更新',
		cancelText: info.force ? '' : '下次再说',
		showCancel: !info.force,
		success: (r) => {
			d('更新确认弹层结果 confirm=' + r.confirm.toString() + ' cancel=' + r.cancel.toString())
			if (r.confirm) {
				d('用户点立即更新，进入选通道')
				chooseDownloadWay(info)
			} else if (info.force) {
				// 强制更新：取消也不放行，再次弹窗
				d('强制更新点取消，弹必须更新提示')
				uni.showModal({
					title: '需要更新',
					content: '当前版本过旧，必须更新后才能继续使用。',
					showCancel: false,
					confirmText: '立即更新',
					success: () => {
						d('强制更新二次确认，进入选通道')
						chooseDownloadWay(info)
					}
				})
			}
		},
		fail: (e) => {
			d('更新确认弹层调用失败 err=' + str(e))
		}
	})
}
