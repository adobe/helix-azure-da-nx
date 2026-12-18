const PATH = { type: 'string', description: 'Document or folder path within the current site.' };
const CONTENT = { type: 'string', description: 'Complete HTML document source.' };

async function acquireEditorWrite(detail, context) {
  const callbacks = [];
  document.dispatchEvent(new CustomEvent('nx-instance-source-write', {
    detail: { ...detail, register: (callback) => callbacks.push(callback) },
  }));
  const currentPath = `/${(context.path || '').replace(/^\/+/, '')}`.replace(/\.html$/, '');
  if (['canvas', 'edit'].includes(context.view) && currentPath === detail.path.replace(/\.html$/, '')
    && !callbacks.length) {
    throw new Error('Reload the authoring editor to enable synchronized Coworker writes.');
  }
  const leases = [];
  try {
    for (const acquire of callbacks) {
      // eslint-disable-next-line no-await-in-loop
      leases.push(await acquire());
    }
    return {
      assertActive: () => leases.forEach((lease) => lease.assertActive()),
      complete: () => Promise.all(leases.map((lease) => lease.complete())),
      settle: () => Promise.all(leases.map((lease) => lease.settle?.())),
      release: () => leases.forEach((lease) => lease.release()),
    };
  } catch (error) {
    leases.forEach((lease) => lease.release());
    throw error;
  }
}

function hasControlCharacters(value) {
  return [...value].some((character) => character.charCodeAt(0) < 32);
}

function checkedPath(value) {
  if (typeof value !== 'string' || /[\\?#]/.test(value) || hasControlCharacters(value)) {
    throw new Error('Expected a site-relative path without a query or fragment.');
  }
  const path = value.startsWith('/') ? value : `/${value}`;
  if (path.startsWith('//')) throw new Error('Expected a site-relative path.');
  path.split('/').forEach((segment) => {
    const decoded = decodeURIComponent(segment);
    if (['.', '..'].includes(decoded) || /[/\\%?#]/.test(decoded) || hasControlCharacters(decoded)) {
      throw new Error('Path must remain within the current site.');
    }
  });
  return path;
}

const toolResult = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  isError: false,
});

