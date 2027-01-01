/* awesome-bilibili-bot WebUI 登录页 */
(function () {
  'use strict'
  const form = document.getElementById('login-form')
  const usernameInput = document.getElementById('login-username')
  const passwordInput = document.getElementById('login-password')
  const errorBox = document.getElementById('login-error')
  const params = new URLSearchParams(window.location.search)
  const rawNext = params.get('next') || '/ui'
  const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/ui'

  function errorMessage(data, fallback) {
    if (!data) return fallback
    if (typeof data.error === 'string') return data.error
    if (data.error && typeof data.error.message === 'string') return data.error.message
    if (typeof data.message === 'string') return data.message
    return fallback
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const username = usernameInput.value.trim()
    const password = passwordInput.value
    if (!username || !password) { errorBox.textContent = '请输入账号和密码'; return }
    const btn = form.querySelector('button[type="submit"]')
    btn.disabled = true
    errorBox.textContent = ''
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        credentials: 'same-origin',
        cache: 'no-store',
      })
      let data = null
      try { data = await res.json() } catch { data = null }
      if (!res.ok || !data || data.ok === false) {
        errorBox.textContent = errorMessage(data, res.status === 429 ? '登录失败次数过多，请稍后再试' : '账号或密码错误')
        return
      }
      window.location.replace(next)
    } catch {
      errorBox.textContent = '无法连接服务器，请稍后重试'
    } finally {
      btn.disabled = false
    }
  })
})()
