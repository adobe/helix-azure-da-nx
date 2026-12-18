import { expect } from '@esm-bundle/chai';
import sinon from 'sinon';
import BaseChatController from '../../../../nx2/blocks/chat-ao/base-chat-controller.js';
import InstanceChatController from '../../../../nx2/blocks/chat-ao/instance-chat-controller.js';
import CoworkerChatController from '../../../../nx2/blocks/chat-ao/coworker-chat-controller.js';
import { AO_EVENT, AO_FRAME } from '../../../../nx2/blocks/chat-ao/ao-constants.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe('instance chat registration', () => {
  let original;
  let controller;
  let created;
  let clock;
  beforeEach(() => {
    original = window.WebSocket;
    created = deferred();
    window.WebSocket = class extends EventTarget {
      static OPEN = 1;

      constructor() {
        super();
        this.readyState = 0;
        this.frames = [];
        created.resolve(this);
      }

      send(raw) { this.frames.push(JSON.parse(raw)); }

      open() {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }

      receive(frame) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
      }

      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }
    };
    controller = new BaseChatController({ onUpdate() {} });
    controller._connectionInfo = async () => ({ authFrame: { type: 'AUTH' }, wsBase: 'wss://ao.example' });
    controller._sessionInit = async () => ({ type: 'SESSION_INIT', providerId: 'instance', catalog: [] });
  });
  afterEach(() => {
    controller.destroy();
    clock?.restore();
    clock = undefined;
    window.WebSocket = original;
  });

  it('waits for catalog registration before sending input or attaching', async () => {
    const connecting = controller._ensureSocket();
    const socket = await created.promise;
    socket.open();
    expect(socket.frames.map((frame) => frame.type)).to.deep.equal(['AUTH', 'SESSION_INIT']);
    let attached = false;
    const attach = controller._attach().then(() => { attached = true; });
    await Promise.resolve();
    expect(attached).to.equal(false);
    socket.receive({ type: 'SESSION_READY', episode_id: 'instance-episode' });
    await Promise.all([connecting, attach]);
    expect(socket.frames.at(-1).type).to.equal('ATTACH');
  });

  it('rejects an unsupported catalog without reconnecting or falling back', async () => {
    let recovered = false;
    controller._recoverFromClose = () => { recovered = true; };
    const connecting = controller._ensureSocket().catch((error) => error);
    const socket = await created.promise;
    socket.open();
    socket.receive({ type: 'ERROR', message: 'Client tools unavailable' });
    expect((await connecting).message).to.equal('Client tools unavailable');
    expect(recovered).to.equal(false);
    expect(socket.readyState).to.equal(3);
  });

  it('times out instead of sending input without registration', async () => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const connecting = controller._ensureSocket().catch((error) => error);
    const socket = await created.promise;
    socket.open();
    await clock.tickAsync(30000);
    expect((await connecting).message).to.include('did not become ready');
  });

  it('preserves the legacy connection path without a catalog', async () => {
    controller = new CoworkerChatController({ onUpdate() {} });
    controller._connectionInfo = async () => ({ authFrame: { type: 'AUTH' }, wsBase: 'wss://ao.example' });
    const connecting = controller._ensureSocket();
    const socket = await created.promise;
    socket.open();
    await connecting;
    expect(socket.frames).to.deep.equal([{ type: 'AUTH' }]);
  });
});

describe('instance and native permission coordination', () => {
  let controller;
  let frames;
  let completed;
  const nativeRequest = {
    type: AO_EVENT.PERMISSION_REQUEST,
    data: { turn_id: 'turn', pending_calls: [{ id: 'native', name: 'native-tool', arguments: {} }] },
  };
  const instanceRequest = {
    type: 'CLIENT_TOOL_REQUEST', callId: 'instance', toolName: 'da_create_source', arguments: {},
  };

  beforeEach(() => {
    frames = [];
    completed = deferred();
    controller = new InstanceChatController({ onUpdate() {} });
    controller._ws = {
      readyState: WebSocket.OPEN,
      send(raw) {
        const frame = JSON.parse(raw);
        frames.push(frame);
        if (frame.type === 'CLIENT_TOOL_RESULT') completed.resolve(frame);
      },
    };
    controller._episodeId = 'episode';
    controller._ensureSocket = async () => { controller._ws.readyState = WebSocket.OPEN; };
    controller._instanceTools = {
      async handle(event, confirm) {
        try {
          return { result: { approved: await confirm(event) } };
        } catch (error) {
          return { error: { message: error.message } };
        }
      },
    };
  });

  afterEach(() => {
    controller._ws = null;
    controller.destroy();
  });

  it('preserves a native prompt on disconnect and resumes its answer', async () => {
    controller._handleServerEvent(nativeRequest);
    const permission = controller._pendingPermission;
    controller._ws.readyState = WebSocket.CLOSED;
    controller._onSocketClose();
    expect(controller._pendingPermission).to.equal(permission);
    await controller.respondToPermission('native', true);
    expect(frames[0].type).to.equal(AO_FRAME.RESUME);
    expect(frames[0].data.decisions.native.approved).to.be.true;
  });

  it('defers a native prompt until the visible instance confirmation is answered', async () => {
    controller._handleServerEvent(instanceRequest);
    controller._handleServerEvent(nativeRequest);
    expect(controller._pendingPermission.calls[0].toolCallId).to.equal('instance');
    await controller.respondToPermission('instance', true);
    expect(controller._pendingPermission.calls[0].toolCallId).to.equal('native');
    await controller.respondToPermission('native', false);
    expect((await completed.promise).result.approved).to.be.true;
    const response = frames.find((frame) => frame.type === AO_FRAME.PERMISSION_RESPONSE);
    expect(response.decisions.native.approved).to.be.false;
  });

  it('reports a busy prompt without claiming a user rejection or replacing native approval', async () => {
    controller._handleServerEvent(nativeRequest);
    controller._handleServerEvent(instanceRequest);
    const response = await completed.promise;
    expect(response.error.message).to.include('Another permission request');
    expect(response.error.message).not.to.include('declined');
    expect(controller._pendingPermission.calls[0].toolCallId).to.equal('native');
  });

  it('restores a queued native prompt when the instance confirmation disconnects', () => {
    controller._handleServerEvent(instanceRequest);
    controller._handleServerEvent(nativeRequest);
    controller._onSocketClose();
    expect(controller._instanceConfirmation).to.be.undefined;
    expect(controller._pendingPermission.calls[0].toolCallId).to.equal('native');
  });
});

