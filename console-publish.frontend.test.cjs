// Pure frontend regression tests. All fetches, timers and DOM nodes are mocked.
// Run with: node --test console-publish.frontend.test.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, 'public/console.html'), 'utf8');
const js = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
const translations = fs.readFileSync(path.join(__dirname, 'public/i18n.js'), 'utf8');
const section = (start, end) => {
  const startIdx = js.indexOf(start);
  const endIdx = js.indexOf(end);
  // Fail loudly if a marker moved/renamed so tests don't silently pass on an
  // empty source (indexOf returns -1, slice(-1,-1) === '').
  assert.notStrictEqual(startIdx, -1, `test marker not found in console.html: ${JSON.stringify(start)}`);
  assert.notStrictEqual(endIdx, -1, `test marker not found in console.html: ${JSON.stringify(end)}`);
  assert.ok(endIdx > startIdx, `test markers out of order: ${JSON.stringify(start)} / ${JSON.stringify(end)}`);
  return js.slice(startIdx, endIdx);
};
const source = section('    let appsLoadPromise', '    window.toggleVersions') +
  section('    function escapeHtml', '    // ---- Backend app actions') +
  section('    // ---- Backend app actions', '    window.backendAction');
const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.handlers = {};
    this.style = {};
    this.dataset = {};
    this.value = '';
    this.disabled = false;
    this._text = '';
    this._html = '';
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name), remove: name => classes.delete(name),
      contains: name => classes.has(name), toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
  }
  set textContent(value) { this._text = String(value ?? ''); this._html = ''; this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set innerHTML(value) { this._html = value; this._text = ''; this.children = []; }
  get innerHTML() { return this._html || escape(this._text) + this.children.map(child => child.innerHTML).join(''); }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, callback) { (this.handlers[type] ||= []).push(callback); }
  async fire(type) {
    await Promise.all((this.handlers[type] || []).map(callback => callback({
      preventDefault() {}, target: this, currentTarget: this,
    })));
  }
  reset() {}
  querySelectorAll() { return []; }
  setAttribute() {}
  getAttribute() { return ''; }
}

function harness(saved = new Map()) {
  const nodes = new Map(), timers = new Map(), calls = [];
  let timerId = 0;
  const document = new Element();
  document.getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  document.createElement = tag => new Element(tag);
  document.querySelector = selector => document.getElementById(selector);
  document.querySelectorAll = () => [];
  document.head = new Element();
  document.documentElement = new Element();
  document.readyState = 'loading';
  const context = {
    console, document, AbortController, Date, JSON, Map, Set, Number, String, Array, Promise, encodeURIComponent,
    sessionStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    localStorage: { getItem: () => null }, navigator: { language: 'zh-CN' },
    setTimeout: (callback, ms) => { timers.set(++timerId, { callback, ms }); return timerId; },
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, ms) => { timers.set(++timerId, { callback, ms, interval: true }); return timerId; },
    clearInterval: id => timers.delete(id),
    loadQuota: async () => {}, copyUrl: () => {}, backendPollTimer: null,
    siteDomain: 'test.invalid', backendBuildEnabled: true,
  };
  context.window = context;
  context.fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    return context.handler(url, options);
  };
  context.handler = () => { throw Error('Unexpected mock request'); };
  vm.createContext(context);
  vm.runInContext(translations.replace('window.t = t;', 'window.dictForTest = dict; window.t = t;'), context);
  vm.runInContext(source, context);
  return { context, nodes, timers, calls, saved, get: id => document.getElementById(id), run: code => vm.runInContext(code, context) };
}

