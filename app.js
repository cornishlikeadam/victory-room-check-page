'use strict';

const $ = id => document.getElementById(id);
for (const [id, container] of [['picture', 'enlarge'], ['large-image', 'image-viewport']]) {
  const image = document.createElement('img');
  image.id = id;
  image.alt = '';
  $(container).append(image);
}
const labels = {matches: 'Matches', changed: 'Needs update', uncertain: 'Need more evidence', '': 'Note only'};
const maxPhoto = 30 * 1024 * 1024;
let registry;
let records = new Map();
let queue = [];
let roomIndex = 0;
let imageIndex = 0;
let draftPhotos = [];
let gesture;
let ignoreClickUntil = 0;
let swipeSaving = false;
let db;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('victory-room-field-review', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('packs');
      request.result.createObjectStore('reviews', {keyPath: 'roomId'});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function read(store, key) {
  return new Promise((resolve, reject) => {
    const target = db.transaction(store).objectStore(store);
    const request = key === undefined ? target.getAll() : target.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function write(store, values, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const target = tx.objectStore(store);
    for (const value of values) {
      if (key === undefined) target.put(value);
      else target.put(value, key);
    }
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('The browser could not save this record.'));
  });
}

// Safari can refuse to store Blob objects in IndexedDB, so photos are kept as raw bytes.
async function packReview(entry) {
  return {...entry, photos: await Promise.all(entry.photos.map(async ({blob, ...photo}) =>
    (blob ? {...photo, bytes: await blob.arrayBuffer(), type: blob.type} : photo)))};
}

function unpackReview(entry) {
  return {...entry, photos: entry.photos.map(({bytes, type, ...photo}) =>
    (bytes ? {...photo, blob: new Blob([bytes], {type})} : photo))};
}

function setNotice(message) {
  $('notice').textContent = message;
}

const localView = /^views\/[a-z0-9-]+\.jpg$/;

function checkRegistry(pack, bundled = false) {
  const safePhoto = /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/=]+$/i;
  if (pack?.format !== 'victory-room-registry' || pack.version !== 1 || !Array.isArray(pack.rooms)
      || pack.rooms.length === 0 || typeof pack.assets !== 'object' || !pack.assets) {
    throw new Error('Choose a Room Check registry JSON file.');
  }
  const ids = new Set();
  for (const room of pack.rooms) {
    if (typeof room?.id !== 'string' || ids.has(room.id) || typeof room.title !== 'string'
        || typeof room.building !== 'string' || !Number.isInteger(room.floor) || !Array.isArray(room.images)
        || room.images.some(img => !img || !Object.hasOwn(pack.assets, img.asset) || !(safePhoto.test(pack.assets[img.asset]) || (bundled && localView.test(pack.assets[img.asset]))))) {
      throw new Error('This registry contains an invalid room or photo reference.');
    }
    ids.add(room.id);
  }
  return pack;
}

function activate(pack) {
  registry = pack;
  const floors = new Map();
  for (const room of pack.rooms) floors.set(floorKey(room), `${room.building} · Floor ${room.floor}`);
  const sorted = [...floors].sort(([a], [b]) => a.localeCompare(b));
  const asked = pack.rooms.filter(room => room.ask).length;
  $('floor').replaceChildren(...(asked ? [new Option(`Check these first (${asked})`, 'check')] : []),
    new Option('All floors', ''), ...sorted.map(([key, title]) => new Option(title, key)));
  // The open questions come first. Without any, Surf is walked top to bottom.
  if (asked) $('floor').value = 'check';
  else if (floors.has('Surf:4')) $('floor').value = 'Surf:4';
  const selected = pack.rooms.find(room => location.hash === '#room-' + room.id);
  if (selected && !selected.ask) $('floor').value = floorKey(selected);
  $('filters').hidden = false;
  $('welcome').hidden = true;
  updateQueue(selected?.id);
}

function floorKey(room) {
  return `${room.building}:${room.floor}`;
}

