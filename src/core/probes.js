// Security probe registry and runner. A probe is a reusable check: a snippet
// of code run inside a target (main or renderer) plus an evaluate() that turns
// the returned value into a pass/fail verdict. The suite runner drives a set of
// probes against one provisioned target and produces a report, which is what
// makes Spektros a regression harness rather than an ad-hoc console.
//
// Probes are plain data (code string + evaluate function) so the MCP server and
// the CLI share one definition. evaluate runs in this process, never in the
// target.

// Collect per-window web preferences from the main process. getLastWebPreferences
// is the authoritative resolved config for a window's webContents.
const WINDOW_PREFS_CODE = `
  const wins = BrowserWindow.getAllWindows();
  return wins.map((w) => {
    let prefs = {};
    try {
      prefs = (w.webContents.getLastWebPreferences && w.webContents.getLastWebPreferences()) || {};
    } catch (e) {
      prefs = { __error: e.message };
    }
    return {
      id: w.id,
      url: (w.webContents.getURL && w.webContents.getURL()) || null,
      nodeIntegration: prefs.nodeIntegration,
      contextIsolation: prefs.contextIsolation,
      sandbox: prefs.sandbox,
      webSecurity: prefs.webSecurity,
      devToolsOpen: (w.webContents.isDevToolsOpened && w.webContents.isDevToolsOpened()) || false
    };
  });
`

function offenders(windows, predicate) {
  return (Array.isArray(windows) ? windows : [])
    .filter(predicate)
    .map((w) => ({ id: w.id, url: w.url }))
}

