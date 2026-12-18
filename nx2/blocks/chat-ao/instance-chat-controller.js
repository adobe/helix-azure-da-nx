/* eslint-disable no-underscore-dangle */
import CoworkerChatController from './coworker-chat-controller.js';
import { getEWFlags } from '../../utils/ewFlags.js';
import * as api from '../../utils/api.js';
import createInstanceTools from './utils/instance-tools.js';
import { fetchSkills } from './utils/skills.js';

const INSTANCE_MANIFEST_ID = 'cx-coworker';

export default class InstanceChatController extends CoworkerChatController {
  async _ensureSocket() {
    if (typeof super._sessionInit !== 'function' || !api.supportsInstanceWriteGuards) {
      throw new Error('The instance chat update is incomplete or cached. Reload the page before trying again.');
    }
    return super._ensureSocket();
  }

  _getInstanceFlags() { return getEWFlags(this._context); }

  _loadInstanceUser() { return api.loadIms(); }

  async _fetchSkills() {
    const { manifestId } = await this._resolveManifest();
    return fetchSkills({ ...this._context, harness: 'instance', manifestId });
  }

  async _connectionInfo() {
    const info = await super._connectionInfo();
    this._authenticatedUser = info.authFrame['x-user-id'];
    return info;
  }

  async _resolveManifest() {
    const flags = await this._getInstanceFlags();
    const manifestId = flags['ew.coworkerManifest'] || INSTANCE_MANIFEST_ID;
    if (flags['ew.instanceTools'] !== 'true' || manifestId !== INSTANCE_MANIFEST_ID
      || flags['ew.altHarness']) {
      throw new Error('Instance chat requires ew.instanceTools and the supported cx-coworker manifest without an alternate harness.');
    }
    return { manifestId, debugMode: false };
  }

  async _sessionInit() {
    const context = this._context;
    const { org, site } = context ?? {};
    const { manifestId } = await this._resolveManifest();
    const { userId } = await this._loadInstanceUser();
    if (org !== this._context?.org || site !== this._context?.site
      || userId !== this._authenticatedUser) {
      throw new Error('The site or signed-in user changed while connecting. Start a new chat.');
    }
    if (new URL(api.AEM_API).protocol !== 'https:'
      || new URL(api.AEM_API).hostname === 'api.aem.live') {
      throw new Error('Configure this instance\'s Azure API before using instance chat.');
    }
    this._instanceTools ??= createInstanceTools({
      api,
      context,
      origin: window.location.origin,
      userId,
      getContext: () => this._context,
      getUserId: async () => (await this._loadInstanceUser()).userId,
    });
    return {
      type: 'SESSION_INIT',
      sessionSelection: this._episodeId ?? 'new',
      manifestId,
      debugMode: false,
      webmcpCapable: true,
      providerId: this._instanceTools.providerId,
      generation: 0,
      catalog: this._instanceTools.catalog,
    };
  }

  _clientContext(items) {
    return { ...super._clientContext(items), application: this._instanceTools.application };
  }

  _onPermissionRequest(event) {
    if (this._instanceConfirmation) {
      this._deferredPermissionRequest = event;
      return;
    }
    super._onPermissionRequest(event);
  }

  _handleServerEvent(event) {
    if (event.type !== 'CLIENT_TOOL_REQUEST') {
      super._handleServerEvent(event);
      return;
    }
    const ws = this._ws;
    const episodeId = this._episodeId;
    const operation = this._operation;
    this._instanceExecution ??= new AbortController();
    const execution = this._instanceExecution;
    const isActive = () => !this._destroyed && !this._interrupting
      && !execution.signal.aborted && this._instanceExecution === execution
      && this._operation === operation
      && this._episodeId === episodeId && ws === this._ws
      && ws?.readyState === WebSocket.OPEN;
    if (!this._instanceTools) return;
    this._instanceTools.handle(event, (request) => new Promise((resolve, reject) => {
      if (!isActive()) {
        resolve(false);
        return;
      }
      if (this._instanceConfirmation || this._pendingPermission) {
        reject(new Error('Another permission request is pending. Wait for it before requesting a write.'));
        return;
      }
      this._pendingPermission = {
        calls: [{
          toolCallId: request.callId, toolName: request.toolName, arguments: request.arguments,
        }],
        decisions: {},
      };
      this._instanceConfirmation = {
        callId: request.callId, resolve, ws, permission: this._pendingPermission,
      };
      this._update();
    }), isActive, execution.signal).then((completion) => {
      if (!completion || !isActive()) return;
      ws.send(JSON.stringify({
        type: 'CLIENT_TOOL_RESULT',
        callId: event.callId,
        providerId: event.providerId,
        generation: event.generation,
        ...completion,
      }));
    }).catch((error) => this._pushError(error));
  }

  async respondToPermission(toolCallId, approved) {
    const confirmation = this._instanceConfirmation;
    if (!confirmation || confirmation.callId !== toolCallId) {
      return super.respondToPermission(toolCallId, approved);
    }
    if (confirmation.ws !== this._ws || confirmation.ws?.readyState !== WebSocket.OPEN) {
      this._onSocketClose();
      return undefined;
    }
    this._instanceConfirmation = undefined;
    this._pendingPermission = undefined;
    const nativeRequest = this._deferredPermissionRequest;
    this._deferredPermissionRequest = undefined;
    if (nativeRequest) super._onPermissionRequest(nativeRequest);
    else this._update();
    confirmation.resolve(approved === true);
    return undefined;
  }

  _cancelInstanceOperations() {
    this._instanceExecution?.abort();
    this._instanceExecution = undefined;
    const confirmation = this._instanceConfirmation;
    if (confirmation && this._pendingPermission === confirmation.permission) {
      this._pendingPermission = undefined;
    }
    confirmation?.resolve(false);
    this._instanceConfirmation = undefined;
  }

  _onSocketClose() {
    this._cancelInstanceOperations();
    const nativeRequest = this._deferredPermissionRequest;
    this._deferredPermissionRequest = undefined;
    if (nativeRequest) super._onPermissionRequest(nativeRequest);
    else this._update();
  }

  _done() {
    this._cancelInstanceOperations();
    this._deferredPermissionRequest = undefined;
    super._done();
  }

  setContext(context) {
    if (this._context
      && (this._context.org !== context?.org || this._context.site !== context?.site)) {
      this._operation += 1;
      this._done();
      this._ws?.close();
      this._ws = null;
      this._instanceTools = undefined;
      this._episodeId = undefined;
      this._messages = [];
    }
    super.setContext(context);
  }

  async loadEpisodes() {
    // Commercial histories must not resume with a different provider or manifest.
    this._episodes = [];
    this._update();
  }

  async switchEpisode() {
    throw new Error('Instance chat requires a fresh episode; commercial history cannot be resumed.');
  }

  startNewEpisode() {
    if (this._blockedByActiveTurn) return;
    this._cancelInstanceOperations();
    this._instanceTools = undefined;
    super.startNewEpisode();
  }

  destroy() {
    this._cancelInstanceOperations();
    super.destroy();
  }
}