function updateQueue(preferred, fallback = 0) {
  const floor = $('floor').value;
  const query = $('query').value.trim().toLowerCase();
  const filter = $('status-filter').value;
  const base = (registry?.rooms || []).filter(room => !floor || (floor === 'check' ? room.ask : floorKey(room) === floor));
  const decided = base.filter(room => ['matches', 'changed'].includes(records.get(room.id)?.decision)).length;
  $('progress').max = base.length || 1;
  $('progress').value = decided;
  $('progress-label').textContent = `${decided} of ${base.length} decided`;
  $('export').disabled = !records.size;
  queue = base.filter(room => {
    const decision = records.get(room.id)?.decision || '';
    const isDecided = decision === 'matches' || decision === 'changed';
    const matchesText = `${room.id} ${room.title} ${room.type} ${room.architectTag || ''}`.toLowerCase().includes(query);
    return matchesText && (!filter || (filter === 'open' && !isDecided)
      || (filter === 'reviewed' && isDecided) || (filter === 'changed' && decision === 'changed'));
  }).sort((a, b) => (floor === 'check' && a.walk - b.walk) || (a.priority ?? 2) - (b.priority ?? 2) || a.id.localeCompare(b.id));
  const existing = queue.findIndex(room => room.id === preferred);
  roomIndex = existing < 0 ? Math.max(0, Math.min(fallback, queue.length - 1)) : existing;
  render();
}

function addSource(message, link) {
  if (!message) return;
  const item = document.createElement('li');
  if (link) {
    const a = document.createElement('a');
    a.textContent = message;
    a.href = link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    item.append(a);
  } else {
    item.textContent = message;
  }
  $('source-list').append(item);
}

function render() {
  const room = queue[roomIndex];
  $('review').hidden = !room;
  $('no-results').hidden = Boolean(room) || !registry;
  if (!room) return;
  if (/^\d{4}$/.test(room.id) && location.protocol.startsWith('http') && !location.hash.startsWith('#key=')) {
    history.replaceState(null, '', '#room-' + room.id);
  }
  $('queue-name').textContent = `${room.building} · Floor ${room.floor}`;
  $('counter').textContent = `${roomIndex + 1} / ${queue.length}`;
  $('room-title').textContent = room.title;
  $('room-type').textContent = room.type;
  $('confidence').textContent = room.confidence;
  $('summary').textContent = room.summary;
  $('ask').hidden = !room.ask;
  $('ask-text').textContent = room.ask || '';
  $('sources').open = false;
  $('source-list').replaceChildren();
  if (room.sheet) addSource(`${room.sheet} · PDF page ${room.planPage} · ${room.architectTag} · ${room.architectType}`);
  addSource(room.planNote);
  addSource(room.evidence);
  addSource(room.layoutBasis);
  if (room.family && room.building === 'Sail') addSource(`Existing layout family ${room.family}`);
  if (room.reference) addSource(`Comparison candidate ${room.reference}. Check orientation and fixtures before reuse.`);
  if (room.zoomPhotoCount) addSource(`${room.zoomIndexNote || 'Prior Zoom index'} · ${room.zoomCategories}`);
  if (room.legacyKitchen) addSource(`Prior kitchen record · ${room.legacyKitchen}`);
  if (room.legacyBath) addSource(`Prior bath record · ${room.legacyBath}`);
  addSource(room.legacyNotes);
  if (/^https:\/\/poly\.cam\/capture\/[a-f\d-]{36}$/i.test(room.scan?.url || '')) {
    addSource('Open the Polycam capture', room.scan.url);
  }
  if (!$('source-list').children.length) addSource('Source images are listed above.');
  const previous = records.get(room.id);
  $('previous-review').hidden = !previous;
  $('previous-review').textContent = previous
    ? [labels[previous.decision], previous.comment, previous.photos.length ? `${previous.photos.length} attached photo(s)` : '']
      .filter(Boolean).join(' · ') : '';
  $('previous').disabled = roomIndex === 0;
  $('next').disabled = roomIndex === queue.length - 1;
  showImage(room, 0);
}

