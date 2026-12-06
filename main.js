const $ = (id) => document.getElementById(id);
const operations = {
  active: (current) => current.setEnabled(!current.enabled && !hasRecovery(current)),
  latch: (current) => current.setSoloMode('latching'),
  exclusive: (current) => current.setSoloMode('exclusive'),
  'solo-selected': (current) => current.toggleSelected(false),
  'safe-selected': (current) => current.toggleSelected(true),
  clear: (current) => current.clearAllSolo(),
  toggle: (current) => current.toggleAllSolo(),
};
const elements = Object.fromEntries([...Object.keys(operations), 'settings'].map((id) => [id, $(id)]));
const settings = AdvancedSoloSettings.create({ ...elements, 'cycle-mode': elements.exclusive }, invoke);
let controller;
let session;
let unwatchMode = () => {};
let binding = Promise.resolve();
let busy = false;

function show(message) {
  const status = $('status');
  status.textContent = message;
  status.toggleAttribute('data-error', /incomplete|failed|error|timeout|refused|unavailable/i.test(message));
}

function hasRecovery(current) {
  return current.store.value('mix', 'originals').value || current.childSolos.value?.length ||
    current.store.value('mix', 'restoreExclusive').value;
}

const trackList = $('track-list');
const trackItems = $('track-list-items');
const trackNodes = new Map();
const trackTypes = {
  audio: ['icon_track_default_audio.webp', 'Audio'],
  instrument: ['icon_track_default_instrument.webp', 'Instrument'],
  midi: ['icon_track_default_instrument.webp', 'MIDI'],
  bus: ['icon_track_default_bus.webp', 'Bus'],
};
let focusedTrackId;


const visibleMeterRows = new Map();
const activeMeters = new Map();
const visibleRows = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const id = entry.target.dataset.trackId;
      if (entry.isIntersecting && trackNodes.has(id)) visibleMeterRows.set(id, entry.target);
      else visibleMeterRows.delete(id);
    }
    syncTrackMeters();
  }, { root: trackItems }) : undefined;
let meterFrame;
let meterWatchdog;
let lastMeterFrame = 0;
let lastMeterPaint = 0;

function releaseMeter(id) {
  const current = activeMeters.get(id);
  if (!current) return;
  current.stop();
  for (const fill of current.fills) fill.style.removeProperty('--meter-level');
  activeMeters.delete(id);
}

function meterFrameStep(now) {
  lastMeterFrame = now;
  for (const [id, node] of visibleMeterRows) {
    if (activeMeters.has(id)) continue;
    const channel = session?.tracks.byId(id) ?? session?.buses.byId(id);
    if (!channel) continue;
    const meter = channel.meter;
    const fills = node.querySelectorAll('.track-meter i');
    const current = { fills, levels: [], rendered: Array(fills.length).fill(0), updated: 0 };
    current.stop = meter.onChange(() => {
      current.levels = meter.level.value ?? [];
      current.updated = performance.now();
    });
    activeMeters.set(id, current);
  }
  if (now - lastMeterPaint >= 66) {
    lastMeterPaint = now;
    for (const current of activeMeters.values()) {
      const stale = now - current.updated > 300;
      current.fills.forEach((fill, index) => {
        const raw = current.levels[index];
        const level = stale || !Number.isFinite(raw) ? 0 : Math.min(1, Math.max(0, raw));
        if (level === current.rendered[index]) return;
        current.rendered[index] = level;
        fill.style.setProperty('--meter-level', String(level));
      });
    }
  }
  meterFrame = requestAnimationFrame(meterFrameStep);
}

function syncTrackMeters() {
  const running = settings.view.showTrackList && settings.view.showTrackMeters &&
    controller && !document.hidden && visibleMeterRows.size;
  for (const id of activeMeters.keys()) if (!running || !visibleMeterRows.has(id)) releaseMeter(id);
  if (running && meterFrame === undefined) {
    lastMeterFrame = performance.now();
    meterFrame = requestAnimationFrame(meterFrameStep);
    // LUNA can keep the add-on running with its panel closed. Release meters when
    // the web view stops drawing, even if the host does not send visibilitychange.
    meterWatchdog = setInterval(() => {
      if (performance.now() - lastMeterFrame > 500) {
        for (const id of activeMeters.keys()) releaseMeter(id);
      }
    }, 400);
  } else if (!running && meterFrame !== undefined) {
    cancelAnimationFrame(meterFrame);
    clearInterval(meterWatchdog);
    meterFrame = meterWatchdog = undefined;
  }
}