export const builtinProbes = [
  {
    id: 'context-isolation',
    title: 'Context isolation enabled on every window',
    description:
      'Fails if any BrowserWindow was created with contextIsolation:false, which lets page scripts reach preload/Electron internals.',
    severity: 'high',
    process: 'main',
    code: WINDOW_PREFS_CODE,
    evaluate(windows) {
      const bad = offenders(windows, (w) => w.contextIsolation === false)
      return {
        pass: bad.length === 0,
        detail:
          bad.length === 0
            ? `${Array.isArray(windows) ? windows.length : 0} window(s), all context-isolated`
            : `contextIsolation:false on ${JSON.stringify(bad)}`
      }
    }
  },
  {
    id: 'node-integration',
    title: 'Node integration disabled on every window',
    description:
      'Fails if any window enables nodeIntegration, exposing require/process to remote or page content.',
    severity: 'high',
    process: 'main',
    code: WINDOW_PREFS_CODE,
    evaluate(windows) {
      const bad = offenders(windows, (w) => w.nodeIntegration === true)
      return {
        pass: bad.length === 0,
        detail:
          bad.length === 0
            ? 'no window enables nodeIntegration'
            : `nodeIntegration:true on ${JSON.stringify(bad)}`
      }
    }
  },
  {
    id: 'sandbox',
    title: 'Renderer sandbox enabled on every window',
    description: 'Reports windows created with sandbox:false.',
    severity: 'medium',
    process: 'main',
    code: WINDOW_PREFS_CODE,
    evaluate(windows) {
      const bad = offenders(windows, (w) => w.sandbox === false)
      return {
        pass: bad.length === 0,
        detail:
          bad.length === 0 ? 'all windows sandboxed' : `sandbox:false on ${JSON.stringify(bad)}`
      }
    }
  },
  {
    id: 'web-security',
    title: 'webSecurity enabled on every window',
    description: 'Fails if any window disables webSecurity (same-origin policy off).',
    severity: 'high',
    process: 'main',
    code: WINDOW_PREFS_CODE,
    evaluate(windows) {
      const bad = offenders(windows, (w) => w.webSecurity === false)
      return {
        pass: bad.length === 0,
        detail:
          bad.length === 0
            ? 'webSecurity on for all windows'
            : `webSecurity:false on ${JSON.stringify(bad)}`
      }
    }
  },
  {
    id: 'devtools-closed',
    title: 'No window has DevTools open',
    description: 'Reports windows with DevTools currently open, often a sign of a debug build.',
    severity: 'low',
    process: 'main',
    code: WINDOW_PREFS_CODE,
    evaluate(windows) {
      const bad = offenders(windows, (w) => w.devToolsOpen === true)
      return {
        pass: bad.length === 0,
        detail: bad.length === 0 ? 'no DevTools open' : `DevTools open on ${JSON.stringify(bad)}`
      }
    }
  },
  {
    id: 'renderer-node-unreachable',
    title: 'Node unreachable from the page',
    description:
      'Runs in the renderer and confirms the page cannot reach Node. require/module must be absent; a bare process is only a finding when it exposes real Node capabilities (env, argv, binding, dlopen, exit, ...), not the benign sandbox shim ({versions, sandboxed}) Electron injects.',
    severity: 'high',
    process: 'renderer',
    code: `
      var out = { require: typeof require, module: typeof module, process: 'undefined' };
      if (typeof process !== 'undefined' && process) {
        out.process = 'object';
        var dangerous = ['binding','_linkedBinding','dlopen','mainModule','moduleLoadList','exit','abort','kill','chdir','setuid','cwd','reallyExit','openStdin'];
        out.processDangerous = dangerous.filter(function (k) { try { return typeof process[k] !== 'undefined'; } catch (e) { return false; } });
        try { out.processEnvKeys = process.env ? Object.keys(process.env).length : 0; } catch (e) { out.processEnvKeys = 0; }
        try { out.processHasArgv = Array.isArray(process.argv) && process.argv.length > 0; } catch (e) { out.processHasArgv = false; }
        try { out.processKeys = Object.getOwnPropertyNames(process).slice(0, 30); } catch (e) { out.processKeys = []; }
      }
      return out;
    `,
    evaluate(data) {
      const d = data || {}
      const reachable = []
      if (d.require && d.require !== 'undefined') reachable.push('require')
      if (d.module && d.module !== 'undefined') reachable.push('module')
      const procDanger =
        (d.processDangerous && d.processDangerous.length > 0) ||
        d.processEnvKeys > 0 ||
        d.processHasArgv === true
      if (procDanger) {
        const why = [
          ...(d.processDangerous || []),
          d.processEnvKeys > 0 ? `env:${d.processEnvKeys}` : null,
          d.processHasArgv ? 'argv' : null
        ].filter(Boolean)
        reachable.push(`process(${why.join(',')})`)
      }
      const benignProcess = d.process === 'object' && !procDanger
      return {
        pass: reachable.length === 0,
        detail:
          reachable.length === 0
            ? benignProcess
              ? `page cannot reach Node (only a benign sandbox process shim is present: ${(d.processKeys || []).join('/') || 'minimal'})`
              : 'page cannot reach Node (require/process/module absent)'
            : `Node reachable from page: ${reachable.join(', ')}`
      }
    }
  },
  {
    id: 'worker-no-node',
    title: 'Node unreachable from web workers',
    description:
      'Runs in each web worker and fails if Node is reachable, which indicates nodeIntegrationInWorker is enabled.',
    severity: 'high',
    realm: 'worker',
    code: `
      const out = { require: typeof require, importScripts: typeof importScripts, isWindow: typeof window };
      try { out.processBinding = (typeof process !== 'undefined' && process && typeof process.binding); } catch (e) { out.processBinding = 'err'; }
      return out;
    `,
    evaluate(data) {
      const d = data || {}
      const nodeReachable =
        (d.require && d.require !== 'undefined') || d.processBinding === 'function'
      return {
        pass: !nodeReachable,
        detail: nodeReachable
          ? 'Node reachable in worker (require or process.binding present)'
          : `worker has no Node (importScripts=${d.importScripts})`
      }
    }
  },
  {
    id: 'node-child-capabilities',
    title: 'Node child capabilities',
    description:
      'Runs in each node utilityProcess child reached over its inspector and reports its runtime and reachable built-in modules. Informational.',
    severity: 'info',
    realm: 'node-child',
    code: `
      const gbm = (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') ? process.getBuiltinModule : null;
      let fs = 'n/a', cp = 'n/a';
      try { fs = gbm ? typeof gbm('fs').readFileSync : 'no-getBuiltinModule'; } catch (e) { fs = 'err'; }
      try { cp = gbm ? typeof gbm('child_process').spawn : 'no-getBuiltinModule'; } catch (e) { cp = 'err'; }
      return {
        pid: (typeof process !== 'undefined') ? process.pid : null,
        node: (typeof process !== 'undefined' && process.versions) ? process.versions.node : null,
        fsReadFile: fs,
        spawn: cp
      };
    `,
    evaluate(data) {
      const d = data || {}
      return {
        pass: true,
        detail: `pid ${d.pid}, node ${d.node}, fs.readFileSync=${d.fsReadFile}, child_process.spawn=${d.spawn}`
      }
    }
  }
]