function cardImage(ref) {
  const full = registry.assets[ref.asset];
  const preview = registry.assets[ref.asset + ':preview'];
  return localView.test(full) && localView.test(preview) ? preview : full;
}

function showImage(room, index) {
  imageIndex = index;
  const ref = room.images[index];
  // Remove the previous room immediately while the next view loads.
  $('picture').removeAttribute('src');
  $('picture').onerror = () => {
    $('missing-picture').textContent = 'Image unavailable. Try another view or refresh the page.';
    $('missing-picture').hidden = false;
    $('enlarge').hidden = true;
  };
  $('enlarge').hidden = !ref;
  $('missing-picture').hidden = Boolean(ref);
  $('image-caption').textContent = ref?.caption || '';
  if (ref) {
    $('picture').src = cardImage(ref);
    const next = queue[roomIndex + 1]?.images[0];
    if (next && index === 0) {
      const preload = new Image();
      preload.fetchPriority = 'low';
      preload.src = cardImage(next);
    }
    $('picture').alt = `${ref.kind} for ${room.title}`;
  } else {
    $('picture').removeAttribute('src');
  }
  let count = 0;
  $('image-tabs').replaceChildren(...room.images.map((image, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    const imageLabels = {'Architectural plan': 'Plan', Polycam: 'Scan', '3D estimate': '3D',
      '2D estimate': '2D', Linework: '2D', Overhead: 'Furnished', 'Scan render': 'Scan render', 'Sail comparison': 'Sail 2106', 'Zoom reference': 'Zoom photo'};
    button.textContent = imageLabels[image.kind] || (['Entry', 'Living', 'Kitchen', 'Bedroom'].includes(image.kind) && image.kind) || `Photo ${++count}`;
    button.setAttribute('aria-pressed', String(i === index));
    button.addEventListener('click', () => {
      showImage(room, i);
      $('image-tabs').children[i].focus();
    });
    return button;
  }));
}

function move(delta) {
  const target = roomIndex + delta;
  if (target < 0 || target >= queue.length) return;
  roomIndex = target;
  render();
}

