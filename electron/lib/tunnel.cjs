// SSH tunnels. A connection whose config has `ssh` reaches its database
// through an SSH server (a bastion): Graphite logs in there and listens on a
// local port (127.0.0.1, a random one); every socket the driver opens to that
// port is forwarded over the SSH connection to the database's host and port,
// as seen from the SSH server ("localhost" = the SSH server itself).
//
// config.ssh = { host, port = 22, user, auth: 'password' | 'key' | 'agent',
//                keyFile (auth 'key'; empty = ~/.ssh/id_ed25519, id_ecdsa, id_rsa),
//                secret (the password, or the key's passphrase) }
//
// The driver gets a copy of the config pointing at the local port, plus
// `tunnelHost` (the real host name) so TLS still checks the certificate
// against it (lib/tls.cjs). MongoDB URLs are rewritten with
// directConnection=true; Oracle over TLS goes through a local HTTPS proxy
// (CONNECT), the way its driver keeps checking the real host name.
//
// One SSH connection per (SSH server, user, credentials, database endpoint), shared by the
// connections and background jobs using it, closed shortly after the last one.
// Host keys are trusted on first use and remembered in
// <userData>/ssh-known-hosts.json; a changed key is refused.
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { t } = require('../../shared/i18n.mjs')

const IDLE_CLOSE_MS = 3000
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

let knownFile = null
const pool = new Map() // key → Tunnel

function setStore(dir) {
  knownFile = path.join(dir, 'ssh-known-hosts.json')
}

const wants = (c) => !!(c && c.ssh && typeof c.ssh === 'object' && String(c.ssh.host || '').trim())

const fail = (msg) => Object.assign(new Error(msg), { user: true })
const home = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p)

// "host:port", "[v6]:port" or "host" → { host, port }
function splitHostPort(s, defPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) || /^([^:]+)(?::(\d+))?$/.exec(s)
  if (!m) return { host: s, port: defPort }
  return { host: m[1], port: Number(m[2]) || defPort }
}

// Where the database is (from the SSH server) and how to point the driver at
// the local end: { host, port, proxy, apply(localPort) → config }.
function endpoint(c, engine) {
  const family = engine?.family
  if (family === 'mongo') {
    const url = String(c.url || '').trim() || 'mongodb://localhost:27017'
    if (/^mongodb\+srv:/i.test(url)) throw fail(t('O túnel SSH não funciona com endereços mongodb+srv://. Use mongodb://host:porta do servidor.'))
    const m = /^(mongodb:\/\/)([^@/?]*@)?([^/?]+)(.*)$/i.exec(url)
    if (!m) throw fail(t('URL do MongoDB inválida.'))
    if (m[3].includes(',')) throw fail(t('O túnel SSH leva a um servidor só: informe um host, não uma lista.'))
    const { host, port } = splitHostPort(m[3], 27017)
    let rest = m[4] || ''
    if (!/[?&]directConnection=/i.test(rest)) rest += rest.includes('?') ? '&directConnection=true' : (rest.startsWith('/') ? '' : '/') + '?directConnection=true'
    return { host, port, apply: (lp) => ({ ...c, url: `${m[1]}${m[2] || ''}127.0.0.1:${lp}${rest}`, tunnelHost: host }) }
  }
  // ClickHouse and Trino also take a full http(s):// URL as the host.
  if ((family === 'clickhouse' || family === 'trino') && /^https?:\/\//i.test(c.host || '')) {
    const u = new URL(c.host)
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
    return {
      host: u.hostname,
      port,
      apply: (lp) => {
        const v = new URL(c.host)
        v.hostname = '127.0.0.1'
        v.port = String(lp)
        return { ...c, host: v.toString().replace(/\/+$/, ''), tunnelHost: u.hostname }
      },
    }
  }
  const hosts = String(c.host || 'localhost').split(',').map((h) => h.trim()).filter(Boolean)
  if (hosts.length > 1) throw fail(t('O túnel SSH leva a um servidor só: informe um host, não uma lista.'))
  const { host, port: inHost } = hosts[0] && hosts[0].includes(':') && !c.port ? splitHostPort(hosts[0], 0) : { host: hosts[0] || 'localhost', port: 0 }
  const port = Number(c.port) || inHost || Number(engine?.port) || 0
  if (!port) throw fail(t('Informe a porta do banco para usar o túnel SSH.'))
  // Oracle checks the certificate against the host it dialed; through an HTTPS
  // proxy it dials (and checks) the real one.
  if (family === 'oracle' && c.ssl) return { host, port, proxy: true, apply: (lp) => ({ ...c, host, port: String(port), httpsProxy: '127.0.0.1', httpsProxyPort: lp, tunnelHost: host }) }
  return { host, port, apply: (lp) => ({ ...c, host: '127.0.0.1', port: String(lp), tunnelHost: host }) }
}

