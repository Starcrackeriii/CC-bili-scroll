/* awesome-bilibili-bot WebUI 管理面板 */
(function () {
  'use strict'

  const state = {
    tab: 'overview',
    config: null,
    reportDay: '',
    reportViewers: [],
    memoryFilter: 'core',
    memoryQuery: '',
    loginKey: null,
    loginTimer: null,
    toastTimer: null,
    pollTimer: null,
    runPollTimer: null,
    activeDutyTaskId: null,
  }

  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

  function el(tag, props, ...children) {
    const node = document.createElement(tag)
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value
        else if (key === 'text') node.textContent = value
        else if (key === 'html') node.innerHTML = value
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
        else if (value === true) node.setAttribute(key, '')
        else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, String(value))
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue
      node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return node
  }

  function escapeHtml(input) {
    return String(input ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
  }

  function inlineMd(text) {
    let s = escapeHtml(text)
    s = s.replace(/!\[([^\]]*)\]\((covers\/BV[0-9A-Za-z]{10}\.(?:jpg|jpeg|png|webp))\)/g, (m, alt, file) => {
      const name = file.slice('covers/'.length)
      return `<img class="report-cover" src="/api/report-asset?name=${encodeURIComponent(name)}" alt="${alt || '封面'}" loading="lazy">`
    })
    s = s.replace(/!\[([^\]]*)\]\((frames\/BV[0-9A-Za-z]{10}\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp))\)/g, (m, alt, file) => {
      return `<figure class="inline-frame"><img src="/api/report-asset?name=${encodeURIComponent(file)}" alt="${alt || '画面'}" loading="lazy"><figcaption>${alt || ''}</figcaption></figure>`
    })
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
    // 裸链接自动变成可点击跳转（跳过已生成的 HTML 标签，避免破坏 href）
    s = s.split(/(<[^>]+>)/g).map((part) => {
      if (part.startsWith('<')) return part
      return part.replace(/https?:\/\/[^\s<>"')\u3002\uff0c\uff1b\uff01\uff1f\u3001]+/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
    }).join('')
    return s
  }

  function renderMarkdown(md) {
    const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n')
    const out = []
    let inCode = false
    let inList = false
    let para = []
    const flushPara = () => {
      if (para.length) { out.push(`<p>${inlineMd(para.join(' '))}</p>`); para = [] }
    }
    const closeList = () => { if (inList) { out.push('</ul>'); inList = false } }
    const frameLineRe = /^!\[([^\]]*)\]\((frames\/BV[0-9A-Za-z]{10}\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp))\)$/
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]
      if (/^```/.test(line.trim())) {
        flushPara(); closeList()
        if (inCode) { out.push('</code></pre>'); inCode = false } else { out.push('<pre><code>'); inCode = true }
        continue
      }
      if (inCode) { out.push(escapeHtml(line) + '\n'); continue }
      const trimmed = line.trim()
      if (!trimmed) { flushPara(); closeList(); continue }
      if (frameLineRe.test(trimmed)) {
        flushPara(); closeList()
        const frames = []
        while (idx < lines.length) {
          const f = frameLineRe.exec(lines[idx].trim())
          if (!f) break
          frames.push(f)
          idx++
        }
        idx--
        out.push(`<div class="frame-timeline">${frames.map(([, alt, file]) => {
          const label = escapeHtml(alt || '画面')
          return `<figure class="timeline-frame"><img src="/api/report-asset?name=${encodeURIComponent(file)}" alt="${label}" loading="lazy"><figcaption>${label}</figcaption></figure>`
        }).join('')}</div>`)
        continue
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(trimmed)
      if (h) {
        flushPara(); closeList()
        const level = h[1].length
        const bv = /^(BV[0-9A-Za-z]{10})(.*)$/.exec(h[2])
        const headingHtml = bv
          ? `<a href="https://www.bilibili.com/video/${bv[1]}" target="_blank" rel="noopener noreferrer">${inlineMd(bv[1])}</a>${inlineMd(bv[2])}`
          : inlineMd(h[2])
        out.push(`<h${level}>${headingHtml}</h${level}>`)
        continue
      }
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) { flushPara(); closeList(); out.push('<hr>'); continue }
      if (/^>\s?/.test(trimmed)) { flushPara(); closeList(); out.push(`<blockquote>${inlineMd(trimmed.replace(/^>\s?/, ''))}</blockquote>`); continue }
      const li = /^[-*]\s+(.*)$/.exec(trimmed)
      if (li) { flushPara(); if (!inList) { out.push('<ul>'); inList = true } out.push(`<li>${inlineMd(li[1])}</li>`); continue }
      flushPara(); closeList()
      para.push(trimmed)
    }
    flushPara()
    if (inList) out.push('</ul>')
    if (inCode) out.push('</code></pre>')
    return out.join('\n')
  }

  function toast(message, type = 'info') {
    const box = $('#toast')
    box.textContent = message
    box.className = type === 'error' ? 'toast error' : 'toast'
    box.hidden = false
    clearTimeout(state.toastTimer)
    state.toastTimer = setTimeout(() => { box.hidden = true }, 3200)
  }

  function errorMessage(data, fallback = '请求失败') {
    if (!data) return fallback
    if (typeof data.error === 'string') return data.error
    if (data.error && typeof data.error.message === 'string') return data.error.message
    if (typeof data.message === 'string') return data.message
    return fallback
  }

  async function api(path, options = {}) {
    const headers = {}
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers: Object.assign(headers, options.headers || {}),
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    })
    let data = null
    if (res.status === 401 || res.status === 403) {
      try { data = await res.json() } catch { data = null }
      if (!options.noAuthRedirect) redirectToLogin()
      const err = new Error(errorMessage(data, 'unauthorized'))
      err.code = 'unauthorized'
      throw err
    }
    try { data = await res.json() } catch { data = null }
    if (!res.ok) throw new Error(errorMessage(data, `HTTP ${res.status}`))
    if (!data || typeof data !== 'object') throw new Error('响应格式错误')
    return data
  }

  function redirectToLogin() {
    stopLoginPolling()
    stopTaskPolling()
    const next = encodeURIComponent(window.location.pathname + window.location.search)
    window.location.replace(`/login?next=${next}`)
  }

  async function logout() {
    stopLoginPolling()
    stopTaskPolling()
    try { await api('/api/logout', { method: 'POST', body: {}, noAuthRedirect: true }) } catch { /* ignore */ }
    window.location.replace('/login')
  }

  function statCard(label, value, sub, tone = '') {
    return el('div', { class: `stat-card ${tone}` },
      el('div', { class: 'label', text: label }),
      el('div', { class: 'value', text: value }),
      sub ? el('div', { class: 'sub', text: sub }) : null)
  }

  function pretty(value) {
    try { return JSON.stringify(value, null, 2) } catch { return String(value) }
  }

  // ── Tabs ────────────────────────────────────────────────────────────────

  function switchTab(tab) {
    state.tab = tab
    $$('#tabs .tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab))
    $$('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${tab}`))
    if (tab !== 'login') stopLoginPolling()
    if (tab !== 'tasks') stopTaskPolling()
    if (tab === 'overview') loadOverview().catch(handleError)
    if (tab === 'reports') loadReports().catch(handleError)
    if (tab === 'tasks') { loadTasks().catch(handleError); startTaskPolling() }
    if (tab === 'config') loadConfig().catch(handleError)
    if (tab === 'memory') loadMemory().catch(handleError)
    if (tab === 'login') loadLogin().catch(handleError)
  }

  function handleError(error) {
    if (error && (error.code === 'unauthorized' || error.message === 'unauthorized')) return
    toast(error?.message || '操作失败', 'error')
  }

  function refreshCurrent() {
    if (state.tab === 'overview') loadOverview().catch(handleError)
    else if (state.tab === 'reports') loadReports().catch(handleError)
    else if (state.tab === 'tasks') loadTasks().catch(handleError)
    else if (state.tab === 'config') loadConfig().catch(handleError)
    else if (state.tab === 'memory') loadMemory().catch(handleError)
    else if (state.tab === 'login') loadLogin().catch(handleError)
  }

  // ── Overview ────────────────────────────────────────────────────────────

  async function loadOverview() {
    const data = await api('/api/overview')
    const s = data.status || {}
    const sc = data.selfcheck || {}
    const provider = s.provider || {}
    const bili = s.bilibili || {}
    const auto = s.automation || {}
    const cards = [
      statCard('版本', s.version || '—', `${s.platform || ''} ${s.arch || ''} · Node ${s.node || ''}`),
      statCard('Provider', provider.configured ? '已配置' : '未配置', provider.configured ? `${provider.model || ''} @ ${provider.baseUrl || ''}` : (Array.isArray(provider.reasons) ? provider.reasons.join(', ') : ''), provider.configured ? 'good' : 'bad'),
      statCard('B站登录', bili.loginConfigured ? '已登录' : '未登录', `ASR: ${bili.asrInstalled ? '可用' : '未安装'}` , bili.loginConfigured ? 'good' : 'bad'),
      statCard('自动调度', auto.state || '—', auto.nextRunAt ? `下次: ${auto.nextRunAt}` : ''),
      statCard('最近任务', String(Array.isArray(s.tasks) ? s.tasks.length : 0), '查看任务页获取完整列表'),
    ]
    const cardsBox = $('#overview-cards')
    cardsBox.replaceChildren(...cards)

    const list = $('#selfcheck-list')
    const items = Array.isArray(sc.items) ? sc.items : []
    if (!items.length) {
      list.replaceChildren(el('div', { class: 'empty', text: sc.ok === false ? errorMessage(sc, '自检失败') : '暂无自检结果' }))
    } else {
      list.replaceChildren(...items.map((item) => el('div', { class: 'check-item' },
        el('span', { class: `check-dot ${item.ok ? 'ok' : 'bad'}`, text: item.ok ? '✓' : '✕' }),
        el('div', null,
          el('div', { class: 'name', text: item.name || 'check' }),
          el('div', { class: 'detail', text: item.detail || '' }),
          item.fix ? el('div', { class: 'fix', text: `修复：${item.fix}` }) : null))))
    }
    const sub = $('#header-sub')
    if (sub) sub.textContent = `v${s.version || ''} · 管理面板`
    $('#overview-raw').textContent = pretty({ status: s, selfcheck: sc })
    await checkRunStatus().catch(() => {})
  }

  function setRunStatus(text, tone = '') {
    const box = $('#run-status')
    if (!box) return
    box.textContent = text
    box.className = `run-status ${tone}`.trim()
  }

  function stopRunPolling() {
    if (state.runPollTimer) { clearInterval(state.runPollTimer); state.runPollTimer = null }
  }

  async function checkRunStatus() {
    const data = await api('/api/tasks?limit=10')
    const items = Array.isArray(data.items) ? data.items : []
    const btn = $('#run-btn')
    const active = items.find((task) => task.kind === 'duty_round' && (task.state === 'queued' || task.state === 'running'))
    if (active) {
      state.activeDutyTaskId = active.taskId
      if (btn) { btn.disabled = true; btn.textContent = '运行中…' }
      setRunStatus(`任务 ${active.taskId.slice(0, 8)} 正在运行（${active.stage || active.state}），完成后会自动更新…`)
      if (!state.runPollTimer) {
        state.runPollTimer = setInterval(() => {
          if (state.tab !== 'overview') { stopRunPolling(); return }
          checkRunStatus().catch(() => {})
        }, 3000)
      }
      return
    }
    const prevId = state.activeDutyTaskId
    state.activeDutyTaskId = null
    stopRunPolling()
    if (btn) { btn.disabled = false; btn.textContent = '开始' }
    if (prevId) {
      const latest = items.find((task) => task.taskId === prevId)
      if (latest) {
        if (latest.state === 'completed') {
          setRunStatus(`任务已完成：${latest.summary || '本轮结束'}（${String(latest.finishedAt || latest.updatedAt || '').replace('T', ' ').slice(0, 19)}）`, 'ok')
          toast('手动值班轮已完成')
        } else if (latest.state === 'failed') {
          setRunStatus(`任务失败：${latest.error?.message || latest.error?.code || '未知错误'}`, 'error')
          toast('手动值班轮失败', 'error')
        } else {
          setRunStatus(`任务${latest.state === 'cancelled' ? '已取消' : '结束'}：${latest.state}`, latest.state === 'cancelled' ? '' : 'error')
        }
      }
      return
    }
    const latestDuty = items.find((task) => task.kind === 'duty_round')
    if (latestDuty) {
      setRunStatus(`最近一轮：${latestDuty.state} · ${String(latestDuty.finishedAt || latestDuty.updatedAt || '').replace('T', ' ').slice(0, 19)}${latestDuty.summary ? ` · ${latestDuty.summary.slice(0, 60)}` : ''}`)
    } else {
      setRunStatus('当前没有值班任务')
    }
  }

  async function runManual() {
    const btn = $('#run-btn')
    btn.disabled = true
    setRunStatus('正在提交任务…')
    try {
      const data = await api('/api/run', { method: 'POST', body: {} })
      if (data.ok === false) {
        if (data.error && data.error.code === 'run_busy') {
          setRunStatus(`已有值班轮正在运行${data.activeTaskId ? `（${data.activeTaskId.slice(0, 8)}）` : ''}，请等待本轮完成`, 'error')
          toast('已有值班轮正在运行', 'error')
          await checkRunStatus().catch(() => {})
          return
        }
        setRunStatus(`启动失败：${errorMessage(data, '未知错误')}`, 'error')
        toast(errorMessage(data, '启动失败'), 'error')
        btn.disabled = false
        return
      }
      state.activeDutyTaskId = data.taskId || null
      setRunStatus(`任务 ${String(data.taskId || '').slice(0, 8)} 已提交，正在刷视频…`)
      toast(`已启动任务 ${data.taskId || ''}`)
      await checkRunStatus().catch(() => {})
      loadOverview().catch(() => {})
    } catch (error) {
      if (error.code !== 'unauthorized') setRunStatus(`启动失败：${error.message}`, 'error')
      handleError(error)
      btn.disabled = false
    }
  }

  // ── Reports ─────────────────────────────────────────────────────────────

  async function loadReports() {
    const data = await api('/api/reports')
    const days = Array.isArray(data.items) ? data.items : []
    const list = $('#report-list')
    if (!days.length) {
      list.replaceChildren(el('div', { class: 'empty', text: '暂无日报' }))
      $('#report-content').replaceChildren(el('div', { class: 'empty', text: '生成日报后会显示在这里' }))
      $('#report-viewers').replaceChildren()
      $('#report-tail-card').hidden = true
      $('#report-title').textContent = '暂无日报'
      return
    }
    const renderList = () => {
      list.replaceChildren(...days.map((day) => el('button', {
        type: 'button',
        class: `list-btn ${day === state.reportDay ? 'active' : ''}`,
        text: day,
        onclick: () => { state.reportDay = day; renderList(); loadReport(day).catch(handleError) },
      })))
    }
    if (!state.reportDay || !days.includes(state.reportDay)) state.reportDay = days[0]
    renderList()
    await loadReport(state.reportDay)
  }

  function parseReportBlocks(md) {
    const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n')
    const blocks = []
    const preamble = []
    const tail = []
    let current = null
    let inTail = false
    const isMediaLine = (line) => /^!\[[^\]]*\]\((?:covers\/|frames\/)[^)]+\)\s*$/.test(line.trim())
    for (const line of lines) {
      const trimmed = line.trim()
      const heading = /^#{2,4}\s*\*{0,2}\s*(BV[0-9A-Za-z]{10})\b/.exec(trimmed)
      if (heading) {
        inTail = false
        current = { bvid: heading[1], title: '', up: '', tier: '', why: '', oneLine: '', cover: null, frames: [], media: [], lines: [] }
        blocks.push(current)
        continue
      }
      if (!inTail && /^##\s+/.test(trimmed) && !heading) { inTail = true; current = null }
      if (!inTail && /^(总结|备注)[：:]/.test(trimmed) && current) { inTail = true; current = null }
      if (inTail) { tail.push(line); continue }
      if (!current) { preamble.push(line); continue }
      if (isMediaLine(line)) {
        const cover = /^!\[[^\]]*\]\((covers\/BV[0-9A-Za-z]{10}\.(?:jpg|jpeg|png|webp))\)$/.exec(trimmed)
        if (cover) { current.cover = cover[1]; continue }
        const frame = /^!\[([^\]]*)\]\((frames\/BV[0-9A-Za-z]{10}\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp))(?:\s+"([^"]*)")?\)$/.exec(trimmed)
        if (frame) {
          const t = /(\d+(?:\.\d+)?)s\.(?:jpg|jpeg|png|webp)$/.exec(frame[2])
          const sec = t ? Number(t[1]) : current.frames.length * 2
          current.frames.push({ file: frame[2], alt: frame[1] || `画面 ${sec.toFixed(1)}s`, sec, summary: frame[3] || '' })
          continue
        }
      }
      current.lines.push(line)
      const titleM = /^标题[：:]\s*(.+)$/.exec(trimmed)
      if (titleM && !current.title) { current.title = titleM[1].trim(); continue }
      const upM = /^UP[：:]\s*(.+)$/i.exec(trimmed)
      if (upM && !current.up) { current.up = upM[1].trim(); continue }
      const tierM = /\*\*档位\*\*[：:]\s*(值得看|可以看|不值当)/.exec(trimmed)
      if (tierM && !current.tier) { current.tier = tierM[1]; continue }
      const whyM = /^为什么值得[：:]\s*(.+)$/.exec(trimmed)
      if (whyM && !current.why) { current.why = whyM[1].trim(); continue }
      const oneM = /^一句话[：:]\s*(.+)$/.exec(trimmed)
      if (oneM && !current.oneLine) current.oneLine = oneM[1].trim()
    }
    for (const block of blocks) {
      const summary = block.oneLine || block.why || block.title || ''
      const title = block.title || block.bvid
      block.text = block.lines.join('\n').trim()
      if (block.cover) {
        block.media.push({
          kind: 'cover', file: block.cover, bvid: block.bvid, title, summary, tier: block.tier,
          timeLabel: '封面', caption: '封面',
        })
      }
      const frames = [...block.frames].sort((a, b) => a.sec - b.sec)
      for (const frame of frames) {
        block.media.push({
          kind: 'frame', file: frame.file, bvid: block.bvid, title, summary: frame.summary || '', tier: block.tier,
          timeLabel: frame.alt.replace(/^画面\s*/, '') || `${frame.sec.toFixed(1)}s`,
          caption: frame.alt,
        })
      }
    }
    return { blocks, preamble: preamble.join('\n').trim(), tail: tail.join('\n').trim() }
  }

  function mediaUrl(file) {
    if (file.startsWith('covers/')) return `/api/report-asset?name=${encodeURIComponent(file.slice('covers/'.length))}`
    return `/api/report-asset?name=${encodeURIComponent(file)}`
  }

  function createVideoViewer(block) {
    const viewer = { items: block.media, index: 0 }
    const mediaBox = el('div', { class: 'stage-media' })
    const infoBox = el('div', { class: 'stage-info' })
    const listBox = el('div', { class: 'media-list' })

    const renderStage = () => {
      const item = viewer.items[viewer.index]
      if (!item) {
        mediaBox.replaceChildren(el('div', { class: 'empty', text: '暂无媒体' }))
        infoBox.replaceChildren()
        return
      }
      mediaBox.replaceChildren(
        el('div', { class: 'stage-image-wrap' },
          el('span', { class: `stage-kind ${item.kind}`, text: item.kind === 'cover' ? '封面' : item.timeLabel }),
          el('img', { src: mediaUrl(item.file), alt: item.caption || item.title, class: 'stage-image' })))
      infoBox.replaceChildren(...[
        el('div', { class: 'stage-title' },
          el('a', { href: `https://www.bilibili.com/video/${item.bvid}`, target: '_blank', rel: 'noopener noreferrer', text: item.title })),
        el('div', { class: 'stage-meta' },
          item.tier ? el('span', { class: 'badge tier', text: item.tier }) : null,
          el('span', { class: 'badge', text: item.kind === 'cover' ? '封面' : `画面 ${item.timeLabel}` }),
          el('span', { class: 'muted', text: item.bvid }),
          el('span', { class: 'muted', text: `当前 ${viewer.index + 1} / ${viewer.items.length}` })),
        item.summary ? el('p', { class: 'stage-summary', text: item.summary }) : null,
      ].filter(Boolean))
    }

    const renderList = () => {
      listBox.replaceChildren(...viewer.items.map((item, i) => el('button', {
        type: 'button',
        class: `media-item ${i === viewer.index ? 'active' : ''}`,
        onclick: () => {
          viewer.index = i
          renderStage()
          renderList()
        },
      },
        el('img', { class: 'media-thumb', src: mediaUrl(item.file), alt: item.caption || '', loading: 'lazy' }),
        el('div', { class: 'media-info' },
          el('div', { class: 'media-time', text: item.kind === 'cover' ? '封面' : `画面 ${item.timeLabel}` }),
          el('div', { class: 'media-summary', text: item.summary || (item.kind === 'frame' ? item.caption : item.title) })))))
    }

    renderStage()
    renderList()
    if (!viewer.items.length) {
      mediaBox.replaceChildren(el('div', { class: 'empty', text: '这份日报没有封面或画面帧' }))
    }
    const textNode = block.text
      ? el('div', { class: 'video-report-text markdown-body', html: renderMarkdown(block.text) })
      : null
    return {
      node: el('div', { class: 'card report-video-card' },
        el('div', { class: 'report-viewer' },
          el('div', { class: 'report-stage' }, mediaBox, infoBox),
          el('aside', { class: 'report-media-side' },
            el('h3', { text: '封面与画面时间轴' }),
            listBox)),
        textNode),
    }
  }

  function renderReportViewers(blocks) {
    const box = $('#report-viewers')
    const nodes = []
    for (const block of blocks) {
      nodes.push(createVideoViewer(block).node)
    }
    box.replaceChildren(...nodes)
  }

  async function loadReport(day) {
    $('#report-title').textContent = day
    const data = await api(`/api/report?day=${encodeURIComponent(day)}`)
    const box = $('#report-content')
    if (data.ok === false) {
      box.replaceChildren(el('div', { class: 'empty', text: errorMessage(data, '读取失败') }))
      $('#report-viewers').replaceChildren()
      $('#report-tail-card').hidden = false
      return
    }
    if (!data.exists) {
      box.replaceChildren(el('div', { class: 'empty', text: '这一天没有日报' }))
      $('#report-viewers').replaceChildren()
      $('#report-tail-card').hidden = false
      return
    }
    const content = typeof data.content === 'string' ? data.content : (typeof data.text === 'string' ? data.text : '')
    const parsed = parseReportBlocks(content)
    renderReportViewers(parsed.blocks)
    const tailText = parsed.tail || parsed.preamble.replace(/^#\s*刷B站日报.*$/m, '').trim()
    const tailCard = $('#report-tail-card')
    if (tailText) {
      tailCard.hidden = false
      box.innerHTML = renderMarkdown(tailText)
    } else {
      tailCard.hidden = true
      box.replaceChildren()
    }
  }

  // ── Tasks ───────────────────────────────────────────────────────────────

  function startTaskPolling() {
    stopTaskPolling()
    state.pollTimer = setInterval(() => {
      if (state.tab === 'tasks') loadTasks().catch(() => {})
    }, 5000)
  }

  function stopTaskPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null }
  }

  function stateBadge(value) {
    return el('span', { class: `badge ${value || ''}`, text: value || '—' })
  }

  async function loadTasks() {
    const data = await api('/api/tasks?limit=50')
    const items = Array.isArray(data.items) ? data.items : []
    const body = $('#tasks-body')
    if (!items.length) {
      body.replaceChildren(el('tr', null, el('td', { colspan: '7', class: 'empty', text: '暂无任务' })))
      return
    }
    const rows = items.map((task) => {
      const detail = task.error && task.error.message ? `${task.error.code || 'error'}: ${task.error.message}` : (task.summary || '')
      const canCancel = task.state === 'queued' || task.state === 'running'
      return el('tr', null,
        el('td', null, stateBadge(task.state)),
        el('td', { text: task.kind || '—' }),
        el('td', { text: task.trigger || '—' }),
        el('td', { text: task.createdAt || '—' }),
        el('td', { text: task.updatedAt || '—' }),
        el('td', { text: detail }),
        el('td', null, canCancel ? el('button', {
          class: 'btn small danger',
          type: 'button',
          text: '取消',
          onclick: async (event) => {
            event.target.disabled = true
            try {
              const res = await api('/api/tasks/cancel', { method: 'POST', body: { taskId: task.taskId } })
              if (res.ok === false) toast(errorMessage(res, '取消失败'), 'error')
              else toast('已请求取消')
              loadTasks().catch(handleError)
            } catch (error) { handleError(error) }
          },
        }) : null))
    })
    body.replaceChildren(...rows)
  }

  // ── Config ──────────────────────────────────────────────────────────────

  const CONFIG_LABELS = {
    dmWatch: '监听私信', dmWatchMinutes: '私信轮询间隔（分钟）', dmReplyPerDay: '私信每日回复上限（0=不限）',
    dmOwnerUid: '主人 UID', personaPrompt: '人设提示词', personaSource: '人设文件路径', perDay: '每日视频数',
    peakValley: '峰谷时段调度', noon: '中午谷时窗口', night: '夜间谷时窗口', autoComment: '自动公开评论',
    transcribe: '本地 ASR 转写', asrModel: 'ASR 模型', dmMode: '私信模式', dmUid: '私信收件人 UID',
    keywords: '搜索关键词列表', commentPerRound: '每轮评论上限', mentionName: '评论 @ 名称',
    pythonPath: 'Python 可执行路径', dshBin: 'DSH 路径（兼容）', headlessProfile: '旧 headless profile（兼容）',
    overlayMcp: '旧 overlay MCP（兼容）', workspace: '工作区路径', reportLevel: '日报档位',
    replyToComments: '回复评论', replyPerRound: '每轮回复评论上限', favFolderId: '收藏夹 ID（0=未配置）',
    manualMax: '每日手动轮上限', manualCooldownMin: '手动轮冷却（分钟）', searchSort: '搜索排序',
    searchPages: '搜索翻页数', fetchPerRound: '每轮细看条数', minPlay: '最低播放量',
    watchFollowings: '关注 UP 源', excludeWords: '排除词列表', commentLength: '评论长度档位',
    modelProvider: '旧模型提供方（兼容）', modelName: '旧模型名称（兼容）', providerBaseUrl: 'Provider Base URL',
    providerModel: 'Provider 模型', providerSupportsImages: 'Provider 支持图片',
    allowInsecureLocalProvider: '允许本地不安全 Provider URL', runTimeoutMinutes: '任务超时（分钟）',
    agentMaxTurns: 'Agent 最大轮数', agentMaxToolCalls: 'Agent 最大工具调用数',
    memoryEnabled: '启用长期记忆', memoryBudgetTokens: '记忆注入预算（tokens）', memoryReflectEnabled: '自动模型反思提取',
  }

  const CONFIG_SECTIONS = [
    { title: '自动刷与筛选', keys: ['perDay', 'manualMax', 'manualCooldownMin', 'peakValley', 'noon', 'night', 'reportLevel', 'minPlay', 'searchSort', 'searchPages', 'fetchPerRound', 'watchFollowings', 'keywords', 'excludeWords', 'workspace'] },
    { title: '评论与私信', keys: ['autoComment', 'mentionName', 'commentPerRound', 'commentLength', 'replyToComments', 'replyPerRound', 'dmMode', 'dmWatch', 'dmWatchMinutes', 'dmReplyPerDay', 'dmOwnerUid', 'dmUid', 'favFolderId'] },
    { title: '视频理解与下载', keys: ['transcribe', 'asrModel'] },
    { title: 'Provider / Agent', keys: ['providerBaseUrl', 'providerModel', 'providerSupportsImages', 'modelProvider', 'modelName', 'allowInsecureLocalProvider', 'runTimeoutMinutes', 'agentMaxTurns', 'agentMaxToolCalls'] },
    { title: '长期记忆', keys: ['memoryEnabled', 'memoryBudgetTokens', 'memoryReflectEnabled'] },
    { title: '人设与进阶', keys: ['personaPrompt', 'personaSource', 'pythonPath', 'dshBin', 'headlessProfile', 'overlayMcp'] },
  ]

  const CONFIG_ENUMS = {
    reportLevel: ['full', 'brief', 'off'],
    dmMode: ['off', 'only', 'both'],
    commentLength: ['short', 'medium', 'long'],
    searchSort: ['totalrank', 'click', 'pubdate', 'dm'],
    asrModel: ['tiny', 'base', 'small', 'medium', 'large-v3'],
  }

  function buildConfigField(key, value) {
    const labelText = CONFIG_LABELS[key] || key
    if (typeof value === 'boolean') {
      return el('div', { class: 'field checkbox-field' },
        el('input', { type: 'checkbox', id: `cfg-${key}`, 'data-key': key, class: 'config-input', ...(value ? { checked: true } : {}) }),
        el('label', { for: `cfg-${key}` }, labelText, el('span', { class: 'key', text: key })))
    }
    const inputProps = { id: `cfg-${key}`, 'data-key': key, class: 'config-input' }
    let control
    if (Array.isArray(value)) {
      control = el('textarea', { ...inputProps, rows: Math.max(2, Math.min(8, value.length + 1)), placeholder: '每行一项' })
      control.value = value.join('\n')
    } else if (CONFIG_ENUMS[key]) {
      const options = CONFIG_ENUMS[key].includes(value) ? CONFIG_ENUMS[key] : [value, ...CONFIG_ENUMS[key]]
      control = el('select', inputProps, ...options.map((opt) => el('option', { value: opt, ...(opt === value ? { selected: true } : {}) }, String(opt))))
    } else if (typeof value === 'number') {
      control = el('input', { ...inputProps, type: 'number', step: 'any' })
      control.value = String(value)
    } else if (key === 'personaPrompt') {
      control = el('textarea', { ...inputProps, rows: 6, placeholder: '人设提示词' })
      control.value = String(value ?? '')
    } else {
      control = el('input', { ...inputProps, type: 'text', spellcheck: 'false' })
      control.value = String(value ?? '')
    }
    const wide = key === 'personaPrompt' || Array.isArray(value)
    return el('div', { class: `field ${wide ? 'wide-field' : ''}` },
      el('label', { for: `cfg-${key}` }, labelText, el('span', { class: 'key', text: key })),
      control)
  }

  function renderConfig(config) {
    state.config = config
    const container = $('#config-form')
    const sections = []
    const seen = new Set()
    for (const section of CONFIG_SECTIONS) {
      const fields = []
      for (const key of section.keys) {
        if (!(key in config)) continue
        seen.add(key)
        fields.push(buildConfigField(key, config[key]))
      }
      if (fields.length) {
        sections.push(el('div', { class: 'config-section' },
          el('h3', { text: section.title }),
          el('div', { class: 'field-grid' }, fields)))
      }
    }
    const rest = Object.keys(config).filter((key) => !seen.has(key))
    if (rest.length) {
      sections.push(el('div', { class: 'config-section' },
        el('h3', { text: '其他' }),
        el('div', { class: 'field-grid' }, rest.map((key) => buildConfigField(key, config[key])))))
    }
    container.replaceChildren(...sections)
  }

  async function loadConfig() {
    const data = await api('/api/config')
    if (data.ok === false) throw new Error(errorMessage(data, '读取配置失败'))
    renderConfig(data.config || {})
    const status = $('#config-status')
    status.className = 'status-text'
    status.textContent = ''
  }

  function readConfigField(input, original) {
    if (typeof original === 'boolean') return input.checked
    if (Array.isArray(original)) return input.value.split('\n').map((line) => line.trim()).filter(Boolean)
    if (typeof original === 'number') {
      if (input.value.trim() === '') return original
      const num = Number(input.value)
      return Number.isFinite(num) ? num : original
    }
    return input.value
  }

  async function saveConfig() {
    if (!state.config) return
    const patch = {}
    for (const input of $$('.config-input', $('#config-form'))) {
      const key = input.dataset.key
      if (!key || !(key in state.config)) continue
      const next = readConfigField(input, state.config[key])
      if (JSON.stringify(next) !== JSON.stringify(state.config[key])) patch[key] = next
    }
    const status = $('#config-status')
    if (!Object.keys(patch).length) {
      status.className = 'status-text'
      status.textContent = '没有需要保存的更改'
      return
    }
    const btn = $('#config-save-btn')
    btn.disabled = true
    try {
      const data = await api('/api/config', { method: 'POST', body: { patch } })
      if (data.ok === false) {
        const rejected = Array.isArray(data.rejected) && data.rejected.length
          ? `（拒绝字段：${data.rejected.map((item) => item.key || item).join(', ')}）`
          : ''
        status.className = 'status-text error'
        status.textContent = `保存失败：${errorMessage(data, '未知错误')}${rejected}`
        return
      }
      renderConfig(data.config || state.config)
      const applied = Object.keys(data.applied || {})
      const rejected = Array.isArray(data.rejected) ? data.rejected : []
      status.className = 'status-text ok'
      status.textContent = `已保存：${applied.join(', ') || '无'}` + (rejected.length ? `；未应用：${rejected.map((item) => `${item.key}(${item.reason})`).join(', ')}` : '')
      toast('配置已保存')
    } catch (error) {
      status.className = 'status-text error'
      status.textContent = `保存失败：${error?.message || '请求失败'}`
    } finally { btn.disabled = false }
  }

  // ── Memory ──────────────────────────────────────────────────────────────

  const MEMORY_TYPE_LABELS = { user: '主人记忆', semantic: '知识', episodic: '情景事件', procedural: '技能', persona: '人格' }
  const MEMORY_TRUST_LABELS = {
    untrusted_content: '视频来源 · 仅参考',
    derived_observation: '观察归纳',
    verified_outcome: '运行结果',
    user_explicit: '主人明确',
    system_authoritative: '系统权威',
  }
  const MEMORY_STATUS_LABELS = { active: '生效中', archived: '已归档', superseded: '已被取代', candidate: '候选', deleted: '已删除' }

  function memoryItemCard(item, actions = []) {
    const head = [
      el('span', { class: 'badge type-badge', text: MEMORY_TYPE_LABELS[item.type] || item.type || '记忆' }),
      item.status && item.status !== 'active' ? el('span', { class: `badge status-${item.status}`, text: MEMORY_STATUS_LABELS[item.status] || item.status }) : null,
      item.source && item.source.trust ? el('span', { class: 'badge trust-badge', text: MEMORY_TRUST_LABELS[item.source.trust] || item.source.trust }) : null,
    ]
    const meta = []
    if (typeof item.confidence === 'number') meta.push(`置信度 ${item.confidence}`)
    if (typeof item.importance === 'number') meta.push(`重要度 ${item.importance}`)
    if (item.updated_at || item.created_at) meta.push(String(item.updated_at || item.created_at).slice(0, 10))
    const tags = Array.isArray(item.tags) ? item.tags : []
    const archiveNote = item.status === 'archived' || item.status === 'superseded'
      ? el('div', { class: 'archive-note', text: `归档原因：${item.archived_reason === 'superseded_by_newer_memory' ? '被更新的记忆取代' : (item.archived_reason || '自动归档')}` })
      : null
    return el('div', { class: `item-card memory-card ${item.status === 'archived' || item.status === 'superseded' ? 'is-archived' : ''}` },
      el('div', { class: 'item-head' }, head),
      el('div', { class: 'item-content', text: item.content || '' }),
      tags.length ? el('div', { class: 'tag-list' }, tags.map((tag) => el('span', { class: 'tag', text: `#${tag}` }))) : null,
      archiveNote,
      el('div', { class: 'item-meta', text: meta.join(' · ') }),
      actions.length ? el('div', { class: 'item-actions' }, actions) : null)
  }

  function renderMemoryStats(stats) {
    const box = $('#memory-stats')
    if (!stats || stats.ok === false) {
      box.replaceChildren(statCard('记忆库', '不可用', errorMessage(stats || {}, '读取失败'), 'bad'))
      return
    }
    const counts = stats.counts || {}
    const cards = []
    for (const type of ['user', 'semantic', 'episodic', 'procedural', 'persona']) {
      const c = counts[type] || {}
      cards.push(statCard(type === 'persona' ? '人格记忆' : (MEMORY_TYPE_LABELS[type] || type), String(c.active ?? 0), `共 ${c.total ?? 0} 条`))
    }
    cards.push(statCard('暂存候选', String(stats.candidates ?? 0), '自动生效模式下通常为 0'))
    cards.push(statCard('索引', `${stats.indexBytes ?? 0} B`, 'memory/INDEX.md'))
    box.replaceChildren(...cards)
  }

  function renderPersona(data) {
    const metaBox = $('#persona-meta')
    const memBox = $('#persona-memories')
    const docsBox = $('#persona-docs')
    if (!data || data.ok === false) {
      metaBox.replaceChildren(el('div', { class: 'empty', text: errorMessage(data || {}, '读取人格信息失败') }))
      memBox.replaceChildren()
      docsBox.replaceChildren()
      return
    }
    const meta = []
    if (data.personaSource) meta.push(el('div', { class: 'persona-field' }, el('span', { class: 'persona-label', text: 'personaSource' }), el('code', { text: data.personaSource })))
    if (data.personaPrompt) meta.push(el('div', { class: 'persona-field' }, el('span', { class: 'persona-label', text: 'personaPrompt' }), el('span', { class: 'persona-text', text: data.personaPrompt })))
    if (!meta.length) meta.push(el('div', { class: 'empty', text: '未配置额外 personaPrompt / personaSource，当前使用默认值班章程。' }))
    metaBox.replaceChildren(...meta)
    const memories = Array.isArray(data.memories) ? data.memories : []
    memBox.replaceChildren()
    if (memories.length) {
      memBox.append(el('div', { class: 'persona-subtitle', text: `人格记忆（${memories.length}）` }))
      for (const item of memories) memBox.append(memoryItemCard(item))
    } else {
      memBox.append(el('div', { class: 'empty', text: '暂无自动沉淀的人格记忆（persona）' }))
    }
    const docs = Array.isArray(data.docs) ? data.docs : []
    docsBox.replaceChildren(...docs.map((doc, i) => el('details', { class: 'persona-doc', ...(i === 0 ? { open: true } : {}) },
      el('summary', { text: doc.name }),
      el('pre', { class: 'result-box persona-pre', text: doc.content || '' }))))
    if (!docs.length) docsBox.append(el('div', { class: 'empty', text: '未找到 memory/persona/*.md 文档' }))
  }

  async function loadMemory() {
    const [stats, profile, candidates, snapshots, persona] = await Promise.all([
      api('/api/memory/stats'),
      api('/api/memory/profile'),
      api('/api/memory/candidates'),
      api('/api/memory/snapshots'),
      api('/api/persona'),
    ])
    renderPersona(persona)
    renderMemoryStats(stats)
    $('#memory-profile').textContent = profile && profile.ok !== false
      ? (profile.USER_MD || '（暂无 USER.md 内容）')
      : errorMessage(profile, '读取失败')
    renderMemoryCandidates(candidates)
    renderMemorySnapshots(snapshots)
    await loadMemoryList()
  }

  async function loadMemoryList() {
    const box = $('#memory-results')
    const query = state.memoryQuery
    let items = []
    let errorText = ''
    if (query) {
      const params = new URLSearchParams()
      params.set('q', query)
      params.set('limit', '30')
      const type = $('#memory-type-select').value
      if (type) params.set('type', type)
      const data = await api(`/api/memory/search?${params.toString()}`)
      if (data.ok === false) errorText = errorMessage(data, '检索失败')
      else items = Array.isArray(data.items) ? data.items : []
    } else {
      const filter = state.memoryFilter
      const params = new URLSearchParams()
      let status = 'active'
      if (filter === 'core') params.set('types', 'user,semantic,procedural,persona')
      else if (filter === 'archived') status = 'archived'
      else if (filter === 'candidate') status = 'candidate'
      else params.set('types', filter)
      params.set('status', status)
      params.set('limit', '100')
      const data = await api(`/api/memory/list?${params.toString()}`)
      if (data.ok === false) errorText = errorMessage(data, '读取记忆失败')
      else items = Array.isArray(data.items) ? data.items : []
    }
    if (errorText) {
      box.replaceChildren(el('div', { class: 'empty', text: errorText }))
      return
    }
    if (!items.length) {
      box.replaceChildren(el('div', { class: 'empty', text: query ? '没有匹配的记忆' : '这个分类下暂无记忆' }))
      return
    }
    box.replaceChildren(...items.map((item) => memoryItemCard(item)))
  }

  function renderMemoryCandidates(data) {
    const box = $('#memory-candidates')
    const items = data && Array.isArray(data.items) ? data.items : []
    if (!items.length) {
      box.replaceChildren(el('div', { class: 'empty', text: (data && data.ok === false) ? errorMessage(data, '读取失败') : '暂无暂存候选' }))
      return
    }
    box.replaceChildren(...items.map((item) => memoryItemCard(item, [
      el('button', {
        class: 'btn small primary', type: 'button', text: '通过',
        onclick: () => reviewCandidate(item.id, 'approve'),
      }),
      el('button', {
        class: 'btn small danger', type: 'button', text: '拒绝',
        onclick: () => reviewCandidate(item.id, 'reject'),
      }),
    ])))
  }

  async function reviewCandidate(id, decision) {
    if (!id) return
    try {
      const data = await api('/api/memory/review', { method: 'POST', body: { id, decision } })
      if (data.ok === false) { toast(errorMessage(data, '审核失败'), 'error'); return }
      toast(decision === 'approve' ? '已通过' : '已拒绝')
      await loadMemory()
    } catch (error) { handleError(error) }
  }

  function renderMemorySnapshots(data) {
    const box = $('#memory-snapshots')
    const items = data && Array.isArray(data.items) ? data.items : []
    if (!items.length) {
      box.replaceChildren(el('div', { class: 'empty', text: '暂无快照' }))
      return
    }
    box.replaceChildren(...items.map((item) => {
      const name = typeof item === 'string' ? item : (item.snapshot || item.file || item.name || '')
      const date = typeof item === 'object' && item ? (item.created_at || item.at || '') : ''
      return el('div', { class: 'item-card compact' },
        el('div', { class: 'item-head' },
          el('span', { class: 'badge', text: name || 'snapshot' }),
          date ? el('span', { class: 'muted small', text: String(date).slice(0, 19).replace('T', ' ') }) : null,
          el('button', {
            class: 'btn small danger', type: 'button', text: '回滚',
            onclick: () => rollbackSnapshot(name),
          })))
    }))
  }

  async function rollbackSnapshot(snapshot) {
    if (!snapshot) return
    if (!window.confirm(`确定回滚到快照 ${snapshot}？当前记忆会被覆盖。`)) return
    try {
      const data = await api('/api/memory/rollback', { method: 'POST', body: { snapshot } })
      if (data.ok === false) { toast(errorMessage(data, '回滚失败'), 'error'); return }
      toast('已回滚')
      await loadMemory()
    } catch (error) { handleError(error) }
  }

  async function createSnapshot() {
    try {
      const data = await api('/api/memory/snapshot', { method: 'POST', body: {} })
      if (data.ok === false) { toast(errorMessage(data, '创建快照失败'), 'error'); return }
      toast('已创建快照')
      await loadMemory()
    } catch (error) { handleError(error) }
  }

  async function consolidateMemory() {
    const status = $('#memory-status')
    status.className = 'status-text'
    status.textContent = '正在整合…'
    try {
      const data = await api('/api/memory/consolidate', { method: 'POST', body: {} })
      if (data.ok === false) {
        status.className = 'status-text error'
        status.textContent = `整合失败：${errorMessage(data, '未知错误')}`
        toast(errorMessage(data, '整合失败'), 'error')
        return
      }
      const parts = []
      if (typeof data.pending === 'number') parts.push(`处理情景事件 ${data.pending} 条`)
      if (typeof data.days === 'number') parts.push(`日摘要 ${data.days} 份`)
      if (data.reflection) parts.push(`规则反思 ${data.reflection.duplicate ? '重复' : '已生成'}`)
      if (typeof data.archived === 'number') parts.push(`归档 ${data.archived} 条`)
      status.className = 'status-text ok'
      status.textContent = `整合完成：${parts.join(' · ') || '无新事件'}`
      toast('记忆整合完成')
      await loadMemory()
    } catch (error) {
      status.className = 'status-text error'
      status.textContent = `整合失败：${error?.message || '请求失败'}`
      handleError(error)
    }
  }

  async function searchMemory(event) {
    if (event) event.preventDefault()
    state.memoryQuery = $('#memory-search-input').value.trim()
    await loadMemoryList()
  }

  function setMemoryFilter(filter) {
    state.memoryFilter = filter
    state.memoryQuery = ''
    $('#memory-search-input').value = ''
    $$('#memory-filter-tabs .chip').forEach((chip) => chip.classList.toggle('active', chip.dataset.filter === filter))
    loadMemoryList().catch(handleError)
  }

  // ── Login ───────────────────────────────────────────────────────────────

  async function loadLogin() {
    await loadWhoami()
  }

  async function loadWhoami() {
    const box = $('#whoami-box')
    try {
      const data = await api('/api/whoami')
      box.textContent = data.ok === false ? errorMessage(data, '查询失败') : pretty(data)
    } catch (error) {
      if (error.code !== 'unauthorized') box.textContent = error.message
    }
  }

  function stopLoginPolling() {
    if (state.loginTimer) { clearInterval(state.loginTimer); state.loginTimer = null }
  }

  async function startLogin() {
    stopLoginPolling()
    const box = $('#login-qr-box')
    const stateText = $('#login-state-text')
    try {
      const data = await api('/api/login/start', { method: 'POST', body: {} })
      if (data.ok === false) {
        box.hidden = false
        stateText.className = 'status-text error'
        stateText.textContent = errorMessage(data, '获取二维码失败')
        return
      }
      state.loginKey = data.key
      box.hidden = false
      const img = $('#login-qr-img')
      if (data.qr) { img.src = data.qr; img.hidden = false } else { img.hidden = true; img.removeAttribute('src') }
      const link = $('#login-url-text')
      link.replaceChildren(document.createTextNode('登录链接：'))
      if (/^https?:\/\//.test(data.url || '')) {
        link.append(el('a', { href: data.url, target: '_blank', rel: 'noopener noreferrer', text: data.url }))
      } else {
        link.append(document.createTextNode(data.url || ''))
      }
      stateText.className = 'status-text'
      stateText.textContent = '等待扫码…'
      state.loginTimer = setInterval(pollLogin, 2000)
    } catch (error) {
      if (error.code !== 'unauthorized') {
        box.hidden = false
        stateText.className = 'status-text error'
        stateText.textContent = error.message
      }
    }
  }

  async function pollLogin() {
    if (!state.loginKey) { stopLoginPolling(); return }
    const stateText = $('#login-state-text')
    try {
      const data = await api('/api/login/poll', { method: 'POST', body: { key: state.loginKey } })
      if (data.ok === false && data.error && data.error.code === 'login_poll_failed' && data.state === 'unknown') {
        stateText.className = 'status-text error'
        stateText.textContent = errorMessage(data, '登录异常')
        stopLoginPolling(); return
      }
      const st = data.state || (data.ok ? 'waiting' : 'unknown')
      if (st === 'ok') {
        stateText.className = 'status-text ok'
        stateText.textContent = '登录成功，凭证已保存'
        stopLoginPolling(); state.loginKey = null
        $('#login-qr-img').hidden = true
        toast('B站登录成功')
        loadWhoami()
      } else if (st === 'expired') {
        stateText.className = 'status-text error'
        stateText.textContent = '二维码已过期，请重新获取'
        stopLoginPolling(); state.loginKey = null
      } else if (st === 'scanned') {
        stateText.textContent = '已扫码，请在手机上确认…'
      } else if (st === 'waiting') {
        stateText.textContent = '等待扫码…'
      } else if (data.ok === false) {
        stateText.className = 'status-text error'
        stateText.textContent = errorMessage(data, '登录失败')
        stopLoginPolling(); state.loginKey = null
      }
    } catch (error) {
      if (error.code === 'unauthorized') return
      stateText.textContent = `轮询失败：${error.message}`
    }
  }

  // ── Boot ────────────────────────────────────────────────────────────────

  function bindEvents() {
    $('#logout-btn').addEventListener('click', logout)
    $('#refresh-btn').addEventListener('click', refreshCurrent)
    $('#tabs').addEventListener('click', (event) => {
      const btn = event.target.closest('.tab')
      if (btn) switchTab(btn.dataset.tab)
    })
    $('#run-btn').addEventListener('click', runManual)
    $('#tasks-refresh-btn').addEventListener('click', () => loadTasks().catch(handleError))
    $('#config-reload-btn').addEventListener('click', () => loadConfig().catch(handleError))
    $('#config-save-btn').addEventListener('click', saveConfig)
    $('#memory-reload-btn').addEventListener('click', () => loadMemory().catch(handleError))
    $('#persona-reload-btn').addEventListener('click', () => loadMemory().catch(handleError))
    $('#memory-filter-tabs').addEventListener('click', (event) => {
      const chip = event.target.closest('.chip')
      if (chip) setMemoryFilter(chip.dataset.filter)
    })
    $('#memory-search-form').addEventListener('submit', (event) => { searchMemory(event).catch(handleError) })
    $('#memory-snapshot-btn').addEventListener('click', createSnapshot)
    $('#memory-consolidate-btn').addEventListener('click', consolidateMemory)
    $('#login-refresh-btn').addEventListener('click', () => loadWhoami().catch(handleError))
    $('#login-start-btn').addEventListener('click', startLogin)
  }

  function boot() {
    bindEvents()
    switchTab('overview')
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()
})()
