import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, resolve } from 'node:path'

const cooldownMs = 5 * 60 * 1000
export const cliDeadlineMs = 600

function warnFallback({ stateDir, httpUrl }, home, body, err, reason = 'http_fallback') {
  if (!stateDir) return
  let lock
  let fd
  try {
    const state = resolve(stateDir, `.${body.source}-${reason}`)
    lock = `${state}.lock`
    const logPath = process.env.MNEME_WARN_LOG_PATH || resolve(home, '.claude', 'hooks', 'hook-warn.jsonl')
    mkdirSync(stateDir, { recursive: true })
    try {
      fd = openSync(lock, 'wx')
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(lock).mtimeMs <= 30_000) return
        unlinkSync(lock)
      } catch (reclaimError) {
        if (reclaimError.code !== 'ENOENT') throw reclaimError
      }
      fd = openSync(lock, 'wx')
    }
    const now = Date.now()
    let last = 0
    try { last = Number(readFileSync(state, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (now - last < cooldownMs) return
    let safeUrl = 'invalid_url'
    try {
      const url = new URL(httpUrl)
      // Configuration may carry credentials in userinfo, query or custom paths.
      safeUrl = url.origin + (url.pathname === '/recall' ? '/recall' : '')
    } catch {}
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, JSON.stringify({
      ts: new Date(now).toISOString(), hook: body.source, reason, err,
      httpUrl: safeUrl, sessionId: body.session_id,
    }) + '\n', 'utf8')
    writeFileSync(state, String(now), 'utf8')
  } catch (error) {
    if (error.code !== 'EEXIST') process.stderr.write(`[mneme] fallback warning could not be recorded (${error.code || 'unknown'})\n`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
        unlinkSync(lock)
      } catch (error) {
        process.stderr.write(`[mneme] fallback warning lock cleanup failed (${error.code || 'unknown'})\n`)
      }
    }
  }
}

function jsonHeaders(requestHeaders, data) {
  const headers = { ...requestHeaders, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
  if (process.env.MNEME_HOST_TOKEN) headers.Authorization = `Bearer ${process.env.MNEME_HOST_TOKEN}`
  return headers
}

// Best effort and same origin. A timeout might mean the server has already
// recorded the display. Never retry or settle against a different database.
export async function settleDisplay(cfg, token, ids, requestHeaders) {
  if (!cfg.httpUrl || typeof token !== 'string' || !token) return
  try {
    const url = new URL(cfg.httpUrl)
    url.pathname = url.pathname.replace(/\/+$/, '') + '/settle'
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    const data = JSON.stringify({ receipt_token: token, injected_ids: ids })
    const headers = jsonHeaders(requestHeaders, data)
    await new Promise(done => {
      const req = request(url, { method: 'POST', headers, signal: AbortSignal.timeout(400) }, response => {
        response.resume()
        response.once('close', done)
      })
      req.once('error', done)
      req.end(data)
    })
  } catch {}
}

export async function recallOverHttp(cfg, home, body, { headers: requestHeaders } = {}) {
  if (!cfg.httpUrl) return null
  const signal = AbortSignal.timeout(Math.min(cfg.httpTimeoutMs, 2 ** 31 - 1))
  let failure
  try {
    const url = new URL(cfg.httpUrl)
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    const data = JSON.stringify(body)
    const headers = jsonHeaders(requestHeaders, data)
    const reply = await new Promise((resolveReply, reject) => {
      const req = request(url, { method: 'POST', headers, signal }, response => {
        // Authentication and privacy denials must survive the CLI fallback.
        if (response.statusCode === 401 || response.statusCode === 403) {
          response.destroy()
          warnFallback(cfg, home, body, 'HTTP ' + response.statusCode, 'http_auth_denied')
          resolveReply({ payload: { hits: [] } })
          return
        }
        if (response.statusCode !== 200) {
          response.destroy()
          resolveReply({ error: `HTTP ${response.statusCode}` })
          return
        }
        let json = ''
        response.setEncoding('utf8')
        response.on('data', chunk => json += chunk)
        response.on('error', reject)
        response.on('end', () => {
          try { resolveReply({ payload: JSON.parse(json) }) }
          catch { resolveReply({ error: 'invalid_response' }) }
        })
      })
      req.on('error', reject)
      req.end(data)
    })
    if (Array.isArray(reply.payload?.hits)) return reply.payload
    failure = reply.error || 'invalid_response'
  } catch (error) {
    // Use only a transport classification, never raw errors or request headers.
    const code = error.code || error.cause?.code
    failure = signal.aborted ? 'timeout'
      : ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH'].includes(code) ? code
        : 'request_failed'
  }
  warnFallback(cfg, home, body, failure)
  return null
}
