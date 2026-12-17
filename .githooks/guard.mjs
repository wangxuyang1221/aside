import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Never echo input, scanner diagnostics, environment variables, or remote URLs.
function stop(message) {
  console.error('Aside Git guard: ' + message)
  process.exit(1)
}

function git(args, input) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    input, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error || result.status !== 0)
    stop('Could not read Git data safely. Check the repository and object sizes.')
  return result.stdout
}

// A path can follow punctuation or prose. Avoid matching a URL's /users route.
const home = /(?:(?<![\w.\/-])|file:\/\/)(?:[a-z]:)?\/(?:users|home)\/[^/\s<>{}$"']|\/(?:private\/)?var\/folders\/[a-z0-9]{2}\//i
const key = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/
function email(scope) {
  const result = spawnSync('git', ['config', scope, '--get', 'user.email'], { encoding: 'utf8' })
  if (result.status === 1) return ''
  if (result.status !== 0) stop('Cannot check Git email configuration.')
  return result.stdout.trim().toLowerCase()
}

// A repository-specific identity keeps the global email out of this project's history.
const localEmail = email('--local')
const globalEmail = email('--global')
const protectEmail = localEmail && globalEmail && localEmail !== globalEmail &&
  !/@(?:users\.noreply\.github\.com|example\.(?:com|net|org))$/.test(globalEmail)

function scan(data, location) {
  const content = data.toString('utf8')
  if (protectEmail && content.toLowerCase().includes(globalEmail))
    stop('Personal Git email in ' + location + '. Use a public or GitHub noreply address.')
  const pathText = content.replace(/%2f|%5c/gi, '/').replace(/%3a/gi, ':').replace(/\\+/g, '/')
  for (const [rule, kind] of [[home, 'personal directory'], [key, 'private key']]) {
    const match = rule.exec(pathText)
    if (match) {
      const line = pathText.slice(0, match.index + match[0].length).split('\n').length
      stop('Possible ' + kind + ' in ' + location + ', line ' + line + '. Remove it before retrying.')
    }
  }

  const result = spawnSync('gitleaks', [
    'stdin', '--config', '.githooks/gitleaks.toml', '--ignore-gitleaks-allow',
    '--redact', '--no-banner', '--no-color', '--log-level', 'error',
    '--report-format', 'json', '--report-path', '-', '--exit-code', '42',
  ], { input: data, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.status === 42) {
    const [finding] = JSON.parse(result.stdout)
    const line = Number.isInteger(finding?.StartLine) ? ', line ' + finding.StartLine : ''
    stop('Possible secret in ' + location + line + '. Remove it and check any earlier commits.')
  }
  if (result.error || result.status !== 0 || !Array.isArray(JSON.parse(result.stdout)))
    stop('Gitleaks scan failed. Check installation, PATH and configuration.')
}

// Read exact index or commit objects. A clean working copy can hide a staged secret.
const diffOptions = ['--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--diff-filter=AMT', '-z']
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const privateFile = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ed25519|ecdsa)|.*\.(?:pem|key|p12|pfx|p8|keychain-db))$/i

function changes(raw) {
  const fields = raw.toString('utf8').split('\0')
  const blobs = new Map()
  const paths = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, , oid] = fields[i].split(' ')
    const path = fields[i + 1]
    if (!path || !objectId.test(oid)) stop('Invalid Git change record.')
    const name = path.split('/').at(-1)
    if (/^docs\//i.test(path) || (privateFile.test(name) && name !== '.env.example'))
      stop('Local docs, credentials and private configuration files cannot be tracked.')
    paths.push(path)
    if (mode !== '160000') blobs.set(oid, path)
  }

  if (paths.length) scan(paths.join('\n'), 'changed filenames')
  for (const [oid, path] of blobs)
    scan(git(['cat-file', 'blob', oid]), JSON.stringify(path) + ' (' + oid.slice(0, 10) + ')')
}

const zero = /^0+$/
function push(input) {
  const commits = new Set()
  for (const update of input.trim().split('\n').filter(Boolean)) {
    const [, tip, ref, old] = update.split(' ')
    if (!ref || !objectId.test(tip) || !objectId.test(old))
      stop('Invalid pre-push input.')
    if (zero.test(tip)) continue
    scan(ref, 'destination ref')
    let oid = tip
    while (git(['cat-file', '-t', oid]).toString().trim() === 'tag') {
      const tag = git(['cat-file', 'tag', oid])
      scan(tag, 'annotated tag ' + oid.slice(0, 10))
      oid = tag.toString().split('\n', 1)[0].split(' ')[1]
      if (!objectId.test(oid)) stop('Invalid annotated tag.')
    }
    const range = [oid + '^{commit}']
    // New refs and unknown remote tips require scanning all reachable history.
    if (!zero.test(old) && spawnSync('git', ['cat-file', '-e', old + '^{commit}']).status === 0)
      range.push('^' + old)
    for (const id of git(['rev-list', ...range]).toString().split('\n'))
      if (id) commits.add(id)
  }

  if (!commits.size) return
  for (const id of commits) scan(git(['cat-file', 'commit', id]), 'commit ' + id.slice(0, 10))
  const ids = [...commits].join('\n') + '\n'
  changes(git(['diff-tree', '--stdin', '--root', '-r', '-m', '--no-commit-id', ...diffOptions], ids))
}

try {
  switch (process.argv[2]) {
    case 'check':
      scan('scanner ready\n', 'installation check')
      break
    case 'staged':
      scan(Buffer.concat([git(['var', 'GIT_AUTHOR_IDENT']), git(['var', 'GIT_COMMITTER_IDENT'])]), 'commit identity')
      changes(git(['diff', '--cached', ...diffOptions, '--']))
      break
    case 'message':
      scan(readFileSync(process.argv[3]), 'commit message')
      break
    case 'push':
      push(readFileSync(0, 'utf8'))
      break
    default:
      stop('Unknown hook.')
  }
} catch {
  stop('Unable to complete the scan. Verify Git, Node.js and Gitleaks before retrying.')
}
