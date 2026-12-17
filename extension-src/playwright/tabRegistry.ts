/**
 * Copyright (c) Microsoft Corporation.
 * Modified by Aside to manage explicit per-tab ownership and release.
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


import { OwnedTab, detachDebuggersOfPreviousServiceWorker } from './ownedTab.js';

import type { ChromeListeners } from './chromeListeners.js';
import type { ClientSession } from './clientSession.js';

export class TabRegistry {
  readonly ready = detachDebuggersOfPreviousServiceWorker();
  private _tabs = new Map<number, OwnedTab>();
  constructor(listeners: ChromeListeners) {
    listeners.add(chrome.tabs.onRemoved, tabId => { void this.release(tabId).catch(() => {}); });
    listeners.add(chrome.tabs.onUpdated, (tabId, changeInfo, tab) => {
      if (changeInfo.url !== undefined)
        this._tabs.get(tabId)?.didNavigate(tab);
    });
    listeners.add(chrome.debugger.onEvent, (source, method, params) => {
      this._tabs.get(source.tabId!)?.didReceiveDebuggerEvent(source, method, params);
    });
    listeners.add(chrome.debugger.onDetach, (source, reason) => {
      this._tabs.get(source.tabId!)?.didDetachDebugger(reason);
    });
  }

  ownedTab(tabId: number): OwnedTab | undefined {
    return this._tabs.get(tabId);
  }

  ownerOf(tabId: number): ClientSession | undefined {
    return this._tabs.get(tabId)?.session;
  }

  claim(tab: chrome.tabs.Tab, session: ClientSession, options: { announce: boolean } = { announce: true }): void {
    const tabId = tab.id!;
    const owner = this.ownerOf(tabId);
    if (owner === session)
      return;
    if (owner)
      throw new Error('This tab is already connected to another client');
    const ownedTab = new OwnedTab(tab, session, options.announce);
    this._tabs.set(tabId, ownedTab);
    ownedTab.announce(tab);
  }

  async release(tabId: number): Promise<void> {
    const tab = this._tabs.get(tabId);
    if (!tab)
      return;
    tab.session.tabDetached(tabId);
    await tab.dispose();
    if (this._tabs.get(tabId) === tab) this._tabs.delete(tabId);
  }
}
