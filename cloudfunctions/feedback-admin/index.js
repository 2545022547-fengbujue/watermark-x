// 反馈管理后端：登录 / 列表 / 统计 / 详情 / 删除 / 密钥设置
// 事件来源：管理端 Web SDK callFunction（event 即对象，body 为空）与 SDK 直调（同结构）。
// 鉴权双通道：① body.token 在 app_admin_tokens 且未过期（App 端登录态）；② sha256(adminKey) == app_admin_config.key_hash（H5/脚本口令）。
// register：app_admin_users 表为空时允许创建管理员（仅一个），否则拒绝；login 校验邮箱密码发 30 天 token；logout 删 token。
const cloudbase = require('@cloudbase/node-sdk')
const crypto = require('crypto')

const app = cloudbase.init({ env: process.env.TCB_ENV || process.env.SCF_NAMESPACE })
const db = app.rdb()

const CONFIG_ID = 1
const MAX_IDS = 100
const MAX_LOG_CHARS = 200000
const PAGE_MAX = 50

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex')
}

function fail(code) { return { ok: false, error: code } }

function parseBody(event) {
  if (event && typeof event.body === 'string') {
    try { return JSON.parse(event.body) } catch (e) { return null }
  }
  if (event && typeof event.body === 'object' && event.body !== null) return event.body
  return event || null
}

// 表结构变化时 query 返回的 error 对象直接透传给调用方，便于定位
function pgErr(e) {
  return { ok: false, error: 'SERVER_ERROR', detail: e && e.message ? String(e.message).slice(0, 200) : '' }
}

async function readKeyHash() {
  const { data, error } = await db.from('app_admin_config')
    .select('key_hash').eq('id', CONFIG_ID).maybeSingle()
  if (error) throw new Error('config-read: ' + JSON.stringify(error))
  return data && data.key_hash ? data.key_hash : ''
}

function validEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)
}

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000

// 发 token：明文只返回一次，库里存 sha256
async function issueToken(email) {
  const token = crypto.randomBytes(24).toString('hex')
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString()
  const { error } = await db.from('app_admin_tokens').insert({
    token_hash: sha256(token), email: email, expires_at: expiresAt
  })
  if (error) { console.error('issue-token', JSON.stringify(error)); return null }
  return { token: token, expiresAt: expiresAt }
}

// 校验 token，返回邮箱（无效/过期返回空串）
async function checkToken(token) {
  if (!token) return ''
  const { data, error } = await db.from('app_admin_tokens')
    .select('email').eq('token_hash', sha256(String(token)))
    .gt('expires_at', new Date().toISOString()).maybeSingle()
  if (error || !data) return ''
  return data.email || ''
}

async function registerHandler(body) {
  const { count, error } = await db.from('app_admin_users')
    .select('*', { count: 'exact', head: true })
  if (error) return pgErr(error)
  if ((count || 0) > 0) return fail('ALREADY_REGISTERED')
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  if (!validEmail(email)) return fail('BAD_EMAIL')
  if (password.length < 8 || password.length > 64) return fail('BAD_PASSWORD')
  const salt = crypto.randomBytes(16).toString('hex')
  const { error: ie } = await db.from('app_admin_users').insert({
    email: email, salt: salt, password_hash: sha256(salt + password)
  })
  if (ie) return pgErr(ie)
  const t = await issueToken(email)
  if (!t) return fail('SERVER_ERROR')
  return { ok: true, token: t.token, expiresAt: t.expiresAt, email: email }
}

async function loginHandler(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  if (!validEmail(email) || !password) return fail('AUTH')
  const { data, error } = await db.from('app_admin_users')
    .select('*').eq('email', email).maybeSingle()
  if (error) return pgErr(error)
  if (!data || data.password_hash !== sha256(String(data.salt) + password)) return fail('AUTH')
  // 登录成功顺手清理过期 token（失败不影响登录）
  try {
    await db.from('app_admin_tokens').delete().lt('expires_at', new Date().toISOString())
  } catch (e) { /* ignore */ }
  const t = await issueToken(email)
  if (!t) return fail('SERVER_ERROR')
  return { ok: true, token: t.token, expiresAt: t.expiresAt, email: email }
}

