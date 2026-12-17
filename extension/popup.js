const field = (id) => document.getElementById(id)
let last
function row(parent, label, action, id) {
  const div = document.createElement('div')
  div.className = 'row'
  const stop = document.createElement('button')
  stop.textContent = action === 'stopTask' ? 'Stop task' : 'Stop page'
  stop.onclick = () => update(action, id)
  div.append(label, stop)
  parent.append(div)
}
async function update(action, id) {
  const data = await chrome.runtime.sendMessage({ action, id, code: field('code').textContent })
  if (!data || JSON.stringify(data) === last) return
  last = JSON.stringify(data)
  const { connected, paused, invite, pendingRevoke, tasks, upgradeRequired } = data
  field('status').textContent = upgradeRequired ? 'Update the native host and reload Aside' : pendingRevoke
    ? 'Revocation pending'
    : connected
      ? paused
        ? 'Paused'
        : 'Connected'
      : invite
        ? 'Verify code'
        : 'Not connected'
  field('setup').hidden = connected
  field('controls').hidden = !connected
  field('code').textContent = invite || ''
  field('pair').hidden = !invite
  field('pause').textContent = paused ? 'Resume this profile' : 'Pause this profile'
  field('pause').onclick = () => update(paused ? 'resume' : 'pause')
  field('summary').textContent = tasks.length ? 'Active tasks' : 'No active tasks'
  field('tasks').replaceChildren()
  for (const task of tasks) {
    const section = document.createElement('section')
    row(section, task.name + ' · ' + task.source, 'stopTask', task.id)
    for (const page of task.pages) row(section, page.mode + ' · Tab ' + page.id, 'stopPage', page.id)
    field('tasks').append(section)
  }
}
for (const id of ['pair', 'default', 'revoke']) field(id).onclick = () => update(id)
void update()
setInterval(() => update(), 750)
