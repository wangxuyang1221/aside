import { createPublicKey } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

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
const manifest = {
  manifest_version: 3,
  name: 'Aside',
  version,
  description: 'Share one background tab with a local agent and take it back at any time.',
  key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  permissions: ['nativeMessaging', 'tabs', 'tabGroups', 'debugger', 'webNavigation'],
  background: { service_worker: 'worker.js' },
  action: { default_title: 'Share this page with Aside once' },
}
writeFileSync(new URL('../extension/manifest.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n')
