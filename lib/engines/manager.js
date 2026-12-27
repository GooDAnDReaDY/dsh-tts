import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const MODEL_SPECS = {
  kokoro: {
    id: 'kokoro',
    name: 'Kokoro-82M (CPU)',
    approxMb: 350,
    requiresGpu: false,
    files: [
      {
        name: 'kokoro-v0_19.onnx',
        url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files/kokoro-v0_19.onnx',
        minBytes: 1024,
      },
      {
        name: 'voices.json',
        url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files/voices.json',
        minBytes: 1024,
      },
    ],
  },
  f5: {
    id: 'f5',
    name: 'F5-TTS (GPU)',
    approxMb: 2100,
    requiresGpu: true,
    files: [
      {
        name: 'model_1200000.safetensors',
        url: 'https://huggingface.co/SWivid/F5-TTS/resolve/84e5a410d9cead4de2f847e7c9369a6440bdfaca/F5TTS_Base/model_1200000.safetensors',
        minBytes: 1024,
      },
    ],
  },
}

export function createModelManager({ root = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), fetchImpl = fetch } = {}) {
  const baseDir = path.join(String(root), 'data', 'dsh-tts', 'models')
  const activeDownloads = new Map()
  const lastErrors = new Map()

  function getModelPath(engineId) {
    return path.join(baseDir, engineId)
  }

  async function validateFileIntegrity(filePath, minBytes = 1024) {
  try {
    const st = await fs.promises.stat(filePath)
    if (!st.isFile() || st.size < minBytes) return false
    const fd = await fs.promises.open(filePath, 'r')
    const sampleLen = Math.min(st.size, 2048)
    const buf = Buffer.alloc(sampleLen)
    await fd.read(buf, 0, sampleLen, 0)
    await fd.close()

    const str = buf.toString('utf8').trim().toLowerCase()
    if (str.startsWith('<!doctype') || str.startsWith('<html') || str.startsWith('<head') || str.includes('<html')) {
      return false
    }
    if (str.startsWith('404') || str.includes('entry not found') || str.includes('invalid rev id')) {
      return false
    }

    // Reject repetitive dummy bytes (e.g. 2048 bytes of 0x41, 0x2a, etc.)
    if (buf.length >= 2048) {
      let allSame = true
      for (let i = 1; i < buf.length; i++) {
        if (buf[i] !== buf[0]) {
          allSame = false
          break
        }
      }
      if (allSame) return false
    }

    // Format-specific verification
    if (filePath.endsWith('.json')) {
      try {
        const content = await fs.promises.readFile(filePath, 'utf8')
        const parsed = JSON.parse(content)
        if (!parsed || typeof parsed !== 'object') return false
      } catch {
        return false
      }
    } else if (filePath.endsWith('.safetensors')) {
      if (st.size < 16) return false
      const headerLen = buf.readBigUInt64LE(0)
      if (headerLen <= 0n || headerLen > 100n * 1024n * 1024n || BigInt(st.size) < 8n + headerLen) {
        return false
      }
    } else if (filePath.endsWith('.onnx')) {
      if (buf[0] !== 0x08) {
        return false
      }
    }

    return true
  } catch (_err) {
    return false
  }
}

  async function checkFileExists(filePath, minBytes = 1024) {
    return await validateFileIntegrity(filePath, minBytes)
  }

  async function getDirSize(dirPath) {
    try {
      let total = 0
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
      for (const entry of entries) {
        const full = path.join(dirPath, entry.name)
        if (entry.isFile()) {
          const st = await fs.promises.stat(full)
          total += st.size
        }
      }
      return total
    } catch {
      return 0
    }
  }

  async function getStatus(engineId) {
    const spec = MODEL_SPECS[engineId]
    if (!spec) {
      return { id: engineId, installed: false, error: 'unknown engine' }
    }

    const dir = getModelPath(engineId)
    const active = activeDownloads.get(engineId)

    const lastErr = lastErrors.get(engineId)

    if (active) {
      return {
        id: engineId,
        name: spec.name,
        approxMb: spec.approxMb,
        requiresGpu: spec.requiresGpu,
        installed: false,
        downloading: true,
        failed: false,
        error: null,
        progress: active.progress || 0,
        downloadedBytes: active.downloadedBytes || 0,
        totalBytes: active.totalBytes || 0,
      }
    }

    let allFilesExist = true
    for (const f of spec.files) {
      const p = path.join(dir, f.name)
      if (!(await checkFileExists(p, f.minBytes || 1024))) {
        allFilesExist = false
        break
      }
    }

    const sizeBytes = allFilesExist ? await getDirSize(dir) : 0

    return {
      id: engineId,
      name: spec.name,
      approxMb: spec.approxMb,
      requiresGpu: spec.requiresGpu,
      installed: allFilesExist,
      downloading: false,
      failed: !allFilesExist && Boolean(lastErr),
      error: !allFilesExist && lastErr ? lastErr.message : null,
      progress: allFilesExist ? 100 : 0,
      sizeBytes,
    }
  }

  async function listStatus() {
    const out = {}
    for (const id of Object.keys(MODEL_SPECS)) {
      out[id] = await getStatus(id)
    }
    return out
  }

  async function installModel(engineId, options = {}) {
    const spec = MODEL_SPECS[engineId]
    if (!spec) throw new Error(`Unknown engine: ${engineId}`)

    const existing = activeDownloads.get(engineId)
    if (existing && existing.promise) {
      return await existing.promise
    }
    lastErrors.delete(engineId)

    const customFetch = options.fetchImpl || fetchImpl
    const dir = getModelPath(engineId)

    const controller = new AbortController()
    let onAbortListener = null
    if (options.signal) {
      if (options.signal.aborted) controller.abort()
      else {
        onAbortListener = () => controller.abort()
        options.signal.addEventListener('abort', onAbortListener, { once: true })
      }
    }

    const downloadState = {
      progress: 0,
      downloadedBytes: 0,
      totalBytes: spec.approxMb * 1024 * 1024,
      controller,
      promise: null,
    }

    const createdTmpFiles = []

    const execute = async () => {
      await fs.promises.mkdir(dir, { recursive: true })
      let totalDownloaded = 0
      try {
        for (const f of spec.files) {
          if (options.signal?.aborted || controller.signal.aborted) {
            throw new Error('Download aborted')
          }

          const targetFile = path.join(dir, f.name)
          const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
          const tmpFile = path.join(dir, `${f.name}.${nonce}.tmp`)
          createdTmpFiles.push(tmpFile)

          const res = await customFetch(f.url, { signal: controller.signal })
          if (!res.ok) {
            throw new Error(`Failed to download ${f.name}: HTTP ${res.status}`)
          }

          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader()
            const ws = fs.createWriteStream(tmpFile)
            let streamError = null
            const onStreamError = (err) => { streamError = err }
            ws.once('error', onStreamError)
            try {
              while (true) {
                if (streamError) throw streamError
                const { done, value } = await reader.read()
                if (done) break
                if (streamError) throw streamError

                if (!ws.write(value)) {
                  await new Promise((resolve, reject) => {
                    const onDrain = () => { cleanup(); resolve() }
                    const onError = (e) => { cleanup(); reject(e) }
                    const cleanup = () => {
                      ws.removeListener('drain', onDrain)
                      ws.removeListener('error', onError)
                    }
                    ws.once('drain', onDrain)
                    ws.once('error', onError)
                  })
                }
                totalDownloaded += value.length
                downloadState.downloadedBytes = totalDownloaded
                downloadState.progress = Math.min(100, Math.round((totalDownloaded / (downloadState.totalBytes || 1)) * 100))
                if (typeof options.onProgress === 'function') {
                  options.onProgress(downloadState)
                }
              }
            } finally {
              ws.removeListener('error', onStreamError)
              await new Promise((resolve, reject) => {
                ws.end((err) => (err ? reject(err) : resolve()))
              })
            }
          } else if (res.arrayBuffer) {
            const buf = Buffer.from(await res.arrayBuffer())
            totalDownloaded += buf.length
            downloadState.downloadedBytes = totalDownloaded
            downloadState.progress = Math.min(100, Math.round((totalDownloaded / (downloadState.totalBytes || 1)) * 100))
            await fs.promises.writeFile(tmpFile, buf)
          } else if (typeof res.text === 'function') {
            const txt = await res.text()
            const buf = Buffer.from(txt, 'utf8')
            totalDownloaded += buf.length
            downloadState.downloadedBytes = totalDownloaded
            await fs.promises.writeFile(tmpFile, buf)
          }

          const minExpected = f.minBytes || 1024
          const st = await fs.promises.stat(tmpFile)
          if (st.size < minExpected) {
            throw new Error(`File ${f.name} truncated: got ${st.size} bytes, expected at least ${minExpected}`)
          }
          const valid = await validateFileIntegrity(tmpFile, minExpected)
          if (!valid) {
            throw new Error(`File ${f.name} failed integrity check: invalid format or HTML error`)
          }

          await fs.promises.rename(tmpFile, targetFile)
          const idx = createdTmpFiles.indexOf(tmpFile)
          if (idx !== -1) createdTmpFiles.splice(idx, 1)
        }

        downloadState.progress = 100
        lastErrors.delete(engineId)
        activeDownloads.delete(engineId)
        return await getStatus(engineId)
      } catch (err) {
        for (const tmp of createdTmpFiles) {
          await fs.promises.rm(tmp, { force: true }).catch((_err) => { if (_err) { /* best-effort */ } /* best-effort tmp cleanup */ })
        }
        const rawMsg = String(err?.message || err || 'Installation failed')
        const sanitized = rawMsg.replace(/https?:\/\/[^\s]+/g, '[url]')
        lastErrors.set(engineId, { message: sanitized, failedAt: Date.now() })
        throw err
      } finally {
        if (options.signal && onAbortListener) {
          try { options.signal.removeEventListener('abort', onAbortListener) } catch (_err) { if (_err) { /* best-effort */ } /* listener already removed */ }
        }
        if (activeDownloads.get(engineId) === downloadState) {
          activeDownloads.delete(engineId)
        }
      }
    }

    const promise = execute()
    downloadState.promise = promise
    activeDownloads.set(engineId, downloadState)
    return await promise
  }

  async function cancelDownload(engineId) {
    const active = activeDownloads.get(engineId)
    if (active && active.controller) {
      active.controller.abort()
      if (active.promise) {
        try {
          await active.promise
        } catch (_err) { if (_err) { /* best-effort */ }
          // aborted download rejected as expected
        }
      }
      if (activeDownloads.get(engineId) === active) {
        activeDownloads.delete(engineId)
      }
      lastErrors.delete(engineId)
      return true
    }
    return false
  }

  async function deleteModel(engineId) {
    lastErrors.delete(engineId)
    const spec = MODEL_SPECS[engineId]
    if (!spec) throw new Error(`Unknown engine: ${engineId}`)
    await cancelDownload(engineId)
    const dir = getModelPath(engineId)
    await fs.promises.rm(dir, { recursive: true, force: true }).catch((_err) => { if (_err) { /* best-effort */ } /* best-effort model rm */ })
    return await getStatus(engineId)
  }

  return {
    getModelPath,
    getStatus,
    listStatus,
    installModel,
    cancelDownload,
    deleteModel,
  }
}