// --- host keys (trust on first use) ---------------------------------------------

function readKnown() {
  try {
    return JSON.parse(fs.readFileSync(knownFile, 'utf8'))
  } catch {
    return {}
  }
}

function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

// --- the SSH connection -------------------------------------------------------------

function authOptions(ssh) {
  const auth = ssh.auth || 'password'
  if (auth === 'agent') {
    const agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK
    if (!agent) throw fail(t('Não achei o agente SSH (SSH_AUTH_SOCK). Inicie o ssh-agent ou use uma chave.'))
    return { agent }
  }
  if (auth === 'key') {
    const files = ssh.keyFile ? [home(String(ssh.keyFile).trim())] : DEFAULT_KEYS.map((k) => path.join(os.homedir(), '.ssh', k))
    const file = files.find((f) => fs.existsSync(f))
    if (!file) throw fail(ssh.keyFile ? t('Não achei a chave SSH {file}.', { file: ssh.keyFile }) : t('Não achei uma chave em ~/.ssh (id_ed25519, id_ecdsa ou id_rsa). Escolha o arquivo da chave.'))
    let privateKey
    try {
      privateKey = fs.readFileSync(file)
    } catch (e) {
      throw fail(t('Não consegui ler a chave SSH {file}: {error}', { file: path.basename(file), error: e.code || e.message }))
    }
    return { privateKey, passphrase: ssh.secret || undefined, keyFile: file }
  }
  return { password: ssh.secret || '', tryKeyboard: true }
}

function sshError(e, ssh, where) {
  const msg = String(e?.message || e)
  const code = e?.code || e?.level
  if (/authentication methods failed/i.test(msg)) return fail(t('O servidor SSH {host} recusou o login de {user}. Confira o usuário e a senha ou a chave.', { host: where, user: ssh.user || '?' }))
  if (/no passphrase given/i.test(msg)) return fail(t('A chave SSH tem senha (passphrase): informe-a no campo da senha.'))
  if (/Cannot parse privateKey.*(decrypt|passphrase|bad)/i.test(msg)) return fail(t('A senha da chave SSH (passphrase) não confere.'))
  if (/Cannot parse privateKey/i.test(msg)) return fail(t('Não entendi o arquivo da chave SSH: {error}', { error: msg.replace(/^Cannot parse privateKey: /, '') }))
  if (/Timed out while waiting for handshake/i.test(msg) || code === 'ETIMEDOUT') return fail(t('O servidor SSH {host} não respondeu a tempo.', { host: where }))
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return fail(t('Não encontrei o servidor SSH {host}.', { host: where }))
  if (code === 'ECONNREFUSED') return fail(t('O servidor SSH {host} recusou a conexão. A porta está certa?', { host: where }))
  return fail(t('Falha no túnel SSH ({host}): {error}', { host: where, error: msg }))
}

class Tunnel {
  constructor(key, ssh, dst) {
    this.key = key
    this.ssh = ssh
    this.dst = dst // { host, port, proxy }
    this.refs = 0
    this.closed = false
    this.idle = null // pending idle-close timer, null while in use or closed
    // forwardSeq stamps every forwarding failure; a lease snapshots the value
    // when it is born and only reports failures newer than its snapshot, so a
    // stale failure from another connection can never leak into its connect().
    this.forwardSeq = 0
    this.forwardError = null // the most recent forwarding failure message
    // Sockets currently being forwarded, keyed by the socket, each tagged with
    // the lease that opened it — a forwarding failure is attributed to that
    // lease only and never bleeds into the other users of the tunnel.
    this.forwarding = new Map()
    // While a wrapped driver is inside connect(), its lease owns every new
    // forwarded socket; null at all other times.
    this.pendingLease = null
    this.hostKey = null // { fingerprint, isNew }
    this.ready = this.open()
  }

  noteForwardError(err) {
    this.forwardSeq++
    this.forwardError = err?.message || String(err)
  }

