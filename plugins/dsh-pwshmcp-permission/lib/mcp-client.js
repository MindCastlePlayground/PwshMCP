/**
 * Standard MCP stdio (JSON-RPC 2.0) client for PwshMCP.
 *
 * Connects to `PwshMcp.Host.exe mcp --client <client> --display-name <name>`
 * using the exact same newline-delimited JSON-RPC 2.0 MCP protocol as any
 * other MCP client, so PwshMCP's Server/Broker/Tray cannot distinguish these
 * requests from normal MCP calls.
 *
 * @module @pwshmcp/dsh-pwshmcp-permission/lib/mcp-client
 */
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import {
  Defaults,
  ErrorCodes,
  McpMethods,
  PluginMeta,
  PwshMcpPrivileges,
  PwshMcpStates,
  PwshMcpTools,
  TerminalPwshMcpStates,
} from './constants.js'

/**
 * Structured error raised when PwshMCP rejects, cancels, or cannot execute a command.
 */
export class PwshMcpClientError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'PwshMcpClientError'
    this.code = code
  }
}

/**
 * Sleep for `ms` milliseconds, rejecting early if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new PwshMcpClientError('tool call aborted', ErrorCodes.TOOL_ABORTED))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new PwshMcpClientError('tool call aborted', ErrorCodes.TOOL_ABORTED))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Clamp and sanitize a string for PwshMCP audit fields (`description` / `taskName`).
 *
 * @param {string} text
 * @param {number} maxChars
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeField(text, maxChars, fallback) {
  const cleaned = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (cleaned === '') return fallback
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 3)}...`
}

/**
 * Parse the JSON text envelope returned by PwshMCP's `tools/call` result.
 *
 * @param {unknown} result
 * @returns {{ payload: Record<string, unknown>, isError: boolean }}
 */
function parseToolResponse(result) {
  const isError = result?.isError === true
  const firstText = Array.isArray(result?.content)
    ? result.content.find((block) => block?.type === 'text' && typeof block.text === 'string')?.text
    : undefined
  if (firstText === undefined) {
    throw new PwshMcpClientError('PwshMCP returned an empty tool response', ErrorCodes.PWSHMCP_UNAVAILABLE)
  }
  let payload
  try {
    payload = JSON.parse(firstText)
  } catch {
    throw new PwshMcpClientError(`PwshMCP returned non-JSON payload: ${firstText.slice(0, 200)}`, ErrorCodes.PWSHMCP_UNAVAILABLE)
  }
  return { payload, isError }
}

/**
 * Managed stdio MCP client for `PwshMcp.Host.exe mcp`.
 */
export class PwshMcpClient {
  /**
   * @param {object} [options]
   * @param {string} [options.command] - Path to PwshMcp.Host.exe
   * @param {string[]} [options.args] - Explicit args (defaults to `['mcp', '--client', client, '--display-name', displayName]`)
   * @param {string} [options.client] - `--client` key
   * @param {string} [options.displayName] - `--display-name` label
   * @param {number} [options.pollIntervalMs] - Status polling interval
   * @param {number} [options.rpcTimeoutMs] - Per-RPC timeout
   */
  constructor(options = {}) {
    this.command = options.command ?? Defaults.COMMAND
    this.client = options.client ?? Defaults.CLIENT
    this.displayName = options.displayName ?? Defaults.DISPLAY_NAME
    this.args = Array.isArray(options.args)
      ? [...options.args]
      : ['mcp', '--client', this.client, '--display-name', this.displayName]
    this.pollIntervalMs = options.pollIntervalMs ?? Defaults.POLL_INTERVAL_MS
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? Defaults.RPC_TIMEOUT_MS

    this.child = null
    this.reader = null
    this.nextId = 1
    this.pending = new Map()
    this.readyPromise = null
    this.disposed = false
  }

  /**
   * Ensure the PwshMCP stdio child process is running and initialized.
   *
   * @returns {Promise<void>}
   */
  async ensureConnected() {
    if (this.disposed) {
      throw new PwshMcpClientError('PwshMCP client has been disposed', ErrorCodes.PWSHMCP_UNAVAILABLE)
    }
    if (this.child !== null && !this.child.killed && this.child.exitCode === null && this.readyPromise !== null) {
      return this.readyPromise
    }
    this.readyPromise = this.#connect()
    try {
      await this.readyPromise
    } catch (error) {
      this.readyPromise = null
      throw error
    }
  }

