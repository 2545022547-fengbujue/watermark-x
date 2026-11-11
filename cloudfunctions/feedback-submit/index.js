// 用户反馈提交：校验 -> 限频 -> 写 PG（主表 + 附件表）
// 事件来源两种：网关转发（event.body 为 JSON 字符串）与 SDK 直调（event 即对象）
const cloudbase = require('@cloudbase/node-sdk')

const app = cloudbase.init({ env: process.env.TCB_ENV || process.env.SCF_NAMESPACE })
const db = app.rdb()

const MAX_CONTENT_CHARS = 2000
const MAX_FILES = 3
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_LOG_CHARS = 200000
const RATE_LIMIT_24H = 5

function parseBody(event) {
  if (event && typeof event.body === 'string') {
    try { return JSON.parse(event.body) } catch (e) { return null }
  }
  if (event && typeof event.body === 'object' && event.body !== null) return event.body
  return event || null
}

function fail(code) { return { ok: false, error: code } }

exports.main = async (event) => {
  const body = parseBody(event)
  if (!body || typeof body !== 'object') return fail('BAD_JSON')

  const content = typeof body.content === 'string' ? body.content.trim() : ''
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  if (!content || content.length > MAX_CONTENT_CHARS) return fail('BAD_CONTENT')
  if (!deviceId || deviceId.length > 128) return fail('BAD_DEVICE')

  const versionName = typeof body.versionName === 'string' ? body.versionName.slice(0, 32) : ''
  const versionCode = Number.isFinite(body.versionCode) ? Math.trunc(body.versionCode) : 0
  const deviceModel = typeof body.deviceModel === 'string' ? body.deviceModel.slice(0, 64) : ''
  const osVersion = typeof body.osVersion === 'string' ? body.osVersion.slice(0, 32) : ''
  const attachLog = body.attachLog === true
  let logContent = null
  if (attachLog && typeof body.logContent === 'string' && body.logContent.length <= MAX_LOG_CHARS) {
    logContent = body.logContent
  }

  const files = Array.isArray(body.files) ? body.files : []
  if (files.length > MAX_FILES) return fail('TOO_MANY_FILES')
  const fileRows = []
  for (const f of files) {
    if (!f || typeof f.data !== 'string' || !f.data) return fail('BAD_FILE')
    const buf = Buffer.from(f.data, 'base64')
    if (buf.length === 0 || buf.length > MAX_FILE_BYTES) return fail('FILE_TOO_LARGE')
    fileRows.push({
      filename: (typeof f.name === 'string' ? f.name : '').slice(0, 128),
      mime: (typeof f.mime === 'string' ? f.mime : '').slice(0, 64),
      size_bytes: buf.length,
      data_base64: f.data,
    })
  }

  // 限频：同一设备 24 小时内最多 5 条
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const { count, error } = await db.from('app_feedback')
      .select('*', { count: 'exact', head: true })
      .eq('device_id', deviceId)
      .gt('created_at', since)
    if (error) { console.error('rate-check', JSON.stringify(error)); return fail('SERVER_ERROR') }
    if ((count || 0) >= RATE_LIMIT_24H) return fail('TOO_MANY')
  } catch (e) {
    console.error('rate-check-throw', e && e.message)
    return fail('SERVER_ERROR')
  }

  try {
    const { data, error } = await db.from('app_feedback').insert({
      device_id: deviceId,
      content: content,
      version_name: versionName,
      version_code: versionCode,
      device_model: deviceModel,
      os_version: osVersion,
      attach_log: attachLog,
      log_content: logContent,
    }).select()
    if (error) { console.error('insert-main', JSON.stringify(error)); return fail('SERVER_ERROR') }
    const row = Array.isArray(data) && data.length ? data[0] : null
    const id = row ? row.id : null
    if (fileRows.length && id) {
      const rows = fileRows.map(function (r) {
        return { feedback_id: id, filename: r.filename, mime: r.mime, size_bytes: r.size_bytes, data_base64: r.data_base64 }
      })
      const { error: ferr } = await db.from('app_feedback_files').insert(rows)
      if (ferr) console.error('insert-files', JSON.stringify(ferr))
    }
    return { ok: true, id: id }
  } catch (e) {
    console.error('insert-throw', e && e.message)
    return fail('SERVER_ERROR')
  }
}
