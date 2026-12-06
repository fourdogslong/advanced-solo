const AdvancedSoloSettings = (() => {
  const storageKey = 'com.example.return_audition.preferences.v1';
  const format = 'advanced-solo-settings';
  const actions = {
    active: 'Advanced Solo',
    latch: 'Latch',
    exclusive: 'X-Or',
    'cycle-mode': 'Cycle Mode · Latch / X-Or',
    'solo-selected': 'Solo',
    'safe-selected': 'Solo Safe',
    toggle: 'Toggle',
    clear: 'Clear All',
    settings: 'Settings',
  };
  const backgrounds = ['default', 'light', 'dark'];
  const midiKey = /^(noteOn|controlChange):([0-9]|1[0-5]):([0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$/;
  const defaults = { format, version: 1, background: 'default', showMessages: false, showTrackList: true, scrollArrange: false, showTrackMeters: true, glowIntensity: 75, midiOutput: '', mappings: {} };

  function validate(data) {
    if (data?.format !== format || data.version !== 1 || !backgrounds.includes(data.background) ||
      typeof data.showMessages !== 'boolean' || typeof data.midiOutput !== 'string' ||
      ['showTrackList', 'scrollArrange', 'showTrackMeters'].some((key) =>
        data[key] !== undefined && typeof data[key] !== 'boolean') ||
      (data.glowIntensity !== undefined && (!Number.isInteger(data.glowIntensity) ||
        data.glowIntensity < 0 || data.glowIntensity > 100)) ||
      !data.mappings || typeof data.mappings !== 'object' || Array.isArray(data.mappings)) {
      throw new Error('Choose a valid Advanced Solo settings backup.');
    }
    const mappings = {};
    const used = new Set();
    for (const [id, binding] of Object.entries(data.mappings)) {
      const keys = typeof binding === 'string' ? binding.split('+') : [];
      if (!Object.hasOwn(actions, id) || keys.length < 1 || keys.length > 2 ||
        keys.some((key) => !midiKey.test(key)) || keys.length !== new Set(keys).size || used.has(binding)) {
        throw new Error('The backup contains an invalid or duplicate MIDI mapping.');
      }
      used.add(binding);
      mappings[id] = binding;
    }
    return { format, version: 1, background: data.background, showMessages: data.showMessages,
      showTrackList: data.showTrackList ?? defaults.showTrackList,
      scrollArrange: data.scrollArrange ?? defaults.scrollArrange,
      showTrackMeters: data.showTrackMeters ?? defaults.showTrackMeters,
      glowIntensity: data.glowIntensity ?? defaults.glowIntensity,
      midiOutput: data.midiOutput, mappings };
  }

  function midiButton(message) {
    const { type, channel, data1, data2 } = message;
    if (!['noteOn', 'noteOff', 'controlChange'].includes(type)) return undefined;
    const key = [type === 'noteOff' ? 'noteOn' : type, channel, data1].join(':');
    if (!midiKey.test(key)) return undefined;
    return { key, pressed: type !== 'noteOff' && data2 >= (type === 'controlChange' ? 64 : 1) };
  }

  function mappedAction(mappings, key, held) {
    const entries = Object.entries(mappings);
    const combo = entries.find(([, binding]) => {
      const [first, second] = binding.split('+');
      return second === key && held.has(first);
    });
    if (combo) return combo[0];
    if (entries.some(([, binding]) => binding.startsWith(key + '+'))) return undefined;
    return entries.find(([, binding]) => binding === key)?.[0];
  }

  function create(elements, invoke) {
    const $ = (id) => document.getElementById(id);
    const dialog = $('settings-dialog');
    const action = $('midi-action');
    const learn = $('midi-learn');
    const combo = $('midi-combo');
    const held = new Set();
    const echoes = new Map();
    let prefs;
    let learning;
    let modifier;
    let stopMidi;
    let devices;
    let sender;
    let feedbackPort;
    let feedback = new Map();
    let feedbackQueue = Promise.resolve();

    try {
      const raw = localStorage.getItem(storageKey);
      prefs = raw ? validate(JSON.parse(raw)) : validate(defaults);
    } catch {
      prefs = validate(defaults);
    }
    for (const [id, label] of Object.entries(actions)) action.add(new Option(label, id));

    function write() {
      try {
        localStorage.setItem(storageKey, JSON.stringify(prefs));
      } catch {
        $('settings-backup-status').textContent = 'Settings changed for this panel. Local storage is unavailable.';
      }
      paint();
      document.dispatchEvent(new Event('advanced-solo-view-preferences'));
      refreshFeedback();
    }

    function describe(binding) {
      return binding.split('+').map((key) => {
        const [kind, channel, number] = key.split(':');
        return `${kind === 'noteOn' ? 'Note' : 'CC'} ${number} · Ch ${Number(channel) + 1}`;
      }).join(' + ');
    }

    function paintGlow(intensity) {
      const alpha = (max) => Math.round(max * intensity / 100).toString(16).padStart(2, '0');
      document.documentElement.style.setProperty('--solo-glow-core', '#ffc249' + alpha(0xd9));
      document.documentElement.style.setProperty('--solo-glow-halo', '#efbe48' + alpha(0xa6));
      $('solo-glow-value').textContent = intensity + '%';
    }

    function paint() {
      document.documentElement.dataset.background = prefs.background;
      document.documentElement.toggleAttribute('data-hide-messages', !prefs.showMessages);
      document.documentElement.toggleAttribute('data-hide-track-list', !prefs.showTrackList);
      document.documentElement.toggleAttribute('data-track-meters', prefs.showTrackMeters);
      $('panel-background').value = prefs.background;
      $('show-messages').checked = prefs.showMessages;
      $('show-track-list').checked = prefs.showTrackList;
      $('scroll-arrange').checked = prefs.scrollArrange;
      $('show-track-meters').checked = prefs.showTrackMeters;
      $('solo-glow').value = prefs.glowIntensity;
      paintGlow(prefs.glowIntensity);
      const binding = prefs.mappings[action.value];
      $('midi-binding').textContent = learning ? (learning === 'combo' && !modifier
        ? 'Hold a MIDI note or CC button.' : 'Press the MIDI control to map.')
        : binding ? describe(binding) : 'No mapping for this action.';
      learn.textContent = learning === 'single' ? 'Cancel Learn' : 'MIDI Learn';
      combo.textContent = learning === 'combo' ? 'Cancel Learn' : 'Learn Combo';
      learn.disabled = combo.disabled = !stopMidi;
      $('midi-clear').disabled = !binding;
    }

    function startLearn(kind) {
      learning = learning === kind ? undefined : kind;
      modifier = undefined;
      paint();
    }

    function receive(message) {
      const button = midiButton(message);
      if (!button) return;
      const { key, pressed } = button;
      if ((echoes.get(key + ':' + message.data2) ?? 0) > performance.now()) return;
      if (!pressed) {
        held.delete(key);
        if (learning === 'combo' && modifier === key) {
          modifier = undefined;
          paint();
        }
        return;
      }
      if (held.has(key)) return;
      held.add(key);
      if (learning) {
        if (learning === 'combo' && !modifier) {
          modifier = key;
          paint();
          return;
        }
        const binding = learning === 'combo' ? modifier + '+' + key : key;
        for (const id of Object.keys(prefs.mappings)) {
          if (prefs.mappings[id] === binding) delete prefs.mappings[id];
        }
        prefs.mappings[action.value] = binding;
        learning = modifier = undefined;
        write();
        return;
      }
      const id = mappedAction(prefs.mappings, key, held);
      if (id) invoke(id);
    }

    function refreshOutputs() {
      const output = $('midi-output');
      const names = new Set((devices?.items ?? []).filter((device) => device.outputPort?.uid.value)
        .map((device) => device.name.value).filter(Boolean));
      output.replaceChildren(new Option('Off', ''));
      for (const name of names) output.add(new Option(name, name));
      if (prefs.midiOutput && !names.has(prefs.midiOutput)) {
        output.add(new Option(prefs.midiOutput + ' (unavailable)', prefs.midiOutput));
      }
      output.value = prefs.midiOutput;
      refreshFeedback();
    }

    async function sendLed(port, key, lit) {
      const [kind, channel, number] = key.split(':');
      const value = lit ? 127 : 0;
      for (const [event, expiry] of echoes) if (expiry <= performance.now()) echoes.delete(event);
      echoes.set(key + ':' + value, performance.now() + 80);
      await sender.sendMidiToOutput(port, (kind === 'noteOn' ? 0x90 : 0xb0) + Number(channel), Number(number), value);
    }

    function refreshFeedback() {
      if (!sender) return;
      feedbackQueue = feedbackQueue.then(async () => {
        const port = prefs.midiOutput && devices.items.find((device) =>
          device.name.value === prefs.midiOutput)?.outputPort;
        if (port !== feedbackPort) {
          if (feedbackPort?.uid.value) {
            for (const [key, lit] of feedback) if (lit) await sendLed(feedbackPort, key, false);
          }
          feedback = new Map();
          feedbackPort = port;
        }
        if (!port?.uid.value) return;
        const desired = new Map();
        for (const [id, binding] of Object.entries(prefs.mappings)) {
          const [first, second] = binding.split('+');
          if (second && !held.has(first)) continue;
          const key = second ?? first;
          if (!second && desired.has(key)) continue;
          desired.set(key, elements[id]?.getAttribute('aria-pressed') === 'true');
        }
        for (const [key, lit] of feedback) if (lit && !desired.has(key)) await sendLed(port, key, false);
        for (const [key, lit] of desired) if (feedback.get(key) !== lit) await sendLed(port, key, lit);
        feedback = desired;
      }).catch(() => { $('midi-status').textContent = 'MIDI LED feedback unavailable.'; });
    }

    async function connect(luna) {
      try {
        devices = luna.midiDevices;
        await devices.load();
        stopMidi = new Luna.MidiInput(luna).listen('all', (message) => {
          receive(message);
          if (Object.values(prefs.mappings).some((binding) => binding.startsWith(midiButton(message)?.key + '+'))) {
            refreshFeedback();
          }
        }, { onGap: () => { held.clear(); modifier = undefined; refreshFeedback(); } });
        sender = new Luna.SendMidi(luna);
        devices.onChange(refreshOutputs);
        $('midi-status').textContent = 'Listening for MIDI.';
      } catch {
        $('midi-status').textContent = 'MIDI input unavailable. Check LUNA’s MIDI settings.';
      }
      refreshOutputs();
      paint();
    }

    const exportDialog = $('settings-export-dialog');
    const exportText = $('settings-export-text');
    const exportStatus = $('settings-export-status');
    const backupFile = $('settings-backup-file');
    const backupStatus = $('settings-backup-status');

    function reportImport(message, error = false) {
      backupStatus.textContent = message;
      backupStatus.toggleAttribute('data-error', error);
    }

    $('settings-close').onclick = () => dialog.close();
    dialog.addEventListener('close', () => { learning = modifier = undefined; paint(); });
    $('panel-background').onchange = (event) => { prefs.background = event.target.value; write(); };
    $('show-messages').onchange = (event) => { prefs.showMessages = event.target.checked; write(); };
    $('show-track-list').onchange = (event) => { prefs.showTrackList = event.target.checked; write(); };
    $('scroll-arrange').onchange = (event) => { prefs.scrollArrange = event.target.checked; write(); };
    $('show-track-meters').onchange = (event) => { prefs.showTrackMeters = event.target.checked; write(); };
    $('solo-glow').oninput = (event) => paintGlow(event.target.valueAsNumber);
    $('solo-glow').onchange = (event) => { prefs.glowIntensity = event.target.valueAsNumber; write(); };
    $('midi-output').onchange = (event) => { prefs.midiOutput = event.target.value; write(); };
    action.onchange = () => { learning = modifier = undefined; paint(); };
    learn.onclick = () => startLearn('single');
    combo.onclick = () => startLearn('combo');
    $('midi-clear').onclick = () => { delete prefs.mappings[action.value]; write(); };
    $('export-settings').onclick = () => {
      exportText.value = JSON.stringify(prefs, null, 2);
      exportStatus.textContent = '';
      exportDialog.showModal();
    };
    $('import-settings').onclick = () => {
      reportImport('');
      backupFile.value = '';
      backupFile.click();
    };
    backupFile.onchange = async () => {
      const file = backupFile.files[0];
      if (!file) return;
      backupFile.value = '';
      try {
        prefs = validate(JSON.parse(await file.text()));
        learning = modifier = undefined;
        reportImport('Settings and MIDI mappings restored.');
        write();
        refreshOutputs();
      } catch (error) {
        reportImport(error instanceof SyntaxError ? 'The settings backup is invalid JSON.' : error.message, true);
      }
    };
    $('copy-settings').onclick = async () => {
      try {
        if (!navigator.clipboard) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(exportText.value);
        exportStatus.textContent = 'Settings copied.';
      } catch {
        exportText.focus();
        exportText.select();
        exportStatus.textContent = 'Press Command+C or Ctrl+C to copy.';
      }
    };

    paint();
    return { connect, refreshFeedback, get view() { return prefs; }, toggle: () => {
      if (exportDialog.open) exportDialog.close();
      else if (dialog.open) dialog.close();
      else dialog.showModal();
    } };
  }

  return { create, validate, midiButton, mappedAction };
})();
globalThis.AdvancedSoloSettings = AdvancedSoloSettings;