async function signature(frame) {
  const bytes = new TextEncoder().encode(JSON.stringify([frame.toolName, frame.arguments]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export default function createInstanceTools({
  api, context, origin, userId, getContext, getUserId, storage = sessionStorage,
}) {
  const { org, site } = context;
  if (!userId || !/^[a-z0-9._-]+$/i.test(org) || !/^[a-z0-9._-]+$/i.test(site)
    || ['.', '..'].includes(org) || ['.', '..'].includes(site)
    || new URL(origin).origin !== origin || new URL(origin).protocol !== 'https:') {
    throw new Error('Select an instance site and sign in before using instance tools.');
  }
  const providerId = crypto.randomUUID();
  const sourceDocument = `${origin}/#/${org}/${site}`;
  const scope = { org, site };
  const pending = new Map();
  const response = async (promise) => {
    const result = await promise;
    if (result?.status === 412) {
      throw new Error('The document changed. Read the source again before requesting another write.');
    }
    if (!result?.ok) throw new Error(`Instance request failed (${result?.status || 'no response'}).`);
    return result;
  };
  const listVersions = async (args) => {
    const entries = await (await response(api.versions.list({ ...scope, path: args.path }))).json();
    const prefix = `/versionsource/${org}/${site}/`;
    return entries.map((entry) => {
      const versionId = entry.url?.startsWith(prefix)
        ? checkedPath(entry.url.slice(prefix.length)).slice(1)
        : entry.versionId || entry.version;
      return { ...entry, ...(versionId && { versionId }) };
    });
  };
  const definitions = [
    {
      name: 'da_list_sources',
      description: 'List files and folders',
      properties: { path: PATH, continuationToken: { type: 'string' } },
      required: [],
      readOnly: true,
      run: async (args) => {
        const result = await response(api.source.list({ ...scope, ...args }));
        return { items: result.items, continuationToken: result.continuationToken };
      },
    },
    {
      name: 'da_get_source',
      description: 'Read document source',
      readOnly: true,
      run: async (args) => {
        const result = await response(api.source.get({ ...scope, ...args }));
        return { content: await result.text(), etag: result.headers.get('etag') };
      },
    },
    {
      name: 'da_create_source',
      description: 'Create a new page; never replace an existing source',
      properties: { path: PATH, content: CONTENT },
      required: ['path', 'content'],
      run: (args, assertActive, requestContext) => response(api.source.create({
        ...scope, path: args.path, body: args.content, requestContext,
      })),
    },
    {
      name: 'da_update_source',
      description: 'Replace an existing document after reading it',
      properties: {
        path: PATH,
        content: CONTENT,
        etag: { type: 'string', description: 'Exact quoted ETag returned by da_get_source.' },
      },
      required: ['path', 'content', 'etag'],
      run: async (args, assertActive, requestContext) => {
        if (!/^"[^"\r\n]+"$/.test(args.etag)) {
          throw new Error('Read the source and supply its exact ETag before updating it.');
        }
        const current = await response(api.source.get({ ...scope, path: args.path }));
        if (current.headers.get('etag') !== args.etag) {
          throw new Error('The document changed. Read the source again before requesting another write.');
        }
        await assertActive();
        return response(api.source.save({
          ...scope, path: args.path, body: args.content, etag: args.etag, requestContext,
        }));
      },
    },
    {
      name: 'da_delete_source',
      description: 'Delete an HTML document, not a folder or site',
      run: (args, assertActive, requestContext) => response(api.source.delete({
        ...scope, ...args, requestContext,
      })),
    },
    {
      name: 'da_get_versions',
      description: 'Read document version history',
      readOnly: true,
      run: listVersions,
    },
    {
      name: 'da_get_version',
      description: 'Read a previous version of this document',
      properties: { path: PATH, versionId: { type: 'string' } },
      required: ['path', 'versionId'],
      readOnly: true,
      run: async (args) => {
        const versions = await listVersions(args);
        const version = versions.find((entry) => entry.versionId === args.versionId);
        if (!version) throw new Error('Version was not found in this document history.');
        return {
          content: await (await response(api.versions.get({
            ...scope, path: args.path, versionId: version.versionId,
          }))).text(),
        };
      },
    },
    {
      name: 'da_create_version',
      description: 'Save a version before changing a document',
      properties: { path: PATH, label: { type: 'string' } },
      run: (args, assertActive, requestContext) => response(api.versions.create({
        ...scope, path: args.path, comment: args.label, requestContext,
      })),
    },
    ...[
      ['da_preview_content', 'Preview a document', 'preview'],
      ['da_publish_content', 'Publish a document live', 'publish'],
      ['da_unpreview_content', 'Remove a document preview', 'unPreview'],
      ['da_unpublish_content', 'Unpublish a live document', 'unPublish'],
    ].map(([name, description, method]) => ({
      name,
      description,
      run: (args, assertActive, requestContext) => response(api.aem[method]({
        ...scope, path: args.path.replace(/\.html$/, ''), requestContext,
      })),
    })),
  ];
  const tools = new Map(definitions.map((tool) => [tool.name, tool]));
  const catalog = definitions.map((tool) => ({
    name: tool.name,
    description: `${tool.description} on ${origin}, site ${org}/${site}. `
      + 'Use these tools for the current site, not commercial da.live/AEM content tools. '
      + 'Report instance errors without falling back to commercial content tools.',
    inputSchema: {
      type: 'object',
      properties: tool.properties || { path: PATH },
      required: tool.required || ['path'],
      additionalProperties: false,
    },
    sourceDocument,
    isDangerous: !tool.readOnly,
  }));
  const keyPrefix = `da-coworker-call:${JSON.stringify([origin, org, site, userId])}:`;

  async function execute(frame, confirm, isActive, signal) {
    const tool = tools.get(frame.toolName);
    if (!tool || frame.sourceDocument !== sourceDocument || frame.generation !== 0) {
      return { error: { code: 'schema_changed', message: 'Instance tool catalog does not match this request.' } };
    }
    let editorWrite;
    try {
      const assertCurrent = () => {
        signal?.throwIfAborted();
        const current = getContext();
        if (!isActive() || current?.org !== org || current?.site !== site) {
          throw new Error('The request was cancelled or the active site changed. Start a new chat.');
        }
        editorWrite?.assertActive();
      };
      const assertActive = async () => {
        const activeUserId = await getUserId();
        assertCurrent();
        if (activeUserId !== userId) throw new Error('The signed-in user changed. Start a new chat.');
      };
      await assertActive();
      const schema = catalog.find((entry) => entry.name === frame.toolName).inputSchema;
      if (!frame.arguments || typeof frame.arguments !== 'object' || Array.isArray(frame.arguments)) {
        throw new Error('Invalid instance tool arguments.');
      }
      const args = { ...frame.arguments };
      if (Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key))
        || schema.required.some((key) => typeof args[key] !== 'string')
        || Object.values(args).some((value) => typeof value !== 'string')) {
        throw new Error('Invalid instance tool arguments.');
      }
      args.path = checkedPath(args.path ?? '/');
      if (args.versionId) args.versionId = checkedPath(args.versionId).slice(1);
      if (!tool.readOnly && !args.path.endsWith('.html')) {
        throw new Error('Instance write tools require an HTML document path.');
      }
      if (tool.readOnly) {
        const result = await tool.run(args);
        await assertActive();
        return { result: toolResult(result) };
      }

      const key = `${keyPrefix}${frame.callId}`;
      const fingerprint = await signature(frame);
      const previous = JSON.parse(storage.getItem(key) || 'null');
      if (previous) {
        if (previous.signature !== fingerprint) throw new Error('Replayed call arguments changed.');
        if (previous.state === 'complete') return previous.completion;
        throw new Error('A previous write may have completed. Read the document before another write.');
      }
      if (!await confirm({ ...frame, arguments: { instance: origin, org, site, ...args } })) {
        return { error: { code: 'tool_error', message: 'The user declined this write. Nothing was changed.' } };
      }
      await assertActive();
      if (['da_create_source', 'da_update_source', 'da_delete_source'].includes(tool.name)) {
        editorWrite = await acquireEditorWrite({ ...scope, path: args.path }, getContext());
        await assertActive();
      }
      // An uncertain write after disconnect/reload must not run twice.
      storage.setItem(key, JSON.stringify({ signature: fingerprint, state: 'executing' }));
      let result;
      let writeError;
      const synchronizationErrors = [];
      try {
        result = await tool.run(args, assertActive, {
          userId, signal, assertActive: assertCurrent, allowedOrigin: new URL(api.AEM_API).origin,
        });
      } catch (error) {
        writeError = error;
      }
      // Even a lost response may have saved successfully. Read back; never retry the write.
      try {
        await editorWrite?.complete();
      } catch (error) {
        synchronizationErrors.push(error.message);
      }
      try {
        await editorWrite?.settle();
      } catch (error) {
        synchronizationErrors.push(error.message);
      }
      if (writeError) {
        throw new Error([writeError.message, ...synchronizationErrors].join(' '));
      }
      const completion = {
        result: toolResult({
          ok: true,
          status: result.status,
          instance: origin,
          org,
          site,
          path: args.path,
          ...(synchronizationErrors.length && {
            editorSynchronized: false,
            synchronizationError: synchronizationErrors.join(' '),
            message: 'The source operation succeeded. Reopen the editor before editing; do not repeat the write.',
          }),
          editorUrl: `${origin}/edit#/${org}/${site}${args.path.replace(/\.html$/, '')}`,
        }),
      };
      storage.setItem(key, JSON.stringify({ signature: fingerprint, state: 'complete', completion }));
      return completion;
    } catch (error) {
      return { error: { code: 'tool_error', message: error.message.slice(0, 4096) } };
    } finally {
      editorWrite?.release();
    }
  }

  return {
    providerId,
    catalog,
    application: {
      id: new URL(origin).hostname,
      name: 'Azure DA authoring',
      description: `Active instance ${origin}, organization ${org}, site ${site}. `
        + `Use session-local content tools from provider ${providerId}. `
        + 'Commercial da.live content tools target a different destination.',
    },
    handle(frame, confirm, isActive = () => true, signal = null) {
      if (frame.providerId !== providerId || typeof frame.callId !== 'string'
        || !frame.callId || frame.callId.length > 256) return Promise.resolve(null);
      const request = JSON.stringify([
        frame.sourceDocument, frame.generation, frame.toolName, frame.arguments,
      ]);
      if (pending.has(frame.callId)) {
        const previous = pending.get(frame.callId);
        return previous.request === request ? previous.completion : Promise.resolve({
          error: { code: 'schema_changed', message: 'Replayed call arguments changed.' },
        });
      }
      const completion = execute(frame, confirm, isActive, signal);
      pending.set(frame.callId, { request, completion });
      return completion;
    },
  };
}