  async open() {
    const { Client } = require('ssh2')
    const ssh = this.ssh
    const sshPort = Number(ssh.port) || 22
    const where = `${ssh.host}:${sshPort}`
    const auth = authOptions(ssh)
    const known = knownFile ? readKnown() : {}
    let mismatch = null
    const client = (this.client = new Client())
    await new Promise((resolve, reject) => {
      client
        .on('ready', resolve)
        .on('error', (e) => reject(mismatch || sshError(e, ssh, where)))
        .on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => auth.password || '')))
      // connect() throws right away on a key it can't parse (or decrypt).
      try {
        client.connect({
          host: String(ssh.host).trim(),
          port: sshPort,
          username: String(ssh.user || '').trim() || os.userInfo().username,
          ...auth,
          readyTimeout: 20000,
          keepaliveInterval: 15000,
          keepaliveCountMax: 4,
          hostVerifier: (key) => {
            const fp = fingerprint(key)
            const before = known[where]
            if (before && before !== fp) {
              mismatch = fail(t('A chave do servidor SSH {host} mudou desde a última conexão ({fingerprint}). Se a mudança é esperada, apague a linha dele em {file} e conecte de novo.', { host: where, fingerprint: fp, file: knownFile }))
              return false
            }
            this.hostKey = { fingerprint: fp, isNew: !before }
            return true
          },
        })
      } catch (e) {
        reject(sshError(e, ssh, where))
      }
    })
    if (this.hostKey?.isNew && knownFile) {
      const all = readKnown()
      all[where] = this.hostKey.fingerprint
      try {
        fs.writeFileSync(knownFile, JSON.stringify(all, null, 2), { mode: 0o600 })
      } catch {}
    }
    client.on('close', () => this.close())
    client.on('error', () => this.close())

    const forward = (sock, done) => {
      client.forwardOut('127.0.0.1', sock.remotePort || 0, this.dst.host, this.dst.port, (err, stream) => {
        if (err) {
          // Record the most recent failure on the tunnel and attribute it to
          // the lease whose socket triggered this forward, so other leases
          // sharing the connection keep a clean forwardError().
          this.noteForwardError(err)
          this.forwarding.get(sock)?.noteForward?.()
          this.forwarding.delete(sock)
          sock.destroy()
          return
        }
        this.forwarding.delete(sock)
        done?.()
        sock.on('error', () => stream.destroy())
        stream.on('error', () => sock.destroy())
        sock.pipe(stream).pipe(sock)
      })
    }
    // Plain forwarding, or (Oracle TLS) an HTTPS proxy that only goes to the database.
    const onSocket = this.dst.proxy
      ? (sock) => {
          this.forwarding.set(sock, this.pendingLease || null)
          let head = ''
          const onData = (d) => {
            head += d.toString('latin1')
            if (head.length > 8192) return sock.destroy()
            if (!head.includes('\r\n\r\n')) return
            sock.removeListener('data', onData)
            if (!/^CONNECT \S+ HTTP\/1\.[01]\r\n/i.test(head)) return sock.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n')
            sock.pause()
            forward(sock, () => {
              sock.write('HTTP/1.1 200 Connection established\r\n\r\n')
              sock.resume()
            })
          }
          sock.on('data', onData)
          sock.on('error', () => {})
          sock.on('close', () => this.forwarding.delete(sock))
        }
      : (sock) => {
          this.forwarding.set(sock, this.pendingLease || null)
          sock.on('error', () => {})
          sock.on('close', () => this.forwarding.delete(sock))
          forward(sock)
        }
    const server = (this.server = net.createServer(onSocket))
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    this.localPort = server.address().port
    if (this.closed) throw fail(t('O túnel SSH caiu.'))
  }

  // Full teardown of the SSH connection and the local listener. Idempotent:
  // only the first call (idle timer, an SSH-side drop, or a failed open) does
  // anything, and it always takes the tunnel out of the pool so later
  // acquire() calls build a fresh one.
  close() {
    if (this.closed) return
    this.closed = true
    this.clearIdle()
    if (pool.get(this.key) === this) pool.delete(this.key)
    try {
      this.server?.close()
    } catch {}
    try {
      this.client?.end()
    } catch {}
  }

  clearIdle() {
    if (this.idle) {
      clearTimeout(this.idle)
      this.idle = null
    }
  }
}

/**
 * Opens (or reuses) the tunnel for a connection config. Each successful call
 * hands out exactly one lease, i.e. adds exactly one reference; the matching
 * release() removes exactly that one. Returns
 * { config, release, info, forwardError() }; `config` is what the driver uses.
 *
 * forwardError() reports only the most recent forwarding failure attributed to
 * this lease — a failure on another connection sharing the tunnel never leaks
 * in. The tunnel attributes the sockets of a driver's connect() attempt via
 * wrap(); callers using acquire() directly get the same object shape.
 */
