// Bug-finder primitives built on the CDP passthrough. These are harness-side
// recipes that drive the generic /cdp/* endpoints, so the injected hook stays
// small while the agent gets high-level verbs: evaluate in any realm, capture a
// screenshot, and intercept-and-mutate a network response (the core of testing
// how an app handles a hostile server). Each primitive attaches a transient CDP
// session and always detaches, so it never collides with a long-lived session.

export function createCdpTools(control) {
  // Run fn with a transient CDP session against context, always detaching.
  async function withSession(target, context, fn) {
    const { session } = await control.cdp.attach(target, context || 'main')
    try {
      return await fn(session)
    } finally {
      await control.cdp.detach(target, session).catch(() => {})
    }
  }

  // Runtime.evaluate via CDP in any realm. Unlike run_code's eval contract this
  // goes through the protocol, so it reaches main's node realm and page worlds
  // uniformly and surfaces structured exception details.
  async function evaluate(
    target,
    { context, expression, awaitPromise = true, returnByValue = true } = {}
  ) {
    if (!expression) throw new Error('expression is required')
    return withSession(target, context, async (session) => {
      const r = await control.cdp.send(target, session, 'Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue
      })
      const res = r.result
      if (res && res.exceptionDetails) {
        const d = res.exceptionDetails
        const err = new Error(
          (d.exception && d.exception.description) || d.text || 'evaluation threw'
        )
        err.cdp = d
        throw err
      }
      return res && res.result ? res.result.value : undefined
    })
  }

  // Capture a screenshot of a webContents via Page.captureScreenshot. Returns
  // base64 PNG/JPEG data (an artifact the agent can save or inspect).
  async function screenshot(target, { context, format = 'png', fullPage = false } = {}) {
    return withSession(target, context, async (session) => {
      await control.cdp.send(target, session, 'Page.enable', {})
      const r = await control.cdp.send(target, session, 'Page.captureScreenshot', {
        format,
        captureBeyondViewport: !!fullPage
      })
      const data = r.result && r.result.data
      if (!data) throw new Error('no screenshot data returned')
      return { format, dataBase64: data, bytes: Math.floor((data.length * 3) / 4) }
    })
  }

  // Arm Fetch interception, wait for the first request matching urlPattern,
  // fulfill it with the supplied response, and return the matched request. This
  // is the flagship offensive primitive: it lets the agent feed the app a
  // mutated or hostile server response and observe how it reacts. Call it
  // without awaiting, trigger the request, then await the result.
  async function interceptOnce(
    target,
    { context, urlPattern = '*', fulfill = {}, timeout = 15000, pollInterval = 150 } = {}
  ) {
    return withSession(target, context, async (session) => {
      await control.cdp.send(target, session, 'Fetch.enable', { patterns: [{ urlPattern }] })
      const deadline = Date.now() + timeout
      let cursor = 0
      while (Date.now() <= deadline) {
        const res = await control.cdp.events(target, session, cursor)
        cursor = res.cursor
        const paused = (res.events || []).find((e) => e.method === 'Fetch.requestPaused')
        if (paused) {
          const p = paused.params
          const body =
            fulfill.body !== undefined
              ? Buffer.from(String(fulfill.body)).toString('base64')
              : undefined
          await control.cdp.send(target, session, 'Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: fulfill.responseCode || 200,
            responseHeaders: fulfill.responseHeaders || [
              { name: 'Content-Type', value: 'text/plain' }
            ],
            body
          })
          return {
            fulfilled: true,
            matched: {
              url: p.request && p.request.url,
              method: p.request && p.request.method,
              requestId: p.requestId
            }
          }
        }
        await new Promise((r) => setTimeout(r, pollInterval))
      }
      throw new Error(`no request matched ${urlPattern} within ${timeout}ms`)
    })
  }

  // Capture a realm's DOM as serialized HTML (an artifact). Reaches any
  // webContents or frame, including a webview's, without its devtools.
  async function captureDom(target, { context, maxBytes = 2000000 } = {}) {
    const html = await evaluate(target, {
      context,
      expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
      returnByValue: true
    })
    const str = typeof html === 'string' ? html : String(html == null ? '' : html)
    const truncated = str.length > maxBytes
    return { bytes: str.length, truncated, html: truncated ? str.slice(0, maxBytes) : str }
  }

  return { withSession, evaluate, screenshot, interceptOnce, captureDom }
}