const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const progress = (runId = 'r1', status = 'running', extra = {}) => ({
  runId, status, mode: 'build', configRevision: 1, reusedDeployment: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:02Z',
  steps: [
    { id: 'queued', status: 'succeeded' }, { id: 'clone', status: 'skipped' },
    { id: 'build', status: 'running', startedAt: '2026-01-01T00:00:01Z' },
  ], result: {}, ...extra,
});
const preview = (slug = 'alpha', mode = 'build', revision = 1) => ({ preview: {
  app: { id: 1, slug, appIdentity: 'identity-' + slug, title: 'App' }, mode, configRevision: revision,
  source: { gitUrl: 'https://example.invalid/a.git', gitBranch: 'main', dockerfilePath: 'Dockerfile' },
  runtime: { port: 8080, healthPath: '/health', tier: 'small', cpu: 0.25, memory: '256Mi' },
  envKeys: ['TOKEN'], imageRepo: 'registry/app',
  target: { namespace: 'apps', deploymentName: slug, serviceName: slug, currentNodePort: 30001 },
  canPublish: true, blockers: [],
} });
const settle = async () => { for (let index = 0; index < 15; index++) await Promise.resolve(); };

test('all frontend JavaScript parses', () => {
  new vm.Script(js);
  new vm.Script(translations);
});

test('build preview is read-only; cancel sends no POST; preview failure blocks submit', async () => {
  const h = harness();
  h.context.handler = url => response(url.includes('publish-preview') ? preview() : { status: {} });
  await h.context.buildNow('alpha');
  assert.equal(h.get('deploySubmitBtn').disabled, false);
  assert.match(h.get('publishPreview').textContent, /TOKEN/);
  assert(h.calls.every(call => !call.method));
  await h.get('cancelDeployBtn').fire('click');
  await h.get('deployForm').fire('submit');
  assert(h.calls.every(call => !call.method));
  h.context.handler = () => response({}, 503);
  await h.context.buildNow('alpha');
  assert.equal(h.get('deploySubmitBtn').disabled, true);
  await h.get('deployForm').fire('submit');
  assert(h.calls.every(call => !call.method));
});

test('manual 202 retains progress; repeated submit sends one revision-guarded POST', async () => {
  const h = harness();
  let accepted = false;
  h.context.handler = (url, options) => {
    if (options.method === 'POST') { accepted = true; return response({ runId: 'manual1' }, 202); }
    if (url === '/api/apps') return response({ apps: [] });
    return response(url.includes('publish-preview') ? preview('alpha', 'manual') : {
      status: { publishProgress: accepted ? progress('manual1', 'running', { mode: 'manual' }) : null },
    });
  };
  await h.context.showDeployModal('alpha');
  h.get('deployImage').value = 'registry/app@sha256:' + 'a'.repeat(64);
  await Promise.all([h.get('deployForm').fire('submit'), h.get('deployForm').fire('submit')]);
  await settle();
  const posts = h.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body), { expectedConfigRevision: 1, image: h.get('deployImage').value });
  assert(h.get('publishProgressModal').classList.contains('active'));
  const view = h.run('publishView');
  assert.equal(view.runId, 'manual1');
  await h.get('closePublishProgressBtn').fire('click');
  assert.equal(h.run('publishView'), null);
  assert(!h.timers.has(view.timer));
  h.context.showPublishProgress('alpha');
  await settle();
  assert.equal(h.run('publishView.runId'), 'manual1');
});

test('409 reloads preview and requires a fresh confirmation', async () => {
  const h = harness();
  let revision = 1;
  h.context.handler = (url, options) => {
    if (options.method === 'POST') { revision = 2; return response({}, 409); }
    return response(url.includes('publish-preview') ? preview('alpha', 'build', revision) : { status: {} });
  };
  await h.context.buildNow('alpha');
  await h.get('deployForm').fire('submit');
  await settle();
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
  assert.deepEqual(JSON.parse(h.calls.find(call => call.method === 'POST').body), { expectedConfigRevision: 1 });
  assert.equal(h.run('publishConfirmation.preview.configRevision'), 2);
  assert(h.get('deployModal').classList.contains('active'));
  assert.match(h.get('deployError').textContent, /重新加载/);
});