document.addEventListener('advanced-solo-view-preferences', syncTrackMeters);
document.addEventListener('visibilitychange', syncTrackMeters);

function flashButton(button) {
  const flash = document.createElement('span');
  flash.className = 'solo-button-flash';
  flash.setAttribute('aria-hidden', 'true');
  button.append(flash);
  setTimeout(() => flash.remove(), 180);
}

function paintTrackList(rows = []) {
  const currentIds = new Set(rows.map((row) => row.id));
  for (const [id, node] of trackNodes) {
    if (!currentIds.has(id)) {
      visibleRows?.unobserve(node.item);
      visibleMeterRows.delete(id);
      releaseMeter(id);
      node.item.remove();
      trackNodes.delete(id);
    }
  }
  rows.forEach((row, index) => {
    let node = trackNodes.get(row.id);
    if (!node) {
      const item = document.createElement('li');
      const disclosure = document.createElement('button');
      const select = document.createElement('button');
      const name = document.createElement('span');
      const count = document.createElement('span');
      const tree = document.createElement('span');
      const type = document.createElement('img');
      const visibility = document.createElement('button');
      const meter = document.createElement('span');
      name.className = 'track-name';
      meter.className = 'track-meter';
      meter.setAttribute('aria-hidden', 'true');
      item.dataset.trackId = row.id;
      disclosure.type = select.type = visibility.type = 'button';
      tree.className = 'track-tree';
      tree.setAttribute('aria-hidden', 'true');
      type.className = 'track-type';
      visibility.className = 'track-visibility';
      visibility.onclick = () => controller?.toggleTrackVisibility(row.id);
      disclosure.className = 'track-disclosure';
      select.className = 'track-select';
      count.className = 'track-solo-count';
      disclosure.onclick = () => controller?.toggleTrackFolder(row.id);
      select.onclick = async () => {
        if (!controller || busy) return;
        busy = true;
        try {
          await controller.toggleTrackSolo(row.id, settings.view.scrollArrange);
        } finally {
          busy = false;
        }
      };
      select.append(name, count);
      item.append(tree, disclosure, select, meter, type, visibility);
      node = { item, disclosure, select, name, count, meter, type, visibility };
      trackNodes.set(row.id, node);
      visibleRows?.observe(item);
    }
    if (node.name.textContent !== row.name) node.name.textContent = row.name;
    node.item.style.setProperty('--folder-depth', Math.min(row.depth, 7));
    const color = typeof row.color === 'number' && (row.color >>> 24)
      ? `#${(row.color & 0xffffff).toString(16).padStart(6, '0')}` : '';
    node.item.style.setProperty('--track-color', color || '#59636a');
    node.item.toggleAttribute('data-selected', row.selected);
    node.item.toggleAttribute('data-track-hidden', row.hidden);
    const [asset, label] = row.type === 'folder'
      ? [row.collapsed ? 'icon_track_folder_closed.webp' : 'icon_track_folder_open.webp', 'Folder']
      : trackTypes[row.type] ?? [null, 'Track'];
    if (asset) {
      const source = 'track-icons/' + asset;
      if (node.type.getAttribute('src') !== source) node.type.src = source;
    }
    node.type.hidden = !asset;
    node.type.alt = label;
    node.type.title = label;
    node.visibility.setAttribute('aria-pressed', String(!row.hidden));
    node.visibility.setAttribute('aria-label', `Show ${row.name} in LUNA`);
    node.visibility.title = `${row.hidden ? 'Show' : 'Hide'} ${row.name} in LUNA`;
    const meterCount = row.stereo ? 2 : 1;
    if (node.meter.childElementCount !== meterCount) {
      releaseMeter(row.id);
      node.meter.replaceChildren(...Array.from({ length: meterCount }, () => {
        const channel = document.createElement('span');
        channel.append(document.createElement('i'));
        return channel;
      }));
    }
    node.select.setAttribute('aria-pressed', String(row.soloed));
    node.select.setAttribute('aria-label', `Solo ${row.name}`);
    node.select.title = row.following ? `${row.name} follows a folder solo` : `Select and toggle Solo for ${row.name}`;
    node.disclosure.hidden = !row.folder;
    if (row.folder) {
      node.disclosure.textContent = row.collapsed ? '▸' : '▾';
      node.disclosure.setAttribute('aria-expanded', String(!row.collapsed));
      node.disclosure.setAttribute('aria-label', `${row.collapsed ? 'Expand' : 'Collapse'} ${row.name}`);
    }
    node.count.hidden = !row.soloedChildren;
    node.count.textContent = row.soloedChildren ? String(row.soloedChildren) : '';
    if (row.soloedChildren) node.count.title = `${row.soloedChildren} soloed inside`;
    const position = trackItems.children[index];
    if (position !== node.item) trackItems.insertBefore(node.item, position ?? null);
  });
  $('track-list-empty').hidden = rows.length > 0;
  const focused = rows.find((row) => row.focused)?.id;
  if (focused && focused !== focusedTrackId) {
    const item = trackNodes.get(focused).item;
    if (item.offsetHeight) {
      const bounds = item.getBoundingClientRect();
      const viewport = trackItems.getBoundingClientRect();
      if (bounds.top < viewport.top) trackItems.scrollTop += bounds.top - viewport.top;
      else if (bounds.bottom > viewport.bottom) trackItems.scrollTop += bounds.bottom - viewport.bottom;
    }
  }
  focusedTrackId = focused;
  syncTrackMeters();
}