function displayAttachments() {
  $('attachments').replaceChildren(...draftPhotos.map((photo, i) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const remove = document.createElement('button');
    label.textContent = photo.name;
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${photo.name}`);
    remove.addEventListener('click', () => {
      draftPhotos.splice(i, 1);
      displayAttachments();
    });
    item.append(label, remove);
    return item;
  }));
}

function showReview(decision) {
  const room = queue[roomIndex];
  if (!room || !db || swipeSaving) return;
  const entry = records.get(room.id);
  $('form-title').textContent = `Review ${room.title.toLowerCase()}`;
  $('decision').value = decision ?? entry?.decision ?? '';
  $('comment').value = entry?.comment ?? '';
  $('photos').value = '';
  $('form-error').textContent = '';
  draftPhotos = [...(entry?.photos || [])];
  displayAttachments();
  $('form-dialog').showModal();
}

$('photos').addEventListener('change', () => {
  const skipped = [];
  for (const file of $('photos').files) {
    if (!file.size || file.size > maxPhoto
        || (!file.type.startsWith('image/') && !/\.(heic|heif|jpe?g|png|webp|avif)$/i.test(file.name))) {
      skipped.push(file.name);
      continue;
    }
    if (!draftPhotos.some(photo => photo.name === file.name && photo.blob?.size === file.size
        && photo.modified === file.lastModified)) {
      draftPhotos.push({name: file.name, blob: file, modified: file.lastModified});
    }
  }
  $('form-error').textContent = skipped.length ? `Choose image files up to 30 MB. Skipped ${skipped.join(', ')}.` : '';
  $('photos').value = '';
  displayAttachments();
});

$('review-form').addEventListener('submit', async event => {
  event.preventDefault();
  const room = queue[roomIndex];
  const decision = $('decision').value;
  const comment = $('comment').value.trim();
  if (!decision && !comment && !draftPhotos.length) {
    $('form-error').textContent = 'Choose a decision, add a note or attach a photo.';
    return;
  }
  const entry = {roomId: room.id, building: room.building, floor: room.floor, decision, comment,
    photos: [...draftPhotos], viewedReference: room.images[imageIndex]?.caption || null,
    updatedAt: new Date().toISOString()};
  const save = $('save-review');
  save.disabled = true;
  try {
    const message = await saveEntry(entry);
    records.set(entry.roomId, entry);
    $('form-dialog').close();
    const following = queue[roomIndex + 1]?.id ?? room.id;
    updateQueue(following, roomIndex);
    setNotice(`${message} · ${room.title}`);
  } catch (error) {
    $('form-error').textContent = `Could not save. ${error.message}`;
  } finally {
    save.disabled = false;
  }
});

async function saveEntry(entry) {
  await write('reviews', [await packReview(entry)]);
  const token = document.querySelector('meta[name="csrf-token"]')?.content;
  if (!token) return window.queueReviewSync?.() ?? 'Saved on this device';
  try {
    const photos = await Promise.all(entry.photos.map(async photo => ({
      name: photo.name, modified: photo.modified, data: await photoData(photo),
    })));
    const response = await fetch('/api/field-review', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-Local-Token': token},
      body: JSON.stringify({...entry, photos}),
    });
    return response.ok ? 'Saved to the Room Check workspace' : 'Saved on this device · workspace sync failed';
  } catch {
    return 'Saved on this device · workspace sync failed';
  }
}

async function matchBySwipe() {
  const room = queue[roomIndex];
  if (!room || !db || swipeSaving) return;
  swipeSaving = true;
  const prior = records.get(room.id);
  const entry = {roomId: room.id, building: room.building, floor: room.floor, decision: 'matches',
    comment: prior?.comment || '', photos: prior?.photos || [],
    viewedReference: room.images[imageIndex]?.caption || null, updatedAt: new Date().toISOString()};
  const following = queue[roomIndex + 1]?.id ?? room.id;
  try {
    const message = await saveEntry(entry);
    records.set(room.id, entry);
    updateQueue(following, roomIndex);
    setNotice(`${message} · ${room.title} matches`);
  } catch (error) {
    setNotice(`Could not save ${room.title}. ${error.message}`);
  } finally {
    swipeSaving = false;
  }
}

$('history').addEventListener('click', () => {
  const all = [...records.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  $('history-chart').replaceChildren();
  for (const decision of ['matches', 'changed', 'uncertain', '']) {
    const count = all.filter(entry => entry.decision === decision).length;
    const caption = document.createElement('p');
    caption.textContent = `${labels[decision]} · ${count}`;
    const bar = document.createElement('progress');
    bar.max = all.length || 1;
    bar.value = count;
    bar.setAttribute('aria-label', caption.textContent);
    $('history-chart').append(caption, bar);
  }
  $('history-list').replaceChildren(...all.map(entry => {
    const room = registry.rooms.find(candidate => candidate.id === entry.roomId);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = `${room?.title || entry.roomId} · ${labels[entry.decision]}`;
    button.disabled = !room;
    button.addEventListener('click', () => {
      $('history-dialog').close();
      $('floor').value = floorKey(room);
      $('query').value = '';
      $('status-filter').value = '';
      updateQueue(room.id);
      showReview();
    });
    const note = document.createElement('p');
    note.textContent = [entry.comment, entry.photos.length ? `${entry.photos.length} photo(s)` : ''].filter(Boolean).join(' · ');
    item.append(button);
    if (note.textContent) item.append(note);
    return item;
  }));
  $('history-dialog').showModal();
});

// A review made on another device lists its photos without their contents until they are needed.
async function photoData(photo) {
  return dataUrl(photo.blob || await window.loadSyncedPhoto(photo));
}

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

$('export').addEventListener('click', async () => {
  $('export').disabled = true;
  try {
    const reviews = [];
    for (const entry of records.values()) {
      const photos = await Promise.all(entry.photos.map(async photo => ({
        name: photo.name, modified: photo.modified, data: await photoData(photo),
      })));
      reviews.push({...entry, photos});
    }
    const blob = new Blob([JSON.stringify({format: 'victory-room-reviews', version: 1, reviews}, null, 2)],
      {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `room-check-reviews-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice(`Exported ${reviews.length} review(s) with their photos.`);
  } catch (error) {
    setNotice(`Could not export. ${error.message}`);
  } finally {
    $('export').disabled = false;
  }
});