test('uncertain POST only queries; old run is rejected; refresh retains lock and new run resolves', async () => {
  const h = harness();
  const old = progress('old', 'succeeded');
  h.context.handler = (url, options) => {
    if (options.method === 'POST') throw Error('offline');
    return response(url.includes('publish-preview') ? preview() : { status: { publishProgress: old } });
  };
  await h.context.buildNow('alpha');
  await h.get('deployForm').fire('submit');
  await settle();
  assert.equal(h.run("publishRequests.get('alpha').state"), 'uncertain');
  assert.match(h.get('publishProgressMessage').textContent, /不确定/);
  assert.equal(h.get('publishProgressBody').textContent, '');
  await h.context.buildNow('alpha');
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
  const restored = harness(h.saved);
  restored.context.handler = () => response({ status: { publishProgress: progress('new') } });
  assert.equal(restored.run("publishRequests.get('alpha').state"), 'uncertain');
  restored.context.showPublishProgress('alpha');
  await settle();
  assert.equal(restored.run('publishView.runId'), 'new');
  assert.equal(JSON.parse(h.saved.get('deploypages.uncertainPublishes')).length, 0);
});

test('hidden uncertain requests still GET status without duplicate publishing', async () => {
  const h = harness();
  let rejectPost;
  h.context.handler = (url, options) => {
    if (options.method === 'POST') return new Promise((_, reject) => { rejectPost = reject; });
    return response(url.includes('publish-preview') ? preview() : { status: {} });
  };
  await h.context.buildNow('alpha');
  const submit = h.get('deployForm').fire('submit');
  await settle();
  h.context.closePublishProgress();
  const before = h.calls.length;
  rejectPost(Error('lost'));
  await submit;
  await settle();
  assert(h.calls.slice(before).some(call => call.url.endsWith('/status')));
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
});

test('list is non-reentrant; ciStatus success never reports publication success', async () => {
  const h = harness();
  let resolve;
  h.context.handler = () => new Promise(done => { resolve = done; });
  const first = h.context.loadApps(), second = h.context.loadApps();
  assert.equal(first, second);
  assert.equal(h.calls.length, 1);
  resolve(response({ apps: [{
    slug: 'alpha', kind: 'backend', title: 'App', ciStatus: 'success',
    publishSummary: { runId: 'r1', status: 'running', currentStep: 'push' }, runtimeConfig: { port: 8080 },
  }] }));
  await first;
  assert.match(h.get('appsList').innerHTML, /data-publish-view/);
  assert(!h.get('appsNotice').textContent);
  assert(h.run('backendPollTimer'));
});

test('late status responses cannot cross slugs, views or run IDs', async () => {
  const h = harness();
  let resolveAlpha;
  h.context.handler = url => url.includes('/alpha/') ? new Promise(resolve => { resolveAlpha = resolve; }) :
    response({ status: { publishProgress: progress('betaRun') } });
  h.context.showPublishProgress('alpha', 'alphaRun');
  h.context.showPublishProgress('beta', 'betaRun');
  await settle();
  resolveAlpha(response({ status: { publishProgress: progress('alphaRun') } }));
  await settle();
  assert.equal(h.run('publishView.slug'), 'beta');
  assert.equal(h.run('publishView.progress.runId'), 'betaRun');
  h.context.handler = () => response({ status: { publishProgress: progress('oldRun') } });
  h.context.showPublishProgress('beta', 'expectedRun');
  await settle();
  assert.equal(h.get('publishProgressBody').textContent, '');
  assert.match(h.get('publishProgressMessage').textContent, /另一发布/);
});

test('warning polls; completed/failed stop; counts, result and errors are rendered as text', async () => {
  const h = harness();
  const evil = '<img src=x onerror=alert(1)>';
  h.context.handler = () => response({ status: { publishProgress: progress('r1', 'warning', {
    error: { stage: 'route', code: 'ERR', message: evil },
    result: { nodePort: 30001, nodeAddresses: ['[2001:db8::1]:30001', '10.0.0.7:30001'], siteUrl: evil, imageDigest: evil },
  }) } });
  h.context.showPublishProgress('alpha', 'r1');
  await settle();
  assert.match(h.get('publishProgressBody').textContent, /已完成 1\/3.*跳过 1/);
  assert.match(h.get('publishProgressBody').textContent, /容器已就绪/);
  assert.match(h.get('publishProgressBody').textContent, /\[2001:db8::1\]:30001/);
  assert.match(h.get('publishProgressBody').textContent, /10\.0\.0\.7:30001/);
  assert(!h.get('publishProgressBody').textContent.includes(':30001:30001'));
  assert(!h.get('publishProgressBody').innerHTML.includes('<img'));
  assert(h.run('publishView.timer'));
  for (const status of ['succeeded', 'failed']) {
    h.context.handler = () => response({ status: { publishProgress: progress('r1', status) } });
    h.context.showPublishProgress('alpha', 'r1');
    await settle();
    assert.equal(h.run('publishView.timer'), null);
  }
});

