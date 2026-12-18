import { createPublicKey } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

// Chrome derives the unpacked extension's stable ID from this public SPKI.
const publicKey = createPublicKey(`-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvJu+6TAcmmHC+Xc3jp9l
bkIuKo4t6naeCMLry2UZxm8Wxouu6pkCxN2hlxr963GvDLryxLLQ7jo+jHPMcqEE
S8s8ysImSZ6PvCTXPEvc7HEMC7KYG09GF/1TOLiJ7Gmp4kfSbWvFcL8gHtmGNWJR
5EAYGdrutInnMdTyubNdfNybwSAOPWmMJAy1wQfveNA67rNIDVrnsfjZ9ZzsI+7y
3rI1UFoXy2Y3R6GHZ29i0gUmyNYsdht18STJXjxoH6RjQjVniPZ2LjxmxFEaEC0W
IdukuCxyq6eMc/pa/MW5QQndGp9SWfUzW6HXmh1W8msWWXRUUxZfoaECDnQ/vQH5
kQIDAQAB
-----END PUBLIC KEY-----
`)
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
copyFileSync(
  new URL('../extension-src/playwright/LICENSE', import.meta.url),
  new URL('../extension/playwright/LICENSE', import.meta.url),
)
copyFileSync(
  new URL('../dist/frames.js', import.meta.url),
  new URL('../extension/playwright/frames.js', import.meta.url),
)
const icons = Object.fromEntries([16, 20, 24, 32, 48, 128].map((size) => [size, `icons/aside-${size}.png`]))
const manifest = {
  manifest_version: 3,
  name: 'Aside',
  version: version.split('-')[0],
  ...(version.includes('-') ? { version_name: version.replace('-', ' ') } : {}),
  icons,
  description:
    'Let local agents organize tasks and work in your Chrome tabs. Stop or revoke access at any time.',
  minimum_chrome_version: '125',
  incognito: 'spanning',
  key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  permissions: [
    'nativeMessaging',
    'tabs',
    'tabGroups',
    'debugger',
    'webNavigation',
    'storage',
    'scripting',
    'alarms',
  ],
  host_permissions: ['http://*/*', 'https://*/*'],
  background: { service_worker: 'worker.js', type: 'module' },
  action: { default_title: 'Aside tasks and access', default_popup: 'popup.html', default_icon: icons },
}
writeFileSync(
  new URL('../extension/manifest.json', import.meta.url),
  JSON.stringify(manifest, null, 2) + '\n',
)
