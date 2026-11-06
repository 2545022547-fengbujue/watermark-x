/**
 * 轻量应用日志：内存环形缓冲 + storage 持久化（跨会话保留最近 200 条）。
 *
 * 用法：logI('LOC', '定位成功 lat=.. lon=..')
 * 查看与导出：pages/log/log.uvue（首页长按定位按钮进入），复制全部即导出。
 *
 * 约定：
 *   - 日志系统自身任何错误都不抛出（吞掉），绝不影响业务
 *   - 每个事件一条：[时间][级别][模块] 消息，模块用大写短代号（LOC/REGE0/SRCH/UPD/CAM/APP/UI）
 *   - 坐标等现场数据随事件记录，便于真机定位问题
 */

export type LogLevel = 'I' | 'W' | 'E'

type LogEntry = {
	t: string
	lv: LogLevel
	tag: string
	msg: string
}

const MAX_MEM = 600
const MAX_PERSIST = 200

let logs: LogEntry[] = []
let seq = 0
let loaded = false

function pad(n: number, w: number): string {
	let s = n.toString()
	while (s.length < w) s = '0' + s
	return s
}

function nowText(): string {
	const d = new Date()
	return pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2) + ' ' +
		pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2) + '.' +
		pad(d.getMilliseconds(), 3)
}

function fmt(e: LogEntry): string {
	return '[' + e.t + '][' + e.lv + '][' + e.tag + '] ' + e.msg
}

function push(lv: LogLevel, tag: string, msg: string): void {
	try {
		const e = { t: nowText(), lv: lv, tag: tag, msg: msg } as LogEntry
		logs.push(e)
		if (logs.length > MAX_MEM) {
			logs.splice(0, logs.length - MAX_MEM)
		}
		seq++
		if (seq % 10 === 0) {
			persist()
		}
	} catch (err) {
		// 日志系统自身故障静默
	}
}

export function logI(tag: string, msg: string): void {
	push('I', tag, msg)
}

export function logW(tag: string, msg: string): void {
	push('W', tag, msg)
}

export function logE(tag: string, msg: string): void {
	push('E', tag, msg)
}

/** 启动时从 storage 恢复上次会话日志（前缀 NEXT 分隔会话） */
export function loadPersisted(): void {
	if (loaded) return
	loaded = true
	try {
		const arr = uni.getStorageSync('wmx_logs') as any
		if (arr != null) {
			const list = arr as string[]
			if ((list as any).length > 0) {
				const sep = { t: nowText(), lv: 'I' as LogLevel, tag: 'NEXT', msg: '↑ 上次会话日志（' + (list as any).length + ' 条）' } as LogEntry
				logs.push(sep)
				for (let i = 0; i < (list as any).length; i++) {
					const e = { t: '', lv: 'I' as LogLevel, tag: '', msg: list[i] } as LogEntry
					logs.push(e)
				}
			}
		}
	} catch (err) {
		// 忽略
	}
}

/** 全量导出文本（复制到剪贴板用） */
export function dumpLogs(): string {
	try {
		const out: string[] = []
		for (let i = 0; i < logs.length; i++) {
			const e = logs[i]
			out.push(e.t.length === 0 ? e.msg : fmt(e))
		}
		if (out.length === 0) return '(暂无日志)'
		return out.join('\n')
	} catch (err) {
		return '(日志导出失败)'
	}
}

/** 页面展示用：只取最近 limit 条 */
export function dumpRecent(limit: number): string {
	try {
		const out: string[] = []
		const start = logs.length > limit ? logs.length - limit : 0
		for (let i = start; i < logs.length; i++) {
			const e = logs[i]
			out.push(e.t.length === 0 ? e.msg : fmt(e))
		}
		if (out.length === 0) return '(暂无日志)'
		return out.join('\n')
	} catch (err) {
		return '(日志导出失败)'
	}
}

export function clearLogs(): void {
	logs = []
	persist()
}

export function logCount(): number {
	return logs.length
}

/** 会话结束时主动落盘（App onHide 也会自动触发） */
export function persist(): void {
	try {
		const arr: string[] = []
		const start = logs.length > MAX_PERSIST ? logs.length - MAX_PERSIST : 0
		for (let i = start; i < logs.length; i++) {
			arr.push(fmt(logs[i]))
		}
		uni.setStorageSync('wmx_logs', arr)
	} catch (err) {
		// 忽略
	}
}