test('project save reloads confirmation with new revision and preserves manual image', async () => {
  const h = harness();
  let revision = 1;
  h.context.handler = (url, options) => {
    if (url.endsWith('/project-config')) {
      if (options.method === 'PATCH') { revision++; return response({}); }
      return response({ config: { gitUrl: 'https://example.invalid/a.git', env: {} }, build: { enabled: true } });
    }
    if (url === '/api/apps') return response({ apps: [] });
    return response(url.includes('publish-preview') ? preview('alpha', 'manual', revision) : { status: {} });
  };
  await h.context.showDeployModal('alpha');
  h.get('deployImage').value = 'image';
  await h.get('editPublishConfigBtn').fire('click');
  await settle();
  h.get('projectEnv').value = '';
  await h.get('projectForm').fire('submit');
  await settle();
  assert.equal(h.run('publishConfirmation.preview.configRevision'), 2);
  assert.equal(h.get('deployImage').value, 'image');
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 0);
});

test('late preview response cannot overwrite a newer confirmation', async () => {
  const h = harness();
  let resolveAlpha;
  h.context.handler = url => url.includes('publish-preview') ?
    (url.includes('/alpha/') ? new Promise(resolve => { resolveAlpha = resolve; }) : response(preview('beta'))) :
    response({ status: {} });
  const first = h.context.buildNow('alpha');
  await h.context.buildNow('beta');
  resolveAlpha(response(preview()));
  await first;
  assert.equal(h.run('publishConfirmation.slug'), 'beta');
  assert.match(h.get('publishPreview').textContent, /beta/);
});

test('refresh restores latest publish and NodePort from the agreed status contract', async () => {
  const h = harness();
  const app = { slug: 'alpha', kind: 'backend', title: 'App', publishSummary: { runId: 'restored', status: 'succeeded' } };
  h.context.handler = url => response(url === '/api/apps' ? { apps: [app] } : {
    status: { publishProgress: progress('restored', 'succeeded', { result: { nodePort: 30123 } }) },
  });
  await h.context.loadApps();
  await settle();
  assert.equal(h.run('publishRequests.size'), 0);
  assert.equal(h.run("publishNodePorts.get('alpha').nodePort"), 30123);
  assert.match(h.context.renderBackendApp(app), /30123/);
  h.context.showPublishProgress('alpha');
  await settle();
  assert.equal(h.run('publishView.runId'), 'restored');
});

test('stale NodePort metadata cannot cross runs', async () => {
  const h = harness();
  let resolve;
  h.run("publishSummaries.set('alpha', { runId: 'old' })");
  h.context.handler = () => new Promise(done => { resolve = done; });
  const pending = h.context.loadPublishNodePort('alpha', 'old');
  h.run("publishSummaries.set('alpha', { runId: 'new' })");
  resolve(response({ status: { publishProgress: progress('old', 'succeeded', { result: { nodePort: 30123 } }) } }));
  await pending;
  assert.equal(h.run('publishNodePorts.size'), 0);
});

test('blockers and mismatched preview identity disable submission', async () => {
  for (const invalid of ['blocker', 'slug', 'mode']) {
    const h = harness();
    const data = preview();
    if (invalid === 'blocker') data.preview.blockers = ['Cannot publish'];
    if (invalid === 'slug') data.preview.app.slug = 'other';
    if (invalid === 'mode') data.preview.mode = 'manual';
    h.context.handler = url => response(url.includes('publish-preview') ? data : { status: {} });
    await h.context.buildNow('alpha');
    assert(h.get('deploySubmitBtn').disabled);
    await h.get('deployForm').fire('submit');
    assert(h.calls.every(call => !call.method));
  }
});