async function importReviews(pack) {
  if (pack?.format !== 'victory-room-reviews' || pack.version !== 1 || !Array.isArray(pack.reviews)) {
    throw new Error('Choose a Room Check review export.');
  }
  const updates = new Map();
  for (const review of pack.reviews) {
    if (typeof review?.roomId !== 'string' || !Object.hasOwn(labels, review.decision)
        || typeof review.comment !== 'string' || !Number.isFinite(Date.parse(review.updatedAt))
        || !Array.isArray(review.photos)) throw new Error('The export contains an invalid review.');
    const old = updates.get(review.roomId) || records.get(review.roomId);
    if (old && Date.parse(old.updatedAt) >= Date.parse(review.updatedAt)) continue;
    const photos = [];
    for (const photo of review.photos) {
      const valid = /^data:(image\/[a-z0-9.+-]+|application\/octet-stream);base64,[a-z0-9+/=]+$/i;
      if (typeof photo?.name !== 'string' || typeof photo.data !== 'string' || !valid.test(photo.data)
          || photo.data.length > Math.ceil(maxPhoto * 4 / 3) + 128) {
        throw new Error('The export contains an invalid photo.');
      }
      const blob = await (await fetch(photo.data)).blob();
      photos.push({name: photo.name, modified: photo.modified, blob});
    }
    updates.set(review.roomId, {...review, photos});
  }
  await write('reviews', await Promise.all([...updates.values()].map(packReview)));
  for (const [key, value] of updates) records.set(key, value);
  updateQueue(queue[roomIndex]?.id);
  return updates.size;
}

async function importFile(input, handler) {
  const file = input.files[0];
  if (!file) return;
  input.disabled = true;
  try {
    if (!db) throw new Error('Browser storage is unavailable.');
    await handler(JSON.parse(await file.text()));
  } catch (error) {
    setNotice(`Import failed. ${error.message}`);
  } finally {
    input.disabled = false;
    input.value = '';
  }
}

$('registry-file').addEventListener('change', event => importFile(event.target, async pack => {
  checkRegistry(pack);
  await write('packs', [pack], 'current');
  activate(pack);
  $('return-deck').hidden = !starter;
  setNotice(`Loaded ${pack.rooms.length} cards.`);
}));
$('review-file').addEventListener('change', event => importFile(event.target, async pack => {
  const count = await importReviews(pack);
  setNotice(`Imported ${count} newer review(s).`);
}));

for (const field of ['floor', 'query', 'status-filter']) $(field).addEventListener('input', () => updateQueue());
$('different').addEventListener('click', () => showReview('changed'));
$('matches').addEventListener('click', () => showReview('matches'));
$('note').addEventListener('click', () => showReview());
$('cancel-review').addEventListener('click', () => $('form-dialog').close());
$('next').addEventListener('click', () => move(1));
$('previous').addEventListener('click', () => move(-1));
$('enlarge').addEventListener('click', () => {
  if (performance.now() < ignoreClickUntil) return;
  $('zoom').setAttribute('aria-pressed', 'false');
  $('zoom').textContent = 'Zoom in';
  $('large-image').classList.remove('magnified');
  const current = queue[roomIndex]?.images[imageIndex];
  if (!current) return;
  $('large-image').src = registry.assets[current.asset];
  $('large-image').alt = $('picture').alt;
  $('large-caption').textContent = $('image-caption').textContent;
  $('image-dialog').showModal();
});