async function acquire(config, engine) {
  const ssh = config.ssh
  const dst = endpoint(config, engine)
  // The credentials are part of the key (hashed): a wrong password must not
  // ride on a tunnel someone opened with the right one.
  const cred = crypto.createHash('sha256').update(String(ssh.secret || '')).digest('hex')
  const key = JSON.stringify([String(ssh.host).trim(), Number(ssh.port) || 22, ssh.user || '', ssh.auth || 'password', ssh.keyFile || '', cred, dst.host, dst.port, !!dst.proxy])
  let tun = pool.get(key)
  if (!tun || tun.closed) {
    tun = new Tunnel(key, ssh, dst)
    pool.set(key, tun)
  }
  // One reference per lease. Re-acquiring a tunnel that is sitting in its idle
  // window cancels the pending close and puts it back into active use.
  tun.refs++
  tun.clearIdle()
  try {
    await tun.ready
  } catch (e) {
    // The open failed: give this lease's reference back. A tunnel that never
    // became ready carries no live users, so tear it down and take it out of
    // the pool; other leases waiting on the same `ready` fail independently
    // and merely release their own references (close() is idempotent).
    tun.refs--
    tun.close()
    throw e
  }
  // Snapshot only once the tunnel is usable: forwarding failures from earlier
  // leases (including ones that failed while this lease was still waiting on
  // `ready`) must not surface as this lease's own connect() failure.
  const seenForwardSeq = tun.forwardSeq
  let lastFailureSeq = null // stamped only with failures of this lease's own forwards
  let released = false
  const lease = {
    _tunnel: tun, // internal back-reference for forwarding attribution
    config: dst.apply(tun.localPort),
    info: { via: `${ssh.user ? ssh.user + '@' : ''}${ssh.host}${Number(ssh.port) && Number(ssh.port) !== 22 ? ':' + ssh.port : ''}`, target: `${dst.host}:${dst.port}`, hostKey: tun.hostKey },
    // Called by the tunnel when a socket attributed to this lease fails to
    // forward; stamps the failure's sequence so forwardError() can show it.
    noteForward() {
      if (tun.forwardSeq > seenForwardSeq) lastFailureSeq = tun.forwardSeq
    },
    forwardError: () => (lastFailureSeq === tun.forwardSeq ? tun.forwardError : null),
    release() {
      // Idempotent: a lease can only ever remove its own single reference.
      if (released) return
      released = true
      if (tun.closed) {
        // The SSH side went away on its own; no timer, no pool entry to fix.
        if (tun.refs > 0) tun.refs--
        return
      }
      tun.refs--
      if (tun.refs <= 0) {
        // Last user gone: arm the delayed close instead of closing outright,
        // so a quick reconnect reuses the warm tunnel.
        tun.clearIdle()
        tun.idle = setTimeout(() => {
          tun.idle = null
          if (!tun.closed && tun.refs <= 0) tun.close()
        }, IDLE_CLOSE_MS)
        tun.idle.unref?.()
      }
    },
  }
  return lease
}

// Wraps a driver so connect() opens the tunnel first and disconnect() lets it go.
// `driver.sourceConfig` keeps the original config (with `ssh`) for new connections.
function wrap(d, config, engine) {
  const connect = d.connect.bind(d)
  const disconnect = d.disconnect.bind(d)
  let lease = null
  d.sourceConfig = config
  d.connect = async () => {
    // A driver asked to connect while already holding a lease (a reconnect
    // without disconnect) must first return the old one, or that reference
    // leaks and the tunnel can never be reclaimed.
    if (lease) {
      lease.release()
      lease = null
    }
    const newLease = await acquire(config, engine)
    lease = newLease
    d.config = newLease.config
    // Attribute every forwarded socket the driver opens while connecting to
    // this lease, so a forwarding failure surfaces on its forwardError() only.
    const tunFor = newLease._tunnel
    tunFor.pendingLease = newLease
    try {
      await connect()
    } catch (e) {
      // connect() failed: the tunnel lease is still ours and must be given
      // back here. Other leases on the same tunnel keep their references and
      // stay connected — release only drops this one.
      const why = newLease.forwardError()
      newLease.release()
      if (lease === newLease) lease = null
      d.config = config
      if (why) throw fail(t('O servidor SSH não conseguiu abrir {target}: {error}. Lembre que o host e a porta do banco são vistos a partir do servidor SSH.', { target: `${endpoint(config, engine).host}:${endpoint(config, engine).port}`, error: why }))
      throw e
    } finally {
      if (tunFor.pendingLease === newLease) tunFor.pendingLease = null
    }
  }
  d.disconnect = async () => {
    try {
      await disconnect()
    } finally {
      // Idempotent by contract: a second disconnect (or one after a failed
      // connect that already released) must not touch the reference count
      // again — release() itself ignores the extra call.
      lease?.release()
      lease = null
    }
  }
  d.tunnelInfo = () => lease?.info || null
  return d
}

function closeAll() {
  for (const tun of [...pool.values()]) tun.close()
}

// Diagnostics/tests: how many tunnels are currently pooled (open or idle).
function pooledCount() {
  return pool.size
}

module.exports = { setStore, wants, wrap, acquire, endpoint, closeAll, pooledCount }