test('5xx or malformed 202 remains uncertain without automatic resubmission', async () => {
  for (const status of [500, 202]) {
    const h = harness();
    h.context.handler = (url, options) => options.method === 'POST' ? response({}, status) :
      response(url.includes('publish-preview') ? preview() : { status: {} });
    await h.context.buildNow('alpha');
    await h.get('deployForm').fire('submit');
    await settle();
    assert.equal(h.run("publishRequests.get('alpha').state"), 'uncertain');
    assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
  }
});

test('manual progress uses only server-provided steps; copy delegation keeps values as data', () => {
  const h = harness();
  h.context.renderPublishProgress(progress('manual', 'running', {
    mode: 'manual', steps: [{ id: 'queued', status: 'succeeded' }, { id: 'stop', status: 'running' }],
  }));
  assert.match(h.get('publishProgressBody').textContent, /已完成 1\/2/);
  assert(!h.get('publishProgressBody').textContent.includes(h.context.t('console.publishStep.clone')));
  const button = new Element('button');
  button.dataset.copyUrl = "https://example.invalid/'\"><svg onload=alert(1)>";
  let copied;
  h.context.copyUrl = (value, target) => { copied = value; assert.equal(target, button); };
  const listeners = h.context.document.handlers.click;
  listeners.forEach(listener => listener({ target: { closest: () => button } }));
  assert.equal(copied, button.dataset.copyUrl);
});

test('new bilingual keys match and backend copy attributes escape malicious strings', () => {
  const h = harness();
  const { zh, en } = h.context.dictForTest;
  const keys = Object.keys(zh).filter(key => key.startsWith('console.publish'));
  assert(keys.every(key => en[key]));
  const card = h.context.renderBackendApp({
    slug: 'alpha', kind: 'backend', title: 'App', activeDeploymentId: 1,
    siteUrl: 'javascript:alert(1)" onclick="bad()', runtimeConfig: {},
  });
  assert(!card.includes('href="javascript:'));
  assert(card.includes('&quot; onclick=&quot;'));
  assert(!card.includes('onclick="copyUrl'));
});

test('busy publish buttons remain clickable and delegated clicks open progress', async () => {
  const h = harness();
  h.run("publishSummaries.set('alpha', { runId: 'r1', status: 'running' })");
  h.context.handler = () => response({ status: { publishProgress: progress() } });
  const card = h.context.renderBackendApp({ slug: 'alpha', title: 'App', kind: 'backend', publishSummary: { status: 'running' } });
  assert(!/data-publish-(build|manual)="alpha" disabled/.test(card));
  const button = new Element('button');
  button.dataset.publishBuild = 'alpha';
  h.context.document.handlers.click.forEach(listener => listener({ target: { closest: () => button } }));
  await settle();
  assert(h.get('publishProgressModal').classList.contains('active'));
  assert(h.calls.every(call => !call.method));
});

test('legacy locks and locks from a deleted or recreated app cannot disable publishing', async () => {
  const saved = new Map([['deploypages.uncertainPublishes', JSON.stringify([
    ['legacy', { revision: 1, mode: 'build' }],
    ['alpha', { revision: 1, mode: 'build', appIdentity: 'deleted-identity' }],
  ])]]);
  const h = harness(saved);
  assert(!h.run("publishRequests.has('legacy')"));
  h.context.handler = () => response({ apps: [{ slug: 'alpha', appIdentity: 'identity-alpha', title: 'New app', kind: 'backend' }] });
  await h.context.loadApps();
  assert.equal(h.run('publishRequests.size'), 0);
  assert.equal(JSON.parse(saved.get('deploypages.uncertainPublishes')).length, 0);
});

