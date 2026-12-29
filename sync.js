'use strict';
// Saves phone reviews to a private GitHub repository. Loaded only by the published page.
// Reviews are always written to this browser first; this file copies them online in the background.

const sync = {
  repo: document.documentElement.dataset.reviewRepo,
  key: 'room-check-github-token',
  running: null,
  again: false,
  timer: 0,
  problem: '',
  warned: false, // the set-up box opens by itself once per visit after a review that could not be sent
  uploaded: new WeakMap(), // photo blob -> git sha, so a retry does not resend the photo
};

const syncToken = () => localStorage.getItem(sync.key) || '';
const waiting = () => [...records.values()].filter(entry => entry.syncedAt !== entry.updatedAt);
// Without a key the reviewer hands the reviews over as a file. sentAt marks those; syncedAt stays for GitHub.
const unsent = () => waiting().filter(entry => entry.sentAt !== entry.updatedAt);
const maxPack = 60 * 1024 * 1024; // photos beyond this go into a second file, so the phone does not run out of memory
let outgoing = null; // {file, entries, left}: made before the tap, because Safari shares only straight from a tap
let outgoingTurn = 0;

async function github(path, {method = 'GET', body, raw = false, token = syncToken()} = {}) {
  let response;
  try {
    response = await fetch(`https://api.github.com/repos/${sync.repo}${path}`, {
      method, cache: 'no-store', signal: AbortSignal.timeout(180000),
      headers: {Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28',
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('No connection. It will try again.');
  }
  if (response.ok) return raw ? response.blob() : response.json();
  const limited = response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0'
    || response.headers.has('retry-after');
  const error = new Error(
    response.status === 401 ? 'The GitHub key expired or was removed. Add a new one.'
      : limited ? 'GitHub asked for a pause. It will try again.'
        : response.status === 403 ? 'The key needs Contents set to Read and write.'
          : response.status === 404 ? 'The key cannot open the reviews repository. Check the repository you selected.'
            : `GitHub returned an error (${response.status}). It will try again.`);
  error.status = response.status;
  error.needsKey = !limited && [401, 403, 404].includes(response.status);
  throw error;
}

function showSync() {
  const connected = Boolean(syncToken());
  const count = waiting().length;
  const plural = count === 1 ? 'review' : 'reviews';
  let text;
  let state = 'ok';
  if (!connected) {
    const left = unsent().length;
    text = left ? `${left} ${left === 1 ? 'review is' : 'reviews are'} only on this phone. Tap here to send.`
      : records.size ? 'All reviews on this phone are sent' : 'Review some rooms, then tap here to send them';
    state = left ? 'warn' : 'ok';
  } else if (sync.problem) {
    text = count ? `${count} ${plural} not uploaded. ${sync.problem}` : sync.problem;
    state = 'warn';
  } else if (count) {
    text = `Uploading ${count} ${plural}…`;
    state = 'busy';
  } else {
    text = records.size ? `All ${records.size} reviewed rooms saved online` : 'Online saving is on';
  }
  $('sync-status').textContent = text;
  $('sync-status').dataset.state = state;
  $('sync-detail').textContent = connected || !unsent().length ? text
    : `Not sent yet: ${unsent().length}. Only this phone has ${unsent().length === 1 ? 'it' : 'them'}.`;
  $('sync-setup').hidden = connected;
  $('sync-connected').hidden = !connected;
}

// Replace a stored review only if the reviewer has not saved a newer one in the meantime.
async function storeIf(entry, allowed) {
  const packed = await packReview(entry);
  return new Promise((resolve, reject) => {
    const tx = db.transaction('reviews', 'readwrite');
    const store = tx.objectStore('reviews');
    let stored = false;
    const request = store.get(entry.roomId);
    request.onsuccess = () => {
      if (!allowed(request.result)) return;
      store.put(packed);
      stored = true;
    };
    tx.oncomplete = () => {
      if (stored && allowed(records.get(entry.roomId))) records.set(entry.roomId, entry);
      resolve(stored);
    };
    tx.onabort = () => reject(tx.error || new Error('The browser could not save this record.'));
  });
}

function validRemote(entry, roomId) {
  return entry?.roomId === roomId && Object.hasOwn(labels, entry.decision) && typeof entry.comment === 'string'
    && Number.isFinite(Date.parse(entry.updatedAt)) && Array.isArray(entry.photos)
    && entry.photos.every(photo => typeof photo?.name === 'string' && /^[a-f\d]{40}$/.test(photo.sha)
      && /^photos\/[\w-]+\/[\w.-]+$/.test(photo.path));
}

async function pullReviews(files) {
  const changed = files.filter(file => records.get(file.roomId)?.remoteSha !== file.sha);
  let received = 0;
  const take = async () => {
    for (let file = changed.pop(); file; file = changed.pop()) {
      let entry;
      try {
        entry = JSON.parse(await (await github(`/git/blobs/${file.sha}`, {raw: true})).text());
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      if (!validRemote(entry, file.roomId)) continue;
      const time = Date.parse(entry.updatedAt);
      const fresh = {...entry, syncedAt: entry.updatedAt, remoteSha: file.sha};
      if (await storeIf(fresh, old => !old || Date.parse(old.updatedAt) < time)) received++;
    }
  };
  await Promise.all(Array.from({length: 6}, take));
  return received;
}

async function uploadPhoto(photo, roomId) {
  if (photo.sha && photo.path) return photo;
  let sha = sync.uploaded.get(photo.blob);
  if (!sha) {
    const content = (await dataUrl(photo.blob)).split(',')[1];
    sha = (await github('/git/blobs', {method: 'POST', body: {content, encoding: 'base64'}})).sha;
    sync.uploaded.set(photo.blob, sha);
  }
  const extension = /\.(heic|heif|jpe?g|png|webp|avif|gif)$/i.exec(photo.name)?.[1].toLowerCase()
    || /^image\/([a-z]+)/.exec(photo.blob.type)?.[1] || 'jpg';
  return {...photo, sha, path: `photos/${roomId}/${sha.slice(0, 16)}.${extension}`};
}

async function syncOnce() {
  const head = (await github('/git/ref/heads/main')).object.sha;
  const base = (await github(`/git/commits/${head}`)).tree.sha;
  const {tree} = await github(`/git/trees/${base}?recursive=1`);
  const files = tree.flatMap(item => {
    const roomId = /^reviews\/([\w-]+)\.json$/.exec(item.path)?.[1];
    return roomId ? [{roomId, sha: item.sha}] : [];
  });
  const received = await pullReviews(files);
  if (received && !gesture && !swipeSaving && !document.querySelector('dialog[open]')) {
    updateQueue(queue[roomIndex]?.id, roomIndex);
  }

  const batch = [];
  const items = [];
  for (const entry of waiting().filter(item => /^[\w-]+$/.test(item.roomId))) {
    const photos = [];
    for (const photo of entry.photos) photos.push(await uploadPhoto(photo, entry.roomId));
    for (const {path, sha} of photos) items.push({path, mode: '100644', type: 'blob', sha});
    const {syncedAt, sentAt, remoteSha, ...plain} = entry;
    const content = JSON.stringify({...plain,
      photos: photos.map(({name, modified, path, sha}) => ({name, modified, path, sha}))}, null, 2) + '\n';
    items.push({path: `reviews/${entry.roomId}.json`, mode: '100644', type: 'blob', content});
    batch.push({...entry, photos, syncedAt: entry.updatedAt});
  }
  if (!batch.length) return;
  let made;
  try {
    made = await github('/git/trees', {method: 'POST', body: {base_tree: base, tree: items}});
  } catch (error) {
    if (error.status === 422) sync.uploaded = new WeakMap();
    throw error;
  }
  const rooms = batch.map(entry => entry.roomId);
  const commit = await github('/git/commits', {method: 'POST', body: {
    message: `Review ${rooms.length > 6 ? `${rooms.length} rooms` : rooms.join(', ')}`, tree: made.sha, parents: [head]}});
  // Fails if another device saved first. The caller then starts again from the newer version.
  await github('/git/refs/heads/main', {method: 'PATCH', body: {sha: commit.sha, force: false}});
  for (const entry of batch) await storeIf(entry, old => old?.updatedAt === entry.updatedAt);
}

function runSync() {
  clearTimeout(sync.timer);
  if (!syncToken() || !db) return showSync();
  if (sync.running) {
    sync.again = true;
    return sync.running;
  }
  sync.running = (async () => {
    let conflicts = 0;
    showSync();
    try {
      do {
        sync.again = false;
        try {
          await syncOnce();
          conflicts = 0;
        } catch (error) {
          if (![409, 422].includes(error.status) || ++conflicts > 4) throw error;
          await new Promise(resolve => setTimeout(resolve, 300 * conflicts + Math.random() * 500));
          sync.again = true;
        }
      } while (sync.again);
      sync.problem = '';
    } catch (error) {
      sync.problem = error.message;
      if (!error.needsKey) sync.timer = setTimeout(runSync, 45000);
    } finally {
      sync.running = null;
      showSync();
    }
  })();
  return sync.running;
}

// Called by app.js after a review is safely stored in this browser.
window.queueReviewSync = () => {
  if (!syncToken()) {
    setTimeout(showSync);
    if (!sync.warned) {
      sync.warned = true;
      setTimeout(openSync, 400);
    }
    return 'Saved on this phone, not sent yet';
  }
  clearTimeout(sync.timer);
  sync.timer = setTimeout(runSync, 1200);
  setTimeout(showSync);
  return 'Saved';
};

window.loadSyncedPhoto = async photo => {
  const blob = await github(`/git/blobs/${photo.sha}`, {raw: true});
  const type = {png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
    avif: 'image/avif', gif: 'image/gif'}[photo.path.split('.').pop()] || 'image/jpeg';
  return new Blob([blob], {type});
};

async function preparePack() {
  const turn = ++outgoingTurn;
  outgoing = null;
  const button = $('sync-send');
  button.disabled = true;
  button.textContent = 'Getting your reviews ready…';
  $('sync-send-note').textContent = '';
  const again = !unsent().length;
  const all = again ? [...records.values()] : unsent();
  if (!all.length) {
    button.textContent = 'Nothing to send yet';
    return;
  }
  try {
    const parts = [];
    const entries = [];
    let size = 0;
    for (const entry of all) {
      if (entries.length && size + entry.photos.reduce((sum, photo) => sum + (photo.blob?.size || 0), 0) > maxPack) continue;
      const photos = [];
      for (const {blob, name, modified, path, sha} of entry.photos) {
        photos.push(blob ? {name, modified, data: await dataUrl(blob)} : {name, modified, path, sha});
        size += blob?.size || 0;
      }
      const {roomId, decision, comment, updatedAt} = entry;
      parts.push(`${parts.length ? ',' : ''}${JSON.stringify({roomId, decision, comment, updatedAt, photos})}`);
      entries.push(entry);
    }
    if (turn !== outgoingTurn) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    // Plain text, because some phones refuse to share a .json file.
    const file = new File(['{"format":"victory-room-reviews","version":1,"reviews":[', ...parts, ']}\n'],
      `room-check-reviews-${stamp}.txt`, {type: 'text/plain'});
    outgoing = {file, entries, left: all.length - entries.length};
    button.textContent = `${again ? 'Send all' : 'Send'} ${entries.length} ${entries.length === 1 ? 'review' : 'reviews'}${again ? ' again' : ''}`;
    button.disabled = false;
    if (outgoing.left) $('sync-send-note').textContent = `Lots of photos, so the other ${outgoing.left} go in the next file.`;
  } catch (error) {
    if (turn !== outgoingTurn) return;
    button.textContent = 'Could not get the reviews ready';
    $('sync-send-note').textContent = `${error.message} Close this box and open it again.`;
  }
}

async function sendPack() {
  if (!outgoing) return;
  const {file, entries, left} = outgoing;
  let shared = false;
  if (navigator.canShare?.({files: [file]})) {
    try {
      await navigator.share({files: [file]});
      shared = true;
    } catch (error) {
      $('sync-send-note').textContent = error.name === 'AbortError' ? 'Not sent. Tap Send to try again.'
        : `The phone did not open the share menu. ${error.message}`;
      return;
    }
  } else {
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  for (const entry of entries) {
    await storeIf({...entry, sentAt: entry.updatedAt}, old => old?.updatedAt === entry.updatedAt);
  }
  showSync();
  await preparePack();
  $('sync-send-note').textContent = `${shared ? 'Handed over' : 'Saved to Downloads:'} ${entries.length} ${entries.length === 1 ? 'review' : 'reviews'}.`
    + (left ? ` ${left} more to send. Tap Send again.` : ' You can close this box.');
}

function openSync() {
  showSync();
  if (!syncToken()) preparePack();
  $('sync-error').textContent = '';
  if (!document.querySelector('dialog[open]')) $('sync-dialog').showModal();
}

// A harmless write proves the key can save, not only read.
async function connect(token) {
  await github('/git/blobs', {method: 'POST', token, body: {content: 'Room Check connection test', encoding: 'utf-8'}});
  localStorage.setItem(sync.key, token);
  sync.problem = '';
  navigator.storage?.persist?.().catch(() => {});
}

// The private set-up link ends in #key=... Browsers never send that part to the web server.
async function connectFromLink() {
  const token = location.hash.match(/^#key=(github_pat_\w+)$/)?.[1];
  if (!token) return;
  history.replaceState(null, '', location.pathname + location.search);
  setNotice('Turning on online saving…');
  try {
    await connect(token);
    setNotice('Online saving is on. Everything you review on this phone is now sent by itself.');
    runSync();
  } catch (error) {
    setNotice('');
    openSync();
    $('sync-key').open = true;
    $('sync-token').value = token;
    $('sync-error').textContent = error.message;
  }
}

$('sync-status').addEventListener('click', openSync);
$('sync-close').addEventListener('click', () => $('sync-dialog').close());
$('sync-now').addEventListener('click', runSync);
$('sync-send').addEventListener('click', sendPack);
$('sync-replace').addEventListener('click', () => {
  localStorage.removeItem(sync.key);
  sync.problem = '';
  showSync();
  preparePack();
});
$('sync-form').addEventListener('submit', async event => {
  event.preventDefault();
  const token = $('sync-token').value.trim();
  $('sync-error').textContent = '';
  if (!/^github_pat_\w+$/.test(token)) {
    $('sync-error').textContent = 'Paste the key from the page above. It starts with github_pat_.';
    return;
  }
  $('sync-connect').disabled = true;
  try {
    await connect(token);
    $('sync-token').value = '';
    $('sync-dialog').close();
    runSync();
  } catch (error) {
    $('sync-error').textContent = error.message;
  } finally {
    $('sync-connect').disabled = false;
  }
});

window.addEventListener('online', runSync);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') runSync();
});
$('sync-status').hidden = false;
window.addEventListener('hashchange', connectFromLink);
appReady.then(runSync).then(connectFromLink);
