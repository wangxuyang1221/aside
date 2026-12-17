const field = id => document.getElementById(id)
let state
let request = 0
let busy = false
let feedbackTimer
let pairingTimer

function feedback(text) {
  clearTimeout(feedbackTimer)
  field('feedback').textContent = text
  field('feedback').hidden = !text
  if (text) feedbackTimer = setTimeout(() => feedback(''), 2400)
}

function selectTab(name) {
  feedback('')
  for (const tab of ['activity', 'profile']) {
    const selected = tab === name
    const button = field(tab + 'Tab')
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
    field(tab).hidden = !selected
  }
}

function showRevoke(visible) {
  field('confirmation').hidden = !visible
  field('controls').hidden = visible
  field('access').hidden = visible
  field('ack').checked = false
  field('revoke').disabled = true
  feedback('')
  field(visible ? 'back' : 'review').focus()
}

function showPause(visible) {
  feedback('')
  field('confirmPause').hidden = !visible
  if (visible) field('cancelPause').focus()
  else field('access').focus()
}

function status(text, tone) {
  field('status').textContent = text
  field('status').dataset.tone = tone
}

function setup(invite) {
  clearTimeout(pairingTimer)
  status(invite ? 'Verify code' : 'Not connected', 'warn')
  field('setupHint').textContent = invite
    ? 'Your six-digit code works once and expires 15 minutes after setup.'
    : 'Get a six-digit code in your terminal.'
  field('runSetup').classList.toggle('done', !!invite)
  field('compare').hidden = !invite
  field('confirmPair').hidden = !invite
  // Consent applies to the displayed code only, including when setup runs again.
  field('match').checked = false
  field('match').disabled = false
  field('pair').textContent = 'Pair this Chrome profile'
  field('pair').disabled = true
  field('retry').hidden = true
  field('mismatch').hidden = false
  const code = field('code')
  code.setAttribute('aria-label', 'Pairing code ' + (invite || '').split('').join(' '))
  code.replaceChildren(...Array.from(invite || '', digit => {
    const cell = document.createElement('span')
    cell.textContent = digit
    return cell
  }))
}

function pageRow(page) {
  const row = field('page').content.firstElementChild.cloneNode(true)
  const control = page.mode === 'Control'
  const label = 'Tab ' + page.id
  row.querySelector('span').textContent = label
  const mode = row.querySelector('small')
  mode.textContent = control ? 'Controlling' : 'Arranging'
  mode.title = control ? 'The agent controls this page' : 'The agent only arranges this tab'
  mode.classList.toggle('active', control)
  const stop = row.querySelector('button')
  stop.setAttribute('aria-label', 'Stop ' + label)
  stop.onclick = () => update('stopPage', page.id)
  return row
}

function taskCard(task) {
  const card = field('task').content.firstElementChild.cloneNode(true)
  const name = card.querySelector('strong')
  name.textContent = task.name
  name.title = task.name
  card.querySelector('code').textContent = task.source
  card.querySelector('button').onclick = () => update('stopTask', task.id)
  card.querySelector('p').hidden = task.pages.length > 0
  card.querySelector('.pages').replaceChildren(...task.pages.map(pageRow))
  return card
}