test('unknown submission recovery only reads status and requires a fresh confirmation', async () => {
  const saved = new Map([['deploypages.uncertainPublishes', JSON.stringify([
    ['alpha', { revision: 1, mode: 'build', appIdentity: 'identity-alpha', baselineRunId: null }],
  ])]]);
  const h = harness(saved);
  h.context.handler = url => response(url.includes('publish-preview') ? preview() : { status: {} });
  await h.context.buildNow('alpha');
  await settle();
  assert.equal(h.get('reviewPublishAgainBtn').hidden, false);
  await h.get('reviewPublishAgainBtn').fire('click');
  assert.equal(h.run('publishRequests.size'), 0);
  assert(h.get('deployModal').classList.contains('active'));
  assert.equal(h.get('deploySubmitBtn').disabled, false);
  assert(h.calls.every(call => !call.method));
});

test('failed recovery queries retain the unknown submission lock', async () => {
  const h = harness(new Map([['deploypages.uncertainPublishes', JSON.stringify([
    ['alpha', { revision: 1, mode: 'build', appIdentity: 'identity-alpha' }],
  ])]]));
  h.context.handler = () => response({}, 503);
  h.context.showPublishProgress('alpha');
  await settle();
  await h.get('reviewPublishAgainBtn').fire('click');
  assert.equal(h.run("publishRequests.get('alpha').state"), 'uncertain');
  assert(h.calls.every(call => !call.method));
});

test('preview timeout provides an error and cannot submit', async () => {
  const h = harness();
  h.context.handler = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Error('aborted')));
  });
  const pending = h.context.buildNow('alpha');
  [...h.timers.values()].filter(timer => timer.ms === 12000).forEach(timer => timer.callback());
  await pending;
  assert.equal(h.get('deploySubmitBtn').disabled, true);
  assert.match(h.get('deployError').textContent, /无法获取/);
  await h.get('deployForm').fire('submit');
  assert(h.calls.every(call => !call.method));
});

test('switching project apps clears variables and ignores another app’s late response', async () => {
  const h = harness();
  let resolveAlpha;
  h.get('projectEnv').value = 'PREVIOUS=must-clear';
  h.context.handler = url => url.includes('/alpha/') ? new Promise(resolve => { resolveAlpha = resolve; }) :
    response({ config: { env: { B_ONLY: 'beta' } } });
  const alpha = h.context.showProjectModal('alpha');
  assert.equal(h.get('projectEnv').value, '');
  await h.context.showProjectModal('beta');
  assert.equal(h.get('projectEnv').value, 'B_ONLY=beta');
  resolveAlpha(response({ config: { env: { A_ONLY: 'alpha' } } }));
  await alpha;
  assert.equal(h.get('projectEnv').value, 'B_ONLY=beta');
});

test('environment read failures cannot be saved as empty configuration', async () => {
  const h = harness();
  h.context.handler = () => response({ config: { env: {}, envError: 'unavailable' } });
  await h.context.showProjectModal('alpha');
  await h.get('projectForm').fire('submit');
  assert.equal(h.run('projectReady'), false);
  assert(h.calls.every(call => !call.method));
  assert.match(h.get('projectError').textContent, /禁止保存/);
});

test('legacy environment requires explicit confirmation even when empty', async () => {
  const h = harness();
  h.context.handler = (url, options) => response(url === '/api/apps' ? { apps: [] } :
    options.method === 'PATCH' ? {} : { config: { env: {}, envNeedsConfirmation: true } });
  await h.context.showProjectModal('alpha');
  assert.equal(h.get('projectEnvConfirmationGroup').hidden, false);
  assert.equal(h.get('projectEnvConfirmation').checked, false);
  await h.get('projectForm').fire('submit');
  assert(h.calls.every(call => !call.method));
  h.get('projectEnvConfirmation').checked = true;
  await h.get('projectForm').fire('submit');
  const patch = h.calls.find(call => call.method === 'PATCH');
  assert.equal(JSON.parse(patch.body).envConfirmation, true);
  assert.deepEqual(JSON.parse(patch.body).env, {});
});
