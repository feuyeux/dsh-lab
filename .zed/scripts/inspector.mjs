// 与 Node Inspector 交互的小工具，供 check-launch / probe-bp 共用。
// 启动参数使用 --inspect-brk=127.0.0.1:0，由 Node 在 stderr 打印实际 ws URL，
// 避免固定端口冲突，也无需再请求 /json/list。

const INSPECTOR_URL_RE = /Debugger listening on (ws:\/\/\S+)/

export function waitForInspectorUrl(child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    let timer

    const finish = (error, url) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(url)
    }
    const onData = (chunk) => {
      buffer += chunk.toString()
      const match = INSPECTOR_URL_RE.exec(buffer)
      if (match) finish(null, match[1])
    }
    const onExit = (code, signal) => {
      const tail = buffer.trim().split('\n').filter(Boolean).slice(-1)[0] ?? ''
      finish(new Error(`进程在 Inspector 就绪前退出（code=${code}, signal=${signal}）${tail ? `：${tail}` : ''}`))
    }
    const onError = (error) => finish(error)

    timer = setTimeout(() => {
      const tail = buffer.trim().split('\n').filter(Boolean).slice(-1)[0] ?? ''
      finish(new Error(`等待 Inspector 就绪超时（${timeoutMs}ms）${tail ? `：${tail}` : ''}`))
    }, timeoutMs)

    if (!child.stderr) {
      finish(new Error('子进程没有 stderr 管道，无法读取 Inspector 地址'))
      return
    }
    child.stderr.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

// 连上 --inspect-brk 的 Node，发送 Runtime.runIfWaitingForDebugger 让进程继续。
// 只有收到 id=2 的成功响应才算 resume 成功；连接失败、超时、提前关闭都 reject。
export function resumeInspector(wsUrl, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    let ws

    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {
        // 已关闭
      }
      if (error) reject(error)
      else resolve()
    }

    try {
      ws = new WebSocket(wsUrl)
    } catch (error) {
      finish(error)
      return
    }

    timer = setTimeout(() => finish(new Error(`等待调试器 resume 响应超时（${timeoutMs}ms）`)), timeoutMs)

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.enable' }))
      ws.send(JSON.stringify({ id: 2, method: 'Runtime.runIfWaitingForDebugger' }))
    })
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== 2) return
      if (message.error) {
        finish(new Error(`Runtime.runIfWaitingForDebugger 失败：${message.error.message ?? JSON.stringify(message.error)}`))
      } else {
        finish()
      }
    })
    ws.addEventListener('error', () => finish(new Error('连接 Inspector WebSocket 失败')))
    ws.addEventListener('close', () => {
      if (!settled) finish(new Error('Inspector WebSocket 在 resume 完成前关闭'))
    })
  })
}
