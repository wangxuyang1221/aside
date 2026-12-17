/**
 * Copyright (c) Microsoft Corporation.
 * Modified by Aside to bind and authorize one page per client.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */


import { checkCdpMethod } from './cdpPolicy.js';

import type { ClientChannel } from './channel.js';
import type { OwnedTab } from './ownedTab.js';
import type { TabRegistry } from './tabRegistry.js';
import type { SessionOptions } from './types.js';

type CDPCommand = {
  id: number;
  method: string;
  params?: any;
  sessionId?: string;
  action?: string;
};

type Target = {
  tab: OwnedTab;
  sessionId: string;
  targetInfo: { targetId: string };
  // Sessions of the workers and the frames of the tab. Chrome gives their ids.
  children: Map<string, string>;
};

// One connected client. The client sends CDP commands and gets CDP events, as if it is connected to a browser
// that has only the tabs of this client. Each attached tab is a target with a session.
// This class is the only one that sends the commands of a client to Chrome, for all protocol versions.
export class ClientSession {
  readonly options: SessionOptions;
  private _channel: ClientChannel;
  private _registry: TabRegistry;
  private _attachableTabIds = new Set<number>();
  private _targets = new Map<number, Target>();
  private _autoAttach = false;
  private _lastSessionId = 0;
  private _didInitialize!: () => void;
  // The client gets no response before its first tabs are known.
  private _initialized = new Promise<void>(resolve => this._didInitialize = resolve);

  // True when the tabs of the session close with it.
  closesTabs = false;

  onClose?: () => void;
  onDebuggerDetached?: (tabId: number, reason: string) => void;
  onRootCommand?: (command: CDPCommand, tab: OwnedTab) => Promise<unknown> | undefined;

  constructor(channel: ClientChannel, registry: TabRegistry, options: SessionOptions,
    private readonly authorize: (command: CDPCommand) => void) {
    this.options = options;
    this._channel = channel;
    this._registry = registry;
    this._channel.onMessage = message => void this._handleMessage(message);
    this._channel.onClose = () => this.onClose?.();
  }

  close(reason: string): void {
    this._channel.close(reason);
  }

  didInitialize(): void {
    this._didInitialize();
  }

  tabClaimed(tab: chrome.tabs.Tab): void {
    this._attachableTabIds.add(tab.id!);
    if (this._autoAttach)
      void this._attach(tab.id!).catch(() => {});
  }

  // The client lost the tab, the tab closed, or Chrome detached the debugger.
  tabDetached(tabId: number): void {
    this._attachableTabIds.delete(tabId);
    const target = this._targets.get(tabId);
    if (!target)
      return;
    this._targets.delete(tabId);
    this._channel.send({
      method: 'Target.detachedFromTarget',
      params: { sessionId: target.sessionId, targetId: target.targetInfo.targetId },
    });
  }

  cdpEvent(source: chrome.debugger.DebuggerSession, method: string, params?: any): void {
    const target = this._targets.get(source.tabId!);
    if (!target)
      return;
    const parent = source.sessionId ?? target.sessionId;
    if (parent !== target.sessionId && !target.children.has(parent))
      return;
    if (method === 'Target.attachedToTarget') {
      if (!['iframe', 'worker'].includes(params.targetInfo?.type) || !params.sessionId || target.children.has(params.sessionId))
        return;
      target.children.set(params.sessionId, parent);
    } else if (method === 'Target.detachedFromTarget') {
      if (target.children.get(params.sessionId) !== parent)
        return;
      const detached = new Set<string>([params.sessionId]);
      for (const [id, ancestor] of target.children) {
        if (detached.has(ancestor))
          detached.add(id);
      }
      for (const id of detached)
        target.children.delete(id);
    }
    this._channel.send({ sessionId: source.sessionId ?? target.sessionId, method, params });
  }

  private async _handleMessage(command: CDPCommand): Promise<void> {
    const { id, sessionId } = command;
    try {
      await this._initialized;
      this.authorize(command);
      const result = await this._handleCommand(command);
      this._channel.send({ id, sessionId, result: result ?? {} });
    } catch (error: any) {
      this._channel.send({ id, sessionId, error: cdpError(error) });
    }
  }

  private async _handleCommand(command: CDPCommand): Promise<unknown> {
    const { method, params, sessionId } = command;
    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' };
      case 'Browser.setDownloadBehavior':
        return {};
      case 'Target.setAutoAttach':
        if (sessionId)
          break;
        this._autoAttach = true;
        await Promise.all([...this._attachableTabIds].map(tabId => this._attach(tabId)));
        return {};
      case 'Target.getTargetInfo':
        // Playwright sends this command after Target.setAutoAttach, when the client can have no attached tab.
        if (sessionId)
          break;
        return {};
      case 'Target.createTarget':
      case 'Target.closeTarget':
        throw new Error('DENIED');
      case 'Page.bringToFront':
      case 'Target.activateTarget':
        if (this.options.background)
          return {};
        break;
    }
    checkCdpMethod(method);
    const target = this._targetForSession(method, sessionId);
    if (target.sessionId === sessionId) {
      const handled = this.onRootCommand?.(command, target.tab);
      if (handled)
        return await handled;
    }
    return await target.tab.sendCommand(target.sessionId === sessionId ? undefined : sessionId, method, params);
  }

  // A command with no session is for the browser. Chrome needs a tab for each command, and the result does not depend on the tab.
  private _targetForSession(method: string, sessionId: string | undefined): Target {
    if (!sessionId) {
      const [target] = this._targets.values();
      if (!target)
        throw new Error(`No attached tab to forward browser-level command: ${method}`);
      return target;
    }
    const target = this._findTarget(target => target.sessionId === sessionId || target.children.has(sessionId));
    if (!target)
      throw new Error(`No tab found for sessionId: ${sessionId}`);
    return target;
  }

  private async _attach(tabId: number): Promise<Target> {
    const existing = this._targets.get(tabId);
    if (existing)
      return existing;
    const tab = this._registry.ownedTab(tabId);
    if (tab?.session !== this)
      throw new Error(`Tab ${tabId} is not owned by this client`);
    await tab.attach('1.3');
    const { targetInfo } = await tab.sendCommand(undefined, 'Target.getTargetInfo') as { targetInfo: { targetId: string } };
    // The client can lose the tab during the attach. It then gets no target, because no detach event follows.
    if (this._registry.ownedTab(tabId) !== tab)
      throw new Error(`Tab ${tabId} is not owned by this client`);
    const target: Target = { tab, sessionId: `pw-tab-${++this._lastSessionId}`, targetInfo, children: new Map() };
    this._targets.set(tabId, target);
    this._channel.send({
      method: 'Target.attachedToTarget',
      // `tabId` is not in CDP. It is the id of the tab in the chrome.tabs API.
      params: { sessionId: target.sessionId, targetInfo: { ...targetInfo, attached: true, tabId }, waitingForDebugger: false },
    });
    return target;
  }

  private _findTarget(predicate: (target: Target) => boolean): Target | undefined {
    return [...this._targets.values()].find(predicate);
  }
}

// chrome.debugger gives the CDP error as JSON in the message.
function cdpError(error: Error): { code?: number, message: string } {
  try {
    const { code, message } = JSON.parse(error.message);
    if (typeof message === 'string')
      return { code, message };
  } catch {
  }
  return { message: error.message };
}