describe('instance chat isolation', () => {
  it('refuses to connect through a cached runtime without registration hooks', async () => {
    const hook = sinon.stub(BaseChatController.prototype, '_sessionInit').value(undefined);
    try {
      const controller = new InstanceChatController({ onUpdate() {} });
      controller._connectionInfo = async () => { throw new Error('Must not authenticate'); };
      const error = await controller._ensureSocket().catch((result) => result);
      expect(error.message).to.include('incomplete or cached');
      expect(controller._ws).to.equal(undefined);
    } finally {
      hook.restore();
    }
  });

  it('uses the supported client-tool manifest only with explicit instance opt-in', async () => {
    const controller = new InstanceChatController({ onUpdate() {} });
    for (const flags of [{}, {
      'ew.instanceTools': 'true', 'ew.coworkerManifest': 'experience-workspace',
    }, {
      'ew.instanceTools': 'true', 'ew.coworkerManifest': 'azure-instance-only',
    }, {
      'ew.instanceTools': 'true', 'ew.altHarness': 'alternate',
    }]) {
      controller._getInstanceFlags = async () => flags;
      // eslint-disable-next-line no-await-in-loop
      const error = await controller._resolveManifest().catch((result) => result);
      expect(error).to.be.instanceOf(Error);
    }
    for (const flags of [{ 'ew.instanceTools': 'true' }, {
      'ew.instanceTools': 'true', 'ew.coworkerManifest': 'cx-coworker',
    }]) {
      controller._getInstanceFlags = async () => flags;
      // eslint-disable-next-line no-await-in-loop
      expect(await controller._resolveManifest()).to.deep.equal({ manifestId: 'cx-coworker', debugMode: false });
    }
  });

  it('cancels pending writes on server abort, disconnect, site switch and destruction', () => {
    ['abort', 'disconnect', 'site', 'destroy'].forEach((event) => {
      const controller = new InstanceChatController({ onUpdate() {} });
      controller.setContext({ org: 'ssa-eds', site: 'azpoc-wknd' });
      let decision;
      const execution = new AbortController();
      controller._instanceExecution = execution;
      controller._instanceConfirmation = { resolve: (value) => { decision = value; } };
      if (event === 'abort') controller._handleServerEvent({ type: 'turn_aborted' });
      if (event === 'disconnect') controller._onSocketClose();
      if (event === 'site') controller.setContext({ org: 'ssa-eds', site: 'different' });
      if (event === 'destroy') controller.destroy();
      expect(execution.signal.aborted).to.equal(true);
      expect(decision).to.equal(false);
    });
  });

  it('rejects site or account changes during catalog initialization', async () => {
    const controller = new InstanceChatController({ onUpdate() {} });
    controller.setContext({ org: 'ssa-eds', site: 'azpoc-wknd' });
    controller._authenticatedUser = 'original-user';
    controller._resolveManifest = async () => ({ manifestId: 'azure-instance-only' });
    controller._loadInstanceUser = async () => ({ userId: 'replacement-user' });
    const account = await controller._sessionInit().catch((error) => error);
    expect(account.message).to.include('user changed');
    controller._loadInstanceUser = async () => {
      controller.setContext({ org: 'ssa-eds', site: 'other' });
      return { userId: 'original-user' };
    };
    const site = await controller._sessionInit().catch((error) => error);
    expect(site.message).to.include('site or signed-in user changed');
    expect(controller._instanceTools).to.equal(undefined);
  });

  it('does not send a stopped turn after its asynchronous connection finishes', async () => {
    const controller = new BaseChatController({ onUpdate() {} });
    const connected = deferred();
    const frames = [];
    controller._ensureSocket = () => connected.promise;
    controller._resolveManifest = async () => ({ manifestId: 'instance' });
    controller._ws = {
      readyState: WebSocket.OPEN,
      send: (frame) => frames.push(JSON.parse(frame)),
    };
    const sending = controller.sendMessage('Create a page');
    controller.stop();
    connected.resolve();
    await sending;
    expect(frames.map((frame) => frame.type)).to.deep.equal(['INTERRUPT']);
  });

  it('does not auto-resume a commercial episode on the instance', async () => {
    const controller = new InstanceChatController({ onUpdate() {} });
    controller._fetchEpisodes = () => {
      throw new Error('Commercial history must not be resumed');
    };
    await controller.loadEpisodes();
    expect(controller._episodeId).to.equal(undefined);
  });
});