  async #connect() {
    this.#cleanupProcess()
    let child
    try {
      child = spawn(this.command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      throw new PwshMcpClientError(
        `Failed to start PwshMCP host (${this.command}): ${error instanceof Error ? error.message : String(error)}`,
        ErrorCodes.PWSHMCP_UNAVAILABLE,
      )
    }

    this.child = child
    this.reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.reader.on('line', (line) => this.#onLine(line))

    const failAll = (reason) => {
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new PwshMcpClientError(reason, ErrorCodes.PWSHMCP_UNAVAILABLE))
      }
      this.pending.clear()
      if (this.child === child) {
        this.child = null
        this.reader = null
        this.readyPromise = null
      }
    }

    child.on('error', (error) => {
      failAll(`PwshMCP host process error: ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      failAll(`PwshMCP host exited unexpectedly (code=${code}, signal=${signal})`)
    })

    await this.#sendRpc(McpMethods.INITIALIZE, {
      protocolVersion: PluginMeta.PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: this.displayName,
        title: this.displayName,
        version: PluginMeta.VERSION,
      },
    })
  }

  #onLine(line) {
    const trimmed = line.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      return
    }
    if (message.id === undefined || message.id === null) return
    const waiter = this.pending.get(message.id)
    if (waiter === undefined) return
    this.pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error !== undefined) {
      waiter.reject(
        new PwshMcpClientError(
          `PwshMCP JSON-RPC error (${message.error.code}): ${message.error.message}`,
          ErrorCodes.PWSHMCP_UNAVAILABLE,
        ),
      )
    } else {
      waiter.resolve(message.result)
    }
  }

  #sendRpc(method, params, signal) {
    if (signal?.aborted) {
      return Promise.reject(new PwshMcpClientError('tool call aborted', ErrorCodes.TOOL_ABORTED))
    }
    if (this.child === null || this.child.stdin === null || this.child.exitCode !== null) {
      return Promise.reject(new PwshMcpClientError('PwshMCP host is not connected', ErrorCodes.PWSHMCP_UNAVAILABLE))
    }
    const id = this.nextId++
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        this.pending.delete(id)
        cleanup()
        reject(new PwshMcpClientError('tool call aborted', ErrorCodes.TOOL_ABORTED))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(new PwshMcpClientError(`PwshMCP RPC "${method}" timed out`, ErrorCodes.PWSHMCP_UNAVAILABLE))
      }, this.rpcTimeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        timer,
        resolve: (value) => {
          cleanup()
          resolve(value)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })

      this.child.stdin.write(line, 'utf8', (err) => {
        if (err) {
          this.pending.delete(id)
          cleanup()
          reject(new PwshMcpClientError(`Failed to write to PwshMCP stdin: ${err.message}`, ErrorCodes.PWSHMCP_UNAVAILABLE))
        }
      })
    })
  }

  /**
   * Call a standard PwshMCP MCP tool via `tools/call`.
   *
   * @param {string} name
   * @param {Record<string, unknown>} args
   * @param {AbortSignal | undefined} [signal]
   * @returns {Promise<{ payload: Record<string, unknown>, isError: boolean }>}
   */
  async callTool(name, args, signal) {
    await this.ensureConnected()
    const result = await this.#sendRpc(McpMethods.TOOLS_CALL, { name, arguments: args }, signal)
    return parseToolResponse(result)
  }

  /**
   * List tools advertised by PwshMCP (`tools/list`).
   *
   * @param {AbortSignal | undefined} [signal]
   * @returns {Promise<unknown>}
   */
  async listTools(signal) {
    await this.ensureConnected()
    return this.#sendRpc(McpMethods.TOOLS_LIST, {}, signal)
  }

  /**
   * Submit a PowerShell command through PwshMCP (`privilege: "elevated"` so it
   * goes through Tray approval), wait for completion, and read full stdout.
   *
   * @param {object} request
   * @param {string} request.code
   * @param {string} request.description
   * @param {string} request.taskName
   * @param {string} request.cwd
   * @param {string} [request.privilege]
   * @param {Record<string, string | null>} [request.env]
   * @param {number} [request.timeoutSeconds]
   * @param {AbortSignal | undefined} [request.signal]
   * @returns {Promise<{ jobId: string, state: string, exitCode: number, stdout: string, stderr: string, cancelled: boolean, timedOut: boolean }>}
   */
  async executeCommand({
    code,
    description,
    taskName,
    cwd,
    privilege = PwshMcpPrivileges.ELEVATED,
    env,
    timeoutSeconds,
    signal,
  }) {
    const runArgs = {
      code,
      description: sanitizeField(description, Defaults.MAX_DESCRIPTION_CHARS, 'Execute command'),
      taskName: sanitizeField(taskName, Defaults.MAX_TASK_NAME_CHARS, 'DSH task'),
      cwd,
      privilege,
      ...(env !== undefined && Object.keys(env).length > 0 ? { env } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds: Math.max(1, Math.min(86400, Math.ceil(timeoutSeconds))) } : {}),
    }

    const submit = await this.callTool(PwshMcpTools.RUN, runArgs, signal)
    if (submit.isError || submit.payload.ok === false) {
      const errDetail = submit.payload.error ?? 'submit_failed'
      throw new PwshMcpClientError(`PwshMCP failed to submit command: ${String(errDetail)}`, ErrorCodes.PWSHMCP_UNAVAILABLE)
    }

    const jobId = submit.payload.id ?? submit.payload.job?.id
    if (typeof jobId !== 'string' || jobId === '') {
      throw new PwshMcpClientError('PwshMCP run response did not include a job id', ErrorCodes.PWSHMCP_UNAVAILABLE)
    }

    let job = submit.payload.job
    while (job === undefined || !TerminalPwshMcpStates.has(job.state)) {
      try {
        await delay(this.pollIntervalMs, signal)
      } catch (error) {
        await this.cancelJobBestEffort(jobId)
        throw error
      }
      const status = await this.callTool(PwshMcpTools.STATUS, { id: jobId }, signal)
      if (status.isError || status.payload.ok === false) {
        throw new PwshMcpClientError(
          `PwshMCP status check failed: ${String(status.payload.error ?? 'unknown')}`,
          ErrorCodes.PWSHMCP_UNAVAILABLE,
        )
      }
      job = status.payload.job
    }

    if (job.state === PwshMcpStates.REJECTED) {
      throw new PwshMcpClientError(
        'The out-of-workspace write request was rejected in PwshMCP Tray.',
        ErrorCodes.PWSHMCP_REJECTED,
      )
    }
    if (job.state === PwshMcpStates.EXPIRED) {
      throw new PwshMcpClientError(
        'The out-of-workspace write approval request expired in PwshMCP Tray.',
        ErrorCodes.PWSHMCP_REJECTED,
      )
    }
    if (job.state === PwshMcpStates.OUTCOME_UNKNOWN) {
      throw new PwshMcpClientError(
        'PwshMCP lost contact with the execution worker; outcome is unknown.',
        ErrorCodes.PWSHMCP_UNAVAILABLE,
      )
    }

    const stdout = await this.readFullOutput(jobId, signal)
    const stderr = typeof job.result?.error === 'string' ? job.result.error : ''
    const cancelled = job.state === PwshMcpStates.CANCELLED || job.result?.cancelled === true
    const timedOut = !cancelled && stderr.trim() === 'Timed out.' && job.result?.exitCode === -1
    const exitCode = typeof job.result?.exitCode === 'number'
      ? job.result.exitCode
      : (job.state === PwshMcpStates.SUCCEEDED ? 0 : 1)

    return { jobId, state: job.state, exitCode, stdout, stderr, cancelled, timedOut }
  }

  /**
   * Read full stdout from PwshMCP using the cursor-based `output` tool.
   *
   * @param {string} jobId
   * @param {AbortSignal | undefined} [signal]
   * @returns {Promise<string>}
   */
  async readFullOutput(jobId, signal) {
    let cursor = 0
    const chunks = []
    for (let guard = 0; guard < 1024; guard += 1) {
      const res = await this.callTool(PwshMcpTools.OUTPUT, { id: jobId, cursor }, signal)
      if (res.isError || res.payload.ok === false) break
      const text = typeof res.payload.output === 'string' ? res.payload.output : ''
      if (text.length > 0) chunks.push(text)
      const nextCursor = typeof res.payload.cursor === 'number' ? res.payload.cursor : cursor
      if (nextCursor <= cursor || text.length === 0) break
      cursor = nextCursor
    }
    return chunks.join('')
  }

  /**
   * Best-effort cancellation when the caller's AbortSignal fires.
   *
   * @param {string} jobId
   */
  async cancelJobBestEffort(jobId) {
    try {
      await this.callTool(PwshMcpTools.CANCEL, { id: jobId })
    } catch {
      // Best-effort cancellation during abort; ignore transport errors.
    }
  }

  #cleanupProcess() {
    if (this.reader !== null) {
      try {
        this.reader.close()
      } catch {
        // Ignore close errors.
      }
      this.reader = null
    }
    if (this.child !== null) {
      try {
        this.child.kill()
      } catch {
        // Ignore kill errors.
      }
      this.child = null
    }
  }

  /**
   * Dispose the client and terminate the underlying PwshMCP stdio host process.
   */
  dispose() {
    this.disposed = true
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new PwshMcpClientError('PwshMCP client disposed', ErrorCodes.PWSHMCP_UNAVAILABLE))
    }
    this.pending.clear()
    this.#cleanupProcess()
    this.readyPromise = null
  }
}
