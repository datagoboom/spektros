// Realm-aware regression scanner.
//
// Folds the broker's reach into the probe model: a probe declares the realm it
// runs in (main, renderer, worker, node-child), and the scanner enumerates
// every instance of each realm in a provisioned target and runs each probe
// against all matching instances automatically. main and renderer run over the
// hook control contract; worker runs over a connected remote CDP client;
// node-child runs over each child's node inspector (one CDP client per child).

export function probeRealm(probe) {
  if (probe.realm) return probe.realm
  return probe.process === 'main' ? 'main' : 'renderer'
}

// Wrap a probe body (a statement sequence that returns a value) as an async
// expression for Runtime.evaluate.
function asExpression(code) {
  return `(async () => {${code}})()`
}

export function createScanner({ control, createCdpClient }) {
  // Build the list of realm instances present in the target. Each instance has
  // an eval(code) that runs the probe body in that realm and returns its value.
  async function enumerateRealms(
    target,
    { rdp = null, nodeChildren = [], rdpHost = '127.0.0.1' } = {}
  ) {
    const realms = []
    const closers = []

    const viaControl =
      (process, context) =>
      async (code, opts = {}) => {
        const job = await control.run(target, code, process, { ...opts, context })
        if (job.status !== 'completed') throw new Error(job.error || `job ${job.status}`)
        return job.result
      }

    const viaCdp = (client, sessionGetter) => async (code) => {
      const sessionId = sessionGetter ? await sessionGetter() : undefined
      const r = await client.send(
        'Runtime.evaluate',
        {
          expression: asExpression(code),
          awaitPromise: true,
          returnByValue: true
        },
        sessionId
      )
      if (r && r.exceptionDetails) {
        const d = r.exceptionDetails
        throw new Error((d.exception && d.exception.description) || d.text || 'evaluation threw')
      }
      return r && r.result ? r.result.value : undefined
    }

    // main
    realms.push({ realm: 'main', id: 'main', eval: viaControl('main', undefined) })

    // renderer: one instance per window webContents
    let contexts = []
    try {
      contexts = await control.contexts(target)
    } catch {
      contexts = []
    }
    for (const c of contexts) {
      if (c.kind === 'renderer' && c.type === 'window') {
        realms.push({ realm: 'renderer', id: c.id, eval: viaControl('renderer', c.id) })
      }
    }

    // worker: one instance per worker target on the browser endpoint
    if (rdp) {
      let targets = []
      try {
        targets = await rdp.getTargets()
      } catch {
        targets = []
      }
      for (const t of targets) {
        if (t.type === 'worker' || t.type === 'service_worker' || t.type === 'shared_worker') {
          const tid = t.targetId
          realms.push({
            realm: 'worker',
            id: 'worker:' + (t.url || tid).slice(0, 48),
            eval: viaCdp(rdp, () => rdp.attach(tid))
          })
        }
      }
    }

    // node-child: one instance per utilityProcess child inspector port
    for (const ch of nodeChildren) {
      if (!ch.port || ch.exited) continue
      const client = createCdpClient()
      let connected = false
      const ensure = async () => {
        if (!connected) {
          await client.connect({ host: rdpHost, port: ch.port })
          connected = true
          closers.push(client)
        }
      }
      realms.push({
        realm: 'node-child',
        id: 'child:' + (ch.serviceName || ch.port),
        eval: async (code) => {
          await ensure()
          return viaCdp(client, null)(code)
        }
      })
    }

    return {
      realms,
      cleanup: () =>
        closers.forEach((c) => {
          try {
            c.close()
          } catch {
            /* ignore */
          }
        })
    }
  }

  async function runRealmSuite(target, probes, options = {}) {
    const { rdp = null, nodeChildren = [], rdpHost, timeout } = options
    const { realms, cleanup } = await enumerateRealms(target, { rdp, nodeChildren, rdpHost })
    try {
      const results = []
      for (const probe of probes) {
        const want = probeRealm(probe)
        const matching = realms.filter((r) => r.realm === want)
        if (matching.length === 0) {
          results.push({
            id: probe.id,
            severity: probe.severity,
            realm: want,
            status: 'skipped',
            detail: `no ${want} realm present`
          })
          continue
        }
        for (const inst of matching) {
          const started = Date.now()
          try {
            const value = await inst.eval(probe.code, { timeout })
            const verdict = probe.evaluate(value)
            results.push({
              id: probe.id,
              title: probe.title,
              severity: probe.severity,
              realm: want,
              realmId: inst.id,
              status: verdict.pass ? 'pass' : 'fail',
              detail: verdict.detail,
              durationMs: Date.now() - started
            })
          } catch (error) {
            results.push({
              id: probe.id,
              title: probe.title,
              severity: probe.severity,
              realm: want,
              realmId: inst.id,
              status: 'error',
              error: error.message,
              durationMs: Date.now() - started
            })
          }
        }
      }
      const summary = { total: results.length, pass: 0, fail: 0, error: 0, skipped: 0 }
      for (const r of results) summary[r.status] = (summary[r.status] || 0) + 1
      // info-severity probes gather data and never gate the verdict.
      summary.ok = results.every(
        (r) => r.severity === 'info' || (r.status !== 'fail' && r.status !== 'error')
      )
      return {
        summary,
        results,
        realms: realms.map((r) => ({ realm: r.realm, id: r.id }))
      }
    } finally {
      cleanup()
    }
  }

  return { enumerateRealms, runRealmSuite }
}