function render(next) {
  const previous = state
  state = next
  const { connected, paused, tasks, invite, pendingRevoke, upgradeRequired, isDefault } = next
  const ready = connected && !pendingRevoke && !upgradeRequired
  if (!ready || !previous?.connected) {
    clearTimeout(pairingTimer)
    field('confirmation').hidden = true
    field('confirmPause').hidden = true
    selectTab('activity')
  }
  field('notice').hidden = !upgradeRequired && !pendingRevoke
  field('setup').hidden = connected || pendingRevoke || upgradeRequired
  field('controls').hidden = !ready || !field('confirmation').hidden
  field('access').hidden = field('controls').hidden
  if (upgradeRequired) {
    status('Update required', 'warn')
    field('notice').textContent = 'Update the native host and reload Aside.'
    return
  }
  if (pendingRevoke) {
    status('Revocation pending', 'warn')
    field('notice').textContent = 'Waiting for the local host to revoke access to all profiles.'
    return
  }
  if (!connected) {
    setup(invite)
    return
  }

  const count = paused ? 0 : tasks.length
  if (previous && (paused !== previous.paused || tasks.length > previous.tasks.length)) feedback('')
  const total = count + (count === 1 ? ' task' : ' tasks')
  status(paused ? 'Paused' : count ? 'Connected · ' + total : 'Connected', paused ? 'warn' : 'ok')
  field('access').setAttribute('aria-checked', String(!paused))
  if (!count) field('confirmPause').hidden = true
  field('pauseTitle').textContent = 'Pause and end ' + total + '?'
  field('count').hidden = !count
  field('count').textContent = count || ''
  field('empty').hidden = !!count
  field('empty').classList.toggle('paused', paused)
  field('summary').textContent = paused ? 'Agent access paused' : 'No active tasks'
  field('description').textContent = paused
    ? 'Turn access back on to allow new tasks. Stopped tasks won’t restart.'
    : 'You can view and stop tasks here as they start.'
  field('tasks').replaceChildren(...(paused ? [] : tasks.map(taskCard)))
  field('defaultHint').textContent = isDefault === undefined
    ? 'Update the native host and reload Aside to manage the default profile.'
    : 'Used if none is specified'
  field('default').hidden = isDefault !== false
  field('selected').hidden = !isDefault
  field('accessHint').textContent = paused
    ? 'Paused. Turn on with the switch above.'
    : 'On. Pausing ends running tasks.'
}

async function update(action, id) {
  if (busy) return
  busy = !!action
  if (action) feedback('')
  const current = ++request
  try {
    const next = await chrome.runtime.sendMessage({
      action, id,
      code: action === 'pair' ? state.invite : undefined,
      confirmed: action === 'pause' && !field('confirmPause').hidden,
    })
    // An earlier poll may finish after a user action.
    if (current !== request) return
    if (!next) throw new Error('Panel unavailable')
    if (JSON.stringify(next) !== JSON.stringify(state)) render(next)
    if (action === 'pause' && next.connected && !next.paused && next.tasks.length) showPause(true)
    if (action === 'stopPage') feedback('Stopped Tab ' + id)
    if (action === 'stopTask') feedback('Task stopped')
  } catch {
    if (current !== request) return
    clearTimeout(pairingTimer)
    state = undefined
    for (const id of ['access', 'setup', 'controls', 'confirmation']) field(id).hidden = true
    status('Not connected', 'warn')
    field('notice').hidden = false
    field('notice').textContent = 'Unable to reach Aside. Reopen the extension to try again.'
  } finally {
    if (current === request) busy = false
  }
}

for (const name of ['activity', 'profile']) {
  const tab = field(name + 'Tab')
  tab.onclick = () => selectTab(name)
  tab.onkeydown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const other = name === 'activity' ? 'profile' : 'activity'
    selectTab(other)
    field(other + 'Tab').focus()
  }
}

field('match').onchange = () => {
  field('pair').disabled = !field('match').checked
  field('retry').hidden = true
  field('mismatch').hidden = false
}
field('mismatch').onclick = () => {
  field('match').checked = false
  field('pair').disabled = true
  field('retry').hidden = false
  field('mismatch').hidden = true
}
field('access').onclick = () => {
  if (state.paused) return update('resume')
  if (state.tasks.length) return showPause(field('confirmPause').hidden)
  return update('pause')
}
field('cancelPause').onclick = () => showPause(false)
field('review').onclick = () => {
  field('confirmPause').hidden = true
  showRevoke(true)
}
field('back').onclick = () => showRevoke(false)
field('ack').onchange = () => { field('revoke').disabled = !field('ack').checked }
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return
  if (!field('confirmation').hidden) showRevoke(false)
  else if (!field('confirmPause').hidden) showPause(false)
  else return
  event.preventDefault()
})
field('pair').onclick = () => {
  if (busy || !field('match').checked) return
  field('match').disabled = true
  field('mismatch').hidden = true
  field('pair').disabled = true
  field('pair').textContent = 'Pairing…'
  status('Pairing…', 'warn')
  // An unchanged invite means the native host has not completed the handshake.
  pairingTimer = setTimeout(() => {
    setup(state.invite)
    feedback('Pairing timed out. Check the code and try again.')
  }, 5000)
  void update('pair')
}
for (const action of ['pause', 'default', 'revoke']) {
  field(action).onclick = () => update(action)
}
void update()
setInterval(() => update(), 750)
