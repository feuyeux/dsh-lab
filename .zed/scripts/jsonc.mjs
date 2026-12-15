// 小型 JSONC 解析器：支持 // 行注释、/* */ 块注释与尾逗号。
// 所有处理都区分字符串内外，避免删改字符串值（例如 "a, }" 不能被改写成 "a }"）。

export function parseJsonc(text) {
  return JSON.parse(stripJsonc(text))
}

export function stripJsonc(text) {
  return stripTrailingCommas(stripComments(String(text).replace(/^\uFEFF/, '')))
}

function stripComments(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '"') {
      let j = i
      out += ch
      for (j = i + 1; j < text.length; j++) {
        out += text[j]
        if (text[j] === '\\') {
          out += text[++j] ?? ''
          continue
        }
        if (text[j] === '"') break
      }
      i = j
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      let closed = false
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i++ // 指向 '/'
          closed = true
          break
        }
        if (text[i] === '\n') out += '\n'
        i++
      }
      if (!closed) throw new SyntaxError('未闭合的块注释')
      continue
    }
    out += ch
  }
  return out
}

function stripTrailingCommas(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      let j = i
      out += ch
      for (j = i + 1; j < text.length; j++) {
        out += text[j]
        if (text[j] === '\\') {
          out += text[++j] ?? ''
          continue
        }
        if (text[j] === '"') break
      }
      i = j
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === '}' || text[j] === ']') continue
    }
    out += ch
  }
  return out
}