exports.main = async (event) => {
  const body = parseBody(event)
  if (!body || typeof body !== 'object') return fail('BAD_JSON')
  const action = typeof body.action === 'string' ? body.action : ''

  try {
    if (action === 'register') return await registerHandler(body)
    if (action === 'login') return await loginHandler(body)
    if (action === 'logout') {
      const token = typeof body.token === 'string' ? body.token : ''
      if (token) {
        await db.from('app_admin_tokens').delete().eq('token_hash', sha256(token))
      }
      return { ok: true }
    }

    if (action === 'setKey') {
      const keyHash = await readKeyHash()
      const newKey = typeof body.newKey === 'string' ? body.newKey : ''
      if (!newKey || newKey.length < 6 || newKey.length > 64) return fail('BAD_KEY')
      if (keyHash) {
        const oldKey = typeof body.oldKey === 'string' ? body.oldKey : ''
        if (!oldKey || sha256(oldKey) !== keyHash) return fail('OLD_KEY_MISMATCH')
      }
      const { error } = await db.from('app_admin_config').upsert({
        id: CONFIG_ID, key_hash: sha256(newKey), updated_at: new Date().toISOString()
      })
      if (error) return pgErr(error)
      return { ok: true }
    }

    // 双通道鉴权：登录 token 优先，口令兜底（H5 与测试脚本通道）
    const tokenEmail = await checkToken(body.token)
    if (!tokenEmail) {
      const keyHash = await readKeyHash()
      if (!keyHash) return fail('NO_KEY_SET')
      const adminKey = typeof body.adminKey === 'string' ? body.adminKey : ''
      if (!adminKey || sha256(adminKey) !== keyHash) return fail('AUTH')
    }

    if (action === 'stats') {
      const { count: total, error: e1 } = await db.from('app_feedback')
        .select('*', { count: 'exact', head: true })
      if (e1) return pgErr(e1)
      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
      const { count: today, error: e2 } = await db.from('app_feedback')
        .select('*', { count: 'exact', head: true }).gt('created_at', todayStart.toISOString())
      if (e2) return pgErr(e2)
      const { count: withFiles, error: e3 } = await db.from('app_feedback_files')
        .select('*', { count: 'exact', head: true })
      if (e3) return pgErr(e3)
      const { count: unread, error: e4 } = await db.from('app_feedback')
        .select('*', { count: 'exact', head: true })
        .eq('admin_read', false).eq('archived', false)
      if (e4) return pgErr(e4)
      return { ok: true, stats: { total: total || 0, today: today || 0, fileCount: withFiles || 0, unread: unread || 0 } }
    }

    if (action === 'list') {
      let limit = Number.isFinite(body.limit) ? Math.trunc(body.limit) : 20
      let offset = Number.isFinite(body.offset) ? Math.trunc(body.offset) : 0
      if (limit < 1) limit = 20
      if (limit > PAGE_MAX) limit = PAGE_MAX
      if (offset < 0) offset = 0
      // 归档视图开关：默认只看未归档；archived=true 只看已归档
      const wantArchived = body.archived === true

      let q = db.from('app_feedback')
        .select('id, content, version_name, version_code, device_model, os_version, attach_log, admin_read, archived, created_at')
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1)
      q = wantArchived ? q.eq('archived', true) : q.eq('archived', false)
      const { data, error } = await q
      if (error) return pgErr(error)

      const rows = Array.isArray(data) ? data : []
      // 附件计数：一次查出范围内 feedback_id，函数内聚合
      const counts = {}
      if (rows.length) {
        const ids = rows.map(function (r) { return r.id })
        const { data: frows, error: fe } = await db.from('app_feedback_files')
          .select('feedback_id').in('feedback_id', ids)
        if (fe) return pgErr(fe)
        for (const f of (frows || [])) counts[f.feedback_id] = (counts[f.feedback_id] || 0) + 1
      }
      return { ok: true, rows: rows.map(function (r) {
        return {
          id: r.id, content: r.content, versionName: r.version_name, versionCode: r.version_code,
          deviceModel: r.device_model, osVersion: r.os_version, attachLog: r.attach_log,
          read: r.admin_read, archived: r.archived,
          createdAt: r.created_at, fileCount: counts[r.id] || 0
        }
      }) }
    }

    if (action === 'setFlags') {
      const ids = Array.isArray(body.ids) ? body.ids.filter(function (x) { return Number.isFinite(x) && x > 0 }) : []
      if (!ids.length) return fail('BAD_IDS')
      if (ids.length > MAX_IDS) return fail('TOO_MANY_IDS')
      const patch = {}
      if (typeof body.adminRead === 'boolean') patch.admin_read = body.adminRead
      if (typeof body.archived === 'boolean') patch.archived = body.archived
      if (!Object.keys(patch).length) return fail('BAD_FLAGS')
      const { error, count } = await db.from('app_feedback').update(patch).in('id', ids)
      if (error) return pgErr(error)
      return { ok: true, updated: count != null ? count : ids.length }
    }

    if (action === 'detail') {
      const id = Number.isFinite(body.id) ? Math.trunc(body.id) : 0
      if (id <= 0) return fail('BAD_ID')
      const { data, error } = await db.from('app_feedback').select('*').eq('id', id).maybeSingle()
      if (error) return pgErr(error)
      if (!data) return fail('NOT_FOUND')
      // 打开详情即标已读（失败不影响返回）
      if (data.admin_read !== true) {
        await db.from('app_feedback').update({ admin_read: true }).eq('id', id)
      }
      const { data: files, error: fe } = await db.from('app_feedback_files')
        .select('id, filename, mime, size_bytes, data_base64').eq('feedback_id', id)
      if (fe) return pgErr(fe)
      if (data.log_content && data.log_content.length > MAX_LOG_CHARS) {
        data.log_content = data.log_content.slice(0, MAX_LOG_CHARS)
      }
      return { ok: true, row: {
        id: data.id, content: data.content, versionName: data.version_name,
        versionCode: data.version_code, deviceModel: data.device_model, osVersion: data.os_version,
        attachLog: data.attach_log, logContent: data.log_content || '', createdAt: data.created_at,
        read: data.admin_read, archived: data.archived,
        files: (files || []).map(function (f) {
          return { id: f.id, filename: f.filename, mime: f.mime, size: f.size_bytes, data: f.data_base64 }
        })
      } }
    }

    if (action === 'delete') {
      const ids = Array.isArray(body.ids) ? body.ids.filter(function (x) { return Number.isFinite(x) && x > 0 }) : []
      if (!ids.length) return fail('BAD_IDS')
      if (ids.length > MAX_IDS) return fail('TOO_MANY_IDS')
      const { error, count } = await db.from('app_feedback').delete().in('id', ids)
      if (error) return pgErr(error)
      return { ok: true, deleted: count != null ? count : ids.length }
    }

    return fail('BAD_ACTION')
  } catch (e) {
    console.error('admin-main', e && e.message)
    return pgErr(e)
  }
}
