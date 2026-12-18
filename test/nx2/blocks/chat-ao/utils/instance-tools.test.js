import { expect } from '@esm-bundle/chai';
import createInstanceTools from '../../../../../nx2/blocks/chat-ao/utils/instance-tools.js';

function setup() {
  const calls = [];
  const records = new Map();
  const context = { org: 'ssa-eds', site: 'azpoc-wknd' };
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
  const write = async (args) => {
    calls.push(args);
    return new Response(null, { status: 201 });
  };
  const api = {
    AEM_API: 'https://api.live.eds.adobecqms.net',
    source: {
      get: async () => new Response('<h1>Azure source</h1>', { headers: { etag: '"read-etag"' } }),
      save: write,
      create: write,
      delete: write,
      list: async () => ({ ok: true, items: [{ name: 'page' }], continuationToken: 'next' }),
    },
    aem: { publish: write, preview: write },
    versions: { create: write },
  };
  const options = {
    api,
    context,
    origin: 'https://da.live.eds.adobecqms.net',
    userId: 'user',
    getContext: () => context,
    getUserId: async () => 'user',
    storage,
  };
  const tools = createInstanceTools(options);
  const frame = (toolName = 'da_get_source', args = { path: '/page.html' }) => ({
    providerId: tools.providerId,
    generation: 0,
    callId: 'call-1',
    sourceDocument: tools.catalog[0].sourceDocument,
    toolName,
    arguments: { ...(toolName === 'da_update_source' && { etag: '"read-etag"' }), ...args },
  });
  return {
    tools, frame, calls, api, context, options,
  };
}