function render() {
  for (const id of Object.keys(operations)) elements[id].disabled = !controller;
  if (!controller) return;
  if (!controller.changingSoloMode) {
    const mode = controller.session.soloMode.value;
    elements.latch.setAttribute('aria-pressed', String(mode !== 'exclusive'));
    elements.exclusive.setAttribute('aria-pressed', String(mode === 'exclusive'));
  }
  const repair = !controller.enabled && hasRecovery(controller);
  elements.active.textContent = repair ? 'Retry restoring Normal Solo' : 'Advanced Solo';
  elements.active.setAttribute('aria-pressed', String(controller.enabled));
  settings.refreshFeedback();
}

async function invoke(id) {
  if (id === 'settings') {
    settings.toggle();
    return;
  }
  if (!controller || busy) return;
  busy = true;
  const cycle = id === 'cycle-mode';
  const button = cycle ? (controller.session.soloMode.value === 'exclusive' ? elements.latch : elements.exclusive)
    : elements[id];
  if (id !== 'active') flashButton(button);
  try {
    await (cycle ? controller.setSoloMode() : operations[id](controller));
  } finally {
    busy = false;
    render();
  }
}

for (const [id, element] of Object.entries(elements)) element.onclick = () => invoke(id);

async function connect() {
  let luna;
  for (;;) {
    try {
      luna = await Luna.connect();
      break;
    } catch (error) {
      show(error instanceof Luna.NotRunning ? 'Waiting for LUNA…' : error.message);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  const bind = () => {
    binding = binding.then(async () => {
      const next = luna.sessions.current();
      if (next === session && controller) return;
      const old = controller;
      controller = undefined;
      paintTrackList();
      trackList.hidden = true;
      unwatchMode();
      render();
      if (old) await old.close();
      session = next;
      if (!session) return show('Open a LUNA session.');
      await session.ready();
      const current = new AddOnLogic.SoloMode(session, show, paintTrackList);
      await current.init();
      controller = current;
      trackList.hidden = false;
      syncTrackMeters();
      unwatchMode = session.soloMode.onChange(render);
      render();
    }).catch((error) => show(error.message));
  };
  luna.sessions.focused.onChange(bind);
  luna.sessions.items.onChange(bind);
  bind();
  await settings.connect(luna);
}

connect().catch((error) => show(error.message));
