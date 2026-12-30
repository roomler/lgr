/**
 * FR-20 B59 (#1290): enrols the real shell of `packages/desktop/installer/test-installers.ps1 -Real` at the stub hub, as a person would from its
 * first page. The binary has no flag for it on purpose, so this asks the page over WebView2's debugging port, which the
 * test opened by a policy of the machine. Only on a CI runner.
 *
 *   bun packages/e2e/scripts/desktop-enrol.ts <hub's address>
 */
const hub = process.argv[2] ?? ''
const until = Date.now() + 120_000
const pause = () => new Promise(r => setTimeout(r, 1000))

async function page(): Promise<string> {
  for (;;) {
    try {
      const targets: any[] = await (await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(3000) })).json()
      const own = targets.find(t => t.type === 'page' && /tauri/.test(t.url))
      if (own) return own.webSocketDebuggerUrl
    } catch (e) {
      if (Date.now() > until) throw e
    }
    if (Date.now() > until) throw new Error('the shell showed no page of its own')
    await pause()
  }
}

const expression = `(async () => {
  for (let i = 0; i < 30 && !window.__TAURI_INTERNALS__; i++) await new Promise(r => setTimeout(r, 1000))
  return window.__TAURI_INTERNALS__.invoke('enroll_desktop', { req: ${JSON.stringify({ serverUrl: hub, code: 'B59A-0001', name: 'TILL-B59' })} })
    .then(() => 'enrolled', e => 'refused: ' + e)
})()`

/** Null: the page was still loading, and what was asked of it went with it. */
const ask = async (address: string) => {
  const ws = new WebSocket(address)
  try {
    return await new Promise<string | null>((resolve, reject) => {
      setTimeout(() => reject(new Error('the page did not answer')), 90_000)
      ws.onerror = () => reject(new Error('the debugging port closed'))
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
      ws.onmessage = m => {
        const answer = JSON.parse(String(m.data))
        if (answer.id === 1) resolve(answer.error ? null : answer.result?.result?.value ?? JSON.stringify(answer))
      }
    })
  } finally {
    ws.close()
  }
}

let said: string | null = null
while (said === null && Date.now() < until) {
  said = await ask(await page())
  if (said === null) await pause()
}
console.log(said)
process.exit(said === 'enrolled' ? 0 : 1)