describe('Azure instance tools', () => {
  it('awaits the editor lease and authoritative readback before reporting a source write', async () => {
    const { tools, frame, calls, context } = setup();
    Object.assign(context, { view: 'canvas', path: 'page' });
    const steps = [];
    const onWrite = ({ detail }) => detail.register(async () => {
      expect(calls).to.have.length(0);
      steps.push('acquired');
      return {
        assertActive: () => {},
        complete: async () => {
          expect(calls).to.have.length(1);
          steps.push('refreshed');
        },
        settle: async () => steps.push('rendered'),
        release: () => steps.push('released'),
      };
    });
    document.addEventListener('nx-instance-source-write', onWrite);
    try {
      const result = await tools.handle(frame('da_update_source', { path: '/page.html', content: 'New' }), () => true);
      expect(result.result.isError).to.be.false;
      expect(steps).to.deep.equal(['acquired', 'refreshed', 'rendered', 'released']);
    } finally {
      document.removeEventListener('nx-instance-source-write', onWrite);
    }
  });

  it('fails closed in an editor without synchronization support or with unsaved edits', async () => {
    const { tools, frame, calls, context } = setup();
    Object.assign(context, { view: 'canvas', path: 'page' });
    const unsupported = await tools.handle(frame('da_update_source', { path: '/page.html', content: 'New' }), () => true);
    expect(unsupported.error.message).to.include('Reload the authoring editor');
    const onWrite = ({ detail }) => detail.register(() => { throw new Error('Save local edits first'); });
    document.addEventListener('nx-instance-source-write', onWrite);
    try {
      const blocked = await tools.handle({ ...frame('da_update_source', { path: '/page.html', content: 'New' }), callId: 'dirty' }, () => true);
      expect(blocked.error.message).to.include('Save local edits');
      expect(calls).to.have.length(0);
    } finally {
      document.removeEventListener('nx-instance-source-write', onWrite);
    }
  });

  it('reads back and releases the editor after an uncertain source write without retrying it', async () => {
    const { tools, frame, api } = setup();
    api.source.save = async () => { throw new Error('Connection lost'); };
    const steps = [];
    const onWrite = ({ detail }) => detail.register(() => ({
      assertActive: () => {},
      complete: async () => steps.push('readback'),
      release: () => steps.push('release'),
    }));
    document.addEventListener('nx-instance-source-write', onWrite);
    try {
      const result = await tools.handle(frame('da_update_source', { path: '/page.html', content: 'New' }), () => true);
      expect(result.error.message).to.include('Connection lost');
      expect(steps).to.deep.equal(['readback', 'release']);
    } finally {
      document.removeEventListener('nx-instance-source-write', onWrite);
    }
  });

  it('reads current-site content without write approval and preserves pagination', async () => {
    const { tools, frame } = setup();
    const read = await tools.handle(frame(), () => { throw new Error('Unexpected approval'); });
    expect(JSON.parse(read.result.content[0].text).content).to.equal('<h1>Azure source</h1>');
    expect(JSON.parse(read.result.content[0].text).etag).to.equal('"read-etag"');
    const list = await tools.handle({ ...frame('da_list_sources', {}), callId: 'list' });
    expect(JSON.parse(list.result.content[0].text).continuationToken).to.equal('next');
  });

  it('requires the read ETag and forwards it without changing its quotes', async () => {
    const { tools, frame, calls } = setup();
    const request = frame('da_update_source', { path: '/page.html', content: 'New' });
    const missing = { ...request, arguments: { path: '/page.html', content: 'New' } };
    expect((await tools.handle(missing, () => true)).error.message).to.include('Invalid');
    expect(calls).to.have.length(0);
    const result = await tools.handle({ ...request, callId: 'with-etag' }, () => true);
    expect(result.result.isError).to.be.false;
    expect(calls[0].etag).to.equal('"read-etag"');
  });

  it('rejects stale reads and storage-level update conflicts instead of retrying', async () => {
    const stale = setup();
    stale.api.source.get = async () => new Response('Changed', { headers: { etag: '"new-etag"' } });
    const first = await stale.tools.handle(stale.frame('da_update_source', {
      path: '/page.html', content: 'Old draft',
    }), () => true);
    expect(first.error.message).to.include('Read the source again');
    expect(stale.calls).to.have.length(0);
    const concurrent = setup();
    let writes = 0;
    concurrent.api.source.save = async () => {
      writes += 1;
      return new Response(null, { status: 412 });
    };
    const second = await concurrent.tools.handle(concurrent.frame('da_update_source', {
      path: '/page.html', content: 'Old draft',
    }), () => true);
    expect(second.error.message).to.include('Read the source again');
    expect(writes).to.equal(1);
  });

  it('reports a completed deletion separately from a stale editor and caches that outcome', async () => {
    const { tools, frame, calls, context, options } = setup();
    Object.assign(context, { view: 'canvas', path: 'page' });
    const steps = [];
    const onWrite = ({ detail }) => detail.register(() => ({
      assertActive() {},
      complete: async () => { throw new Error('The source no longer exists'); },
      settle: async () => steps.push('settled'),
      release: () => steps.push('released'),
    }));
    document.addEventListener('nx-instance-source-write', onWrite);
    try {
      const request = frame('da_delete_source');
      const result = await tools.handle(request, () => true);
      const outcome = JSON.parse(result.result.content[0].text);
      expect(outcome).to.include({ ok: true, status: 201, editorSynchronized: false });
      expect(outcome.synchronizationError).to.include('no longer exists');
      expect(steps).to.deep.equal(['settled', 'released']);
      const replay = createInstanceTools(options);
      expect(await replay.handle({ ...request, providerId: replay.providerId }, () => false))
        .to.deep.equal(result);
      expect(calls).to.have.length(1);
    } finally {
      document.removeEventListener('nx-instance-source-write', onWrite);
    }
  });

  it('retains the write error and settles the preview when authoritative readback also fails', async () => {
    const { tools, frame, api } = setup();
    api.source.save = async () => { throw new Error('Connection lost'); };
    const steps = [];
    const onWrite = ({ detail }) => detail.register(() => ({
      assertActive() {},
      complete: async () => { throw new Error('Readback unavailable'); },
      settle: async () => steps.push('settled'),
      release: () => steps.push('released'),
    }));
    document.addEventListener('nx-instance-source-write', onWrite);
    try {
      const result = await tools.handle(frame('da_update_source', {
        path: '/page.html', content: 'New',
      }), () => true);
      expect(result.error.message).to.include('Connection lost').and.include('Readback unavailable');
      expect(steps).to.deep.equal(['settled', 'released']);
    } finally {
      document.removeEventListener('nx-instance-source-write', onWrite);
    }
  });

  it('shows exact scope and never executes a declined write', async () => {
    const { tools, frame, calls } = setup();
    let approval;
    const result = await tools.handle(frame('da_update_source', { path: '/page.html', content: '<p>New</p>' }), (request) => {
      approval = request;
      return false;
    });
    expect(result.error.message).to.include('declined');
    expect(calls).to.have.length(0);
    expect(approval.arguments).to.include({ instance: 'https://da.live.eds.adobecqms.net', org: 'ssa-eds', site: 'azpoc-wknd' });
  });

  it('executes approved writes once and reports the actual Azure destination', async () => {
    const { tools, frame, calls, options } = setup();
    const request = frame('da_create_source', { path: '/new.html', content: '<p>New</p>' });
    const result = await tools.handle(request, () => true);
    const replay = createInstanceTools(options);
    const cached = await replay.handle({ ...request, providerId: replay.providerId }, () => { throw new Error('Duplicate approval'); });
    expect(cached).to.deep.equal(result);
    expect(calls).to.have.length(1);
    expect(calls[0]).to.include({ org: 'ssa-eds', site: 'azpoc-wknd', path: '/new.html' });
    expect(calls[0].requestContext.allowedOrigin).to.equal(options.api.AEM_API);
    expect(JSON.parse(result.result.content[0].text).editorUrl).to.equal('https://da.live.eds.adobecqms.net/edit#/ssa-eds/azpoc-wknd/new');
  });

  it('blocks path escapes, foreign sites, unknown tools and non-HTML writes', async () => {
    const { tools, frame, calls } = setup();
    const paths = ['../page.html', '/%2e%2e/page.html', '/%252e%252e/page.html', '//other/page.html', '/page.html?query', '/folder/'];
    for (const [index, path] of paths.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const result = await tools.handle({ ...frame('da_delete_source', { path }), callId: `bad-${index}` }, () => true);
      expect(result.error).to.exist;
    }
    expect((await tools.handle({ ...frame(), sourceDocument: 'https://da.live/#/other/site', callId: 'foreign' })).error).to.exist;
    expect((await tools.handle({ ...frame('commercial_write'), callId: 'unknown' })).error).to.exist;
    expect(calls).to.have.length(0);
  });

  it('cancels a write when the site or account changes while approval is pending', async () => {
    const { tools, frame, calls, context } = setup();
    const result = await tools.handle(frame('da_publish_content'), () => {
      context.site = 'different';
      return true;
    });
    expect(result.error).to.exist;
    expect(calls).to.have.length(0);
    const other = setup();
    other.options.getUserId = async () => 'replacement-user';
    const accountTools = createInstanceTools(other.options);
    const request = { ...other.frame('da_delete_source'), providerId: accountTools.providerId };
    expect((await accountTools.handle(request, () => true)).error.message).to.include('user changed');
    expect(other.calls).to.have.length(0);
  });

  it('does not write after an aborted turn or retry an uncertain write', async () => {
    const { tools, frame, calls } = setup();
    const controller = new AbortController();
    const result = await tools.handle(frame('da_publish_content'), () => {
      controller.abort();
      return true;
    }, () => true, controller.signal);
    expect(result.error).to.exist;
    expect(calls).to.have.length(0);
    const other = setup();
    other.api.source.create = async () => { throw new Error('Connection lost'); };
    const request = other.frame('da_create_source', { path: '/new.html', content: 'New' });
    await other.tools.handle(request, () => true);
    const reloaded = createInstanceTools(other.options);
    expect((await reloaded.handle({ ...request, providerId: reloaded.providerId }, () => true)).error.message).to.include('may have completed');
  });

  it('coalesces concurrent calls and rejects reused call IDs with different arguments', async () => {
    const { tools, frame, calls } = setup();
    const request = frame('da_create_source', { path: '/new.html', content: 'New' });
    const [first, duplicate, changed] = await Promise.all([
      tools.handle(request, () => true),
      tools.handle(request, () => { throw new Error('Duplicate approval'); }),
      tools.handle({ ...request, arguments: { path: '/other.html', content: 'New' } }, () => true),
    ]);
    expect(first).to.deep.equal(duplicate);
    expect(changed.error.message).to.include('arguments changed');
    expect(calls).to.have.length(1);
  });

  it('rejects results and subsequent writes when a read crosses a site change', async () => {
    const { tools, frame, context, api, calls } = setup();
    api.source.get = async () => {
      context.site = 'other';
      return new Response('<p>Old site</p>');
    };
    expect((await tools.handle(frame())).error).to.exist;
    const other = setup();
    other.api.source.get = async () => {
      other.context.site = 'other';
      return new Response('<p>Old site</p>');
    };
    expect((await other.tools.handle(
      other.frame('da_update_source', { path: '/page.html', content: 'New' }),
      () => true,
    )).error).to.exist;
    expect([...calls, ...other.calls]).to.have.length(0);
  });
});