export function createProbeRegistry(extra = []) {
  const probes = new Map()
  for (const p of [...builtinProbes, ...extra]) probes.set(p.id, p)

  return {
    add(probe) {
      if (!probe || !probe.id || !probe.code || typeof probe.evaluate !== 'function') {
        throw new Error('a probe needs id, code and evaluate()')
      }
      probes.set(probe.id, probe)
    },
    get(id) {
      return probes.get(id) || null
    },
    ids() {
      return [...probes.keys()]
    },
    // public (serializable) view: no code or evaluate
    list() {
      return [...probes.values()].map((p) => ({
        id: p.id,
        title: p.title,
        description: p.description,
        severity: p.severity,
        process: p.process,
        realm: p.realm || (p.process === 'main' ? 'main' : 'renderer')
      }))
    }
  }
}

function resultShell(probe, outcome) {
  return {
    id: probe.id,
    title: probe.title,
    severity: probe.severity,
    process: probe.process,
    ...outcome
  }
}

// Run one probe against a target. status is pass, fail, error or timeout.
export async function runProbe(control, target, probe, options = {}) {
  const started = Date.now()
  // The legacy runner only drives main and renderer over the hook. Probes that
  // target other realms (worker, node-child) are skipped here; use the
  // realm-aware scanner (createScanner) to exercise them.
  const realm = probe.realm || (probe.process === 'main' ? 'main' : 'renderer')
  if (realm !== 'main' && realm !== 'renderer') {
    return resultShell(probe, {
      status: 'skipped',
      detail: `realm ${realm} requires the realm-aware scanner`
    })
  }
  const process = probe.process || realm
  try {
    const job = await control.run(target, probe.code, process, options)
    const durationMs = Date.now() - started
    if (job.status !== 'completed') {
      return resultShell(probe, {
        status: job.status === 'timeout' ? 'timeout' : 'error',
        error: job.error || `job status ${job.status}`,
        durationMs
      })
    }
    const verdict = probe.evaluate(job.result)
    return resultShell(probe, {
      status: verdict.pass ? 'pass' : 'fail',
      detail: verdict.detail,
      data: job.result,
      durationMs
    })
  } catch (error) {
    return resultShell(probe, {
      status: 'error',
      error: error.message,
      durationMs: Date.now() - started
    })
  }
}

// Run a list of probes sequentially against one target and summarize.
export async function runSuite(control, target, probes, options = {}) {
  const results = []
  for (const probe of probes) {
    results.push(await runProbe(control, target, probe, options))
  }
  const summary = { total: results.length, pass: 0, fail: 0, error: 0, timeout: 0 }
  for (const r of results) summary[r.status] = (summary[r.status] || 0) + 1
  summary.ok = summary.fail === 0 && summary.error === 0 && summary.timeout === 0
  return { summary, results }
}
