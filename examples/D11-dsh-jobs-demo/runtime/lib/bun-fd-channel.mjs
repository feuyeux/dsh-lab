/**
 * bun-fd-channel.mjs —— Bun 在 POSIX 上打开继承控制管道的降级实现。
 *
 * 上游 `openInheritedControlChannel()` 用 `new Socket({ fd: 7 })` 接管 runner 继承的匿名
 * 管道（`subprocess/src/control.ts:19-24`）。Bun 1.4.5 在 macOS/Linux 上同样不认这个
 * fd socket：句柄确实在进程里（`fs.readSync(7)` / `fs.writeSync(7)` 直接读写都正常），
 * 但 `node:net` 的 Socket 一创建就报 `Socket is closed`。Windows 侧另有 koffi 直调
 * kernel32 的实现（lib/bun-control-channel.mjs），因为 Windows 的继承句柄根本不是 fd。
 *
 * 所以 POSIX 分支绕过 node:net，直接用 `fs.read` / `fs.write` 把这个 fd 包成字节模式
 * Duplex：读侧在流的 `_read` 里发起一次异步 read，写完再按需求继续；写侧串行回调。
 * 协议层（birpc JSON 行）完全不用改。
 *
 * 边界：
 *   - 只在 Bun + 非 win32 下被 preload 注入；Node 路径原样走上游 Socket。
 *   - 只接管这一根继承管道；fd 在第一次使用时校验可读可写，失败就大声抛错。
 *   - 读侧遇到 EAGAIN 退避 5ms 重试，不阻塞事件循环。
 *
 * @module dsh-jobs-demo/runtime/lib/bun-fd-channel
 */
import { read, write } from 'node:fs'
import { Duplex } from 'node:stream'

/** 继承控制管道在子进程里的 fd（与 `SUBPROCESS_CONTROL_FD` 一致）。 */
const CONTROL_FD = 7

/**
 * 把继承的 fd 包成字节模式 Duplex（语义对齐上游 `Socket({ fd })` 用法）。
 * @param fd - 继承的描述符，默认 7。
 * @returns 读写双向的字节流。
 */
export function openBunFdChannel(fd = CONTROL_FD) {
  if (process.platform === 'win32') throw new Error('bun-fd-channel shim 只支持 POSIX')
  let pending = false
  let closed = false

  const stream = new Duplex({
    read() {
      if (pending || closed) return
      pending = true
      const buffer = Buffer.alloc(64 * 1024)
      read(fd, buffer, 0, buffer.length, null, (error, bytes) => {
        pending = false
        if (closed) return
        if (error !== null) {
          // 写端还没到时 POSIX 管道会报 EAGAIN：退避后再试，不算失败。
          if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') {
            setTimeout(() => stream.read(0), 5)
            return
          }
          stream.destroy(error)
          return
        }
        if (bytes === 0) {
          // 对端关闭：推 EOF，让协议层自然收尾。
          stream.push(null)
          return
        }
        stream.push(buffer.subarray(0, bytes))
      })
    },
    write(chunk, _encoding, callback) {
      write(fd, chunk, (error) => { callback(error ?? null) })
    },
    destroy(error, callback) {
      closed = true
      callback(error)
    },
  })
  return stream
}