$('zoom').addEventListener('click', () => {
  const active = $('large-image').classList.toggle('magnified');
  $('zoom').setAttribute('aria-pressed', String(active));
  $('zoom').textContent = active ? 'Fit image' : 'Zoom in';
  const viewport = $('image-viewport');
  viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
  viewport.scrollTop = (viewport.scrollHeight - viewport.clientHeight) / 2;
});

$('media').addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary) return;
  gesture = {id: event.pointerId, x: event.clientX, y: event.clientY};
});
$('media').addEventListener('pointermove', event => {
  if (event.pointerId !== gesture?.id) return;
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (Math.abs(dx) < 24 || Math.abs(dx) < 1.3 * Math.abs(dy)) return;
  $('media').setPointerCapture(event.pointerId);
  $('picture').style.transform = `translateX(${Math.max(-80, Math.min(80, dx * .25))}px)`;
  $('swipe-feedback').textContent = dx > 0 ? 'Matches' : 'Needs update';
  $('swipe-feedback').style.background = dx > 0 ? 'var(--green)' : 'var(--rust)';
});
function endGesture(event) {
  if (event.pointerId !== gesture?.id) return;
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  gesture = undefined;
  $('picture').style.transform = '';
  $('swipe-feedback').textContent = '';
  if (event.type === 'pointerup' && Math.abs(dx) >= 65 && Math.abs(dx) >= 1.3 * Math.abs(dy)) {
    ignoreClickUntil = performance.now() + 400;
    if (dx > 0) matchBySwipe();
    else showReview('changed');
  }
}
$('media').addEventListener('pointerup', endGesture);
$('media').addEventListener('pointercancel', endGesture);
$('media').addEventListener('pointerleave', event => {
  if (!$('media').hasPointerCapture(event.pointerId)) endGesture(event);
});
document.addEventListener('keydown', event => {
  if (!queue.length || event.defaultPrevented || document.querySelector('dialog[open]')
      || !['ArrowLeft', 'ArrowRight'].includes(event.key)
      || event.target.closest('input, textarea, select, button, a, summary, [contenteditable]')) return;
  event.preventDefault();
  if (event.key === 'ArrowRight') matchBySwipe();
  else showReview('changed');
});

const starter = document.documentElement.dataset.starterRegistry ||
  (document.documentElement.hasAttribute('data-private-registry') ? 'registry.json' : '');

window.addEventListener('hashchange', () => {
  const room = registry?.rooms.find(r => location.hash === '#room-' + r.id);
  if (!room || document.querySelector('dialog[open]')) return;
  $('floor').value = floorKey(room);
  $('query').value = '';
  $('status-filter').value = '';
  updateQueue(room.id);
});

async function start() {
  const embedded = $('embedded-registry');
  try {
    db = await openDatabase();
    const all = await read('reviews');
    records = new Map(all.map(entry => [entry.roomId, unpackReview(entry)]));
    let pack = embedded ? JSON.parse(embedded.textContent) : await read('packs', 'current');
    const bundled = !pack && Boolean(starter);
    if (bundled) {
      const response = await fetch(starter, {cache: 'no-cache'});
      if (!response.ok) throw new Error('Could not load room layouts. Reopen Room Check and try again.');
      pack = await response.json();
    }
    if (pack) activate(checkRegistry(pack, bundled));
    $('return-deck').hidden = !starter || bundled;
    $('return-deck').onclick = async () => {
      try {
        const response = await fetch(starter, {cache: 'no-cache'});
        const fresh = checkRegistry(await response.json(), true);
        const tx = db.transaction('packs', 'readwrite');
        tx.objectStore('packs').delete('current');
        tx.oncomplete = () => {
          $('query').value = '';
          $('status-filter').value = '';
          activate(fresh);
          $('return-deck').hidden = true;
          setNotice('Loaded the latest room layouts. Reviews are unchanged.');
        };
      } catch {
        setNotice('Could not open the latest layouts. Your imported registry is still available.');
      }
    };
  } catch (error) {
    setNotice(`Room Check could not open. ${error.message}`);
  }
}
const appReady = start();
