/**
 * Copyright (c) Microsoft Corporation.
 * Modified by Aside to fence pending attachment and recover its own debugger sessions.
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


import type { ClientSession } from './clientSession.js';

const NON_DEBUGGABLE_SCHEMES = ['chrome:', 'edge:', 'devtools:'];

export function isDebuggableUrl(url: string | undefined): boolean {
  return !NON_DEBUGGABLE_SCHEMES.some(scheme => url?.startsWith(scheme));
}

export class OwnedTab {
  readonly tabId: number;
  readonly session: ClientSession;
  private _announced: boolean;
  private _attached = false;
  private _disposed = false;
  private _attaching?: Promise<void>;
  private _disposing?: Promise<void>;

  constructor(tab: chrome.tabs.Tab, session: ClientSession, announce: boolean) {
    this.tabId = tab.id!;
    this.session = session;
    this._announced = !announce;
  }

  async attach(requiredVersion: string): Promise<void> {
    if (this._disposed) throw new Error('STALE');
    await (this._attaching ??= this._attach(requiredVersion));
    if (this._disposed) throw new Error('STALE');
  }

  private async _attach(requiredVersion: string): Promise<void> {
    const target = (await chrome.debugger.getTargets()).find(t => t.tabId === this.tabId && t.type === 'page');
    if (this._disposed) throw new Error('STALE');
    if (!target) throw new Error('TARGET_CLOSED');
    await chrome.storage.session.set({ ['debug/' + this.tabId]: target.id });
    if (this._disposed) throw new Error('STALE');
    await chrome.debugger.attach({ tabId: this.tabId }, requiredVersion).catch((error: unknown) => {
      const busy = error instanceof Error && /another debugger|already attached|already being debugged/i.test(error.message);
      throw new Error(busy ? 'DEBUGGER_BUSY' : 'ATTACH_FAILED');
    });
    if (this._disposed) this._attached = true; // A pending dispose must detach this late reply.
    else this._setAttached(true);
  }

  async sendCommand(cdpSessionId: string | undefined, method: string, params?: { [key: string]: unknown }): Promise<unknown> {
    if (this._disposed || !this._attached) throw new Error('DETACHED');
    const target = cdpSessionId ? { tabId: this.tabId, sessionId: cdpSessionId } : { tabId: this.tabId };
    return await chrome.debugger.sendCommand(target, method, params);
  }

  dispose(): Promise<void> {
    this._disposed = true;
    return this._disposing ??= this._dispose();
  }

  private async _dispose(): Promise<void> {
    await this._attaching?.catch(() => {});
    if (this._attached) {
      this._setAttached(false);
      await this._detachDebugger();
    }
    await chrome.storage.session.remove('debug/' + this.tabId);
  }

  didNavigate(tab: chrome.tabs.Tab): void {
    // Chrome resets the badge of a tab on navigation.
    if (this._attached)
      showBadge(this.tabId, true);
    this.announce(tab);
  }

  didReceiveDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (this._attached)
      this.session.cdpEvent(source, method, params);
  }

  didDetachDebugger(reason: string): void {
    if (!this._attached) return;
    this._setAttached(false);
    this.session.tabDetached(this.tabId);
    this.session.onDebuggerDetached?.(this.tabId, reason);
  }

  // The debugger is attached to each tab that is announced to the client.
  announce(tab: chrome.tabs.Tab): void {
    if (this._announced || !isDebuggableUrl(tab.url))
      return;
    this._announced = true;
    this.session.tabClaimed(tab);
  }

  private _setAttached(attached: boolean): void {
    this._attached = attached;
    // A detached tab is announced again when the client can attach to it.
    if (!attached)
      this._announced = false;
    showBadge(this.tabId, attached);
  }

  private async _detachDebugger(): Promise<void> {
    const target = {tabId: this.tabId};
    await chrome.debugger.detach(target).catch(async () => {
      const stillOwned = await chrome.debugger.sendCommand(target, 'Target.getTargetInfo').then(() => true, () => false);
      if (stillOwned) throw new Error('DETACH_FAILED');
    });
  }
}

// A new service worker has no clients, so the debuggers that the previous one left attached have no owner.
export async function detachDebuggersOfPreviousServiceWorker(): Promise<void> {
  const records = await chrome.storage.session.get(null);
  for (const [key, id] of Object.entries(records)) {
    if (!key.startsWith('debug/')) continue;
    const tabId = Number(key.slice(6));
    const info = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo').catch(() => null) as { targetInfo: {targetId: string} } | null;
    if (info?.targetInfo.targetId === id) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
        continue;
      }
      showBadge(tabId, false);
    }
    await chrome.storage.session.remove(key);
  }
}

function showBadge(tabId: number, attached: boolean): void {
  const updates = attached ? [
    chrome.action.setBadgeText({ tabId, text: '✓' }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4CAF50' }),
    chrome.action.setTitle({ tabId, title: 'Connected to Playwright client' }),
  ] : [
    chrome.action.setBadgeText({ tabId, text: '' }),
    chrome.action.setTitle({ tabId, title: '' }),
  ];
  // The tab can be closed already.
  void Promise.all(updates).catch(() => {});
}
