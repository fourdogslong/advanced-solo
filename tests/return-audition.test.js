import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Luna } = process.env.LUNA_SDK_PATH
  ? require(resolve(process.env.LUNA_SDK_PATH))
  : await import('@uaudio/luna-builder-sdk');
globalThis.Luna = Luna;
await import('../logic.js');
const { plan, SoloMode } = globalThis.AddOnLogic;

test('only cuts dry output for a folder feeding a soloed FX return', () => {
  const dry = { busUid: 'master', uid: 'dry' };
  const folder = { id: 'folder', bus: true, solo: false, safe: false, main: [dry], sends: ['verb'] };
  const verb = { id: 'verb', bus: true, solo: true, safe: false, main: [], sends: [] };
  assert.deepEqual(plan([folder, verb], new Set(['master', 'verb'])),
    [{ id: 'folder', cut: [dry], enableSafe: true }]);
  assert.deepEqual(plan([folder, { ...verb, solo: false }], new Set(['master', 'verb'])), []);
});

async function fixture(t) {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Routing Test', tracks: ['Drums', 'Vocal'] });
  engine.addBus('abc', 'folder', { name: 'Drums Folder', busType: 'aux' });
  engine.addBus('abc', 'verb', { name: 'Reverb', busType: 'aux' });
  engine.addControl('/sessions/abc/buses/folder/controls/solo_safe', 'solo_safe', {
    discrete: true, value: 0, real: false, str: 'false', automatable: false,
  });
  const luna = await Luna.connect({ port_: engine.port() });
  t.after(() => luna.close());
  const session = await luna.session();
  await session.ready();
  const drums = session.tracks.byId('Drums');
  const vocal = session.tracks.byId('Vocal');
  const folder = session.buses.byId('folder');
  const verb = session.buses.byId('verb');
  const main = session.master;
  for (const channel of [drums, vocal, folder, verb]) {
    engine.setValue(channel.main.path, "assignments", []);
  }
  await engine.settled();

  await drums.main.assign(folder.id);
  await vocal.main.assign(main.id);
  await folder.main.assign(main.id);
  await verb.main.assign(main.id);
  const send = folder.outputs.byId('send_0');
  await send.assign(verb.id);
  return { engine, session, drums, vocal, folder, verb, main, send };
}

test('Normal clears solo-safe and restores dry routing even with the return still soloed', async (t) => {
  const { session, folder, verb, main, send } = await fixture(t);
  await send.enabled.real.set(true);
  const messages = [];
  const mode = new SoloMode(session, (message) => messages.push(message));
  await mode.init();
  await mode.setEnabled(true);
  await verb.controls.byId('solo').real.set(true);
  await mode.schedule();
  assert.equal(folder.main.assigned, false, messages.at(-1));
  assert.equal(folder.controls.byId('solo_safe').on, true);
  await mode.setEnabled(false);
  assert.equal(folder.main.busUid.value, main.id);
  assert.equal(folder.controls.byId('solo_safe').on, false);
  assert.equal(send.busUid.value, verb.id);
  assert.equal(verb.controls.byId('solo').on, true);
  assert.equal(mode.store.value('mix', 'originals').value, undefined);
  assert.equal(mode.store.value('mode', 'enabled').value, false);
  await mode.schedule();
  assert.equal(folder.main.busUid.value, main.id);
  assert.equal(messages.at(-1), 'Normal Solo is active.');
  await mode.close();
});

test('a pending Solo press cannot apply a routing edit after Normal is selected', async (t) => {
  const { session, folder, verb, main, send } = await fixture(t);
  await send.enabled.real.set(true);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setEnabled(true);
  await verb.controls.byId('solo').real.set(true);
  const queued = mode.schedule();
  await mode.setEnabled(false);
  await queued;
  assert.equal(folder.main.busUid.value, main.id);
  assert.equal(folder.controls.byId('solo_safe').on, false);
  assert.equal(mode.store.value('mix', 'originals').value, undefined);
  await mode.close();
});

test('clearing native Solo restores routing and preserves existing solo-safe', async (t) => {
  const { session, folder, verb, main, send } = await fixture(t);
  await send.enabled.real.set(true);
  const folderSafe = folder.controls.byId('solo_safe');
  const returnSolo = verb.controls.byId('solo');
  await folderSafe.real.set(true);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setEnabled(true);
  await returnSolo.real.set(true);
  await mode.schedule();
  assert.equal(folder.main.assigned, false);
  await returnSolo.real.set(false);
  await mode.schedule();
  assert.equal(folder.main.busUid.value, main.id);
  assert.equal(folderSafe.on, true);
  assert.equal(mode.store.value('mode', 'enabled').value, true);
  await mode.close();
});

test('folder Solo follows its child return, keeps the dry path, and releases only owned solos', async (t) => {
  const { engine, session, folder, verb, main, send } = await fixture(t);
  engine.setValue(folder.path, 'folder_mode', 'summing');
  engine.setValue(verb.path, 'folder_uid', folder.id);
  await engine.settled();
  await send.enabled.real.set(true);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setEnabled(true);
  const folderSolo = folder.controls.byId('solo');
  const returnSolo = verb.controls.byId('solo');
  await folderSolo.real.set(true);
  await mode.schedule();
  await mode.pending;
  assert.equal(returnSolo.on, true);
  assert.equal(folder.main.busUid.value, main.id);
  assert.deepEqual(mode.childSolos.value, [verb.id]);
  await folderSolo.real.set(false);
  await mode.schedule();
  await mode.pending;
  assert.equal(returnSolo.on, false);

  await returnSolo.real.set(true);
  await folderSolo.real.set(true);
  await mode.schedule();
  await mode.setEnabled(false);
  assert.equal(returnSolo.on, true);
  assert.equal(folderSolo.on, true);
  await mode.close();
});

test('X-Or groups the folder with its return and restores the selected Solo mode', async (t) => {
  const { engine, session, folder, verb, send } = await fixture(t);
  engine.setValue(folder.path, 'folder_mode', 'summing');
  engine.setValue(verb.path, 'folder_uid', folder.id);
  await engine.settled();
  await session.soloMode.set('exclusive');
  await send.enabled.real.set(true);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setEnabled(true);
  await folder.controls.byId('solo').real.set(true);
  await mode.schedule();
  assert.equal(folder.controls.byId('solo').on, true);
  assert.equal(verb.controls.byId('solo').on, true);
  assert.equal(session.soloMode.value, 'exclusive');
  await mode.setEnabled(false);
  assert.equal(verb.controls.byId('solo').on, false);
  assert.equal(folder.controls.byId('solo').on, true);
  assert.equal(session.soloMode.value, 'exclusive');
  await mode.close();
});

test('a followed return keeps a nested external folder send alive without its dry output', () => {
  const row = (id, main, sends = [], fields = {}) => ({
    id, bus: true, solo: false, safe: false, sends,
    main: main ? [{ busUid: main, uid: id + '-main' }] : [], ...fields,
  });
  const rows = [
    row('FOLDER 2', 'master'),
    row('FOLDER 1', 'FOLDER 2', ['Verb']),
    row('FOLDER', 'FOLDER 1'),
    row('FOLDER 3', 'master', ['Verb'], { solo: true, folder: true }),
    row('Verb', 'FOLDER 3'),
  ];
  assert.deepEqual(plan(rows, new Set(['master', ...rows.map((x) => x.id)]), new Set(['Verb'])), [{
    id: 'FOLDER 1', cut: rows[1].main, enableSafe: true,
  }]);
});

test('Toggle Solo remembers multiple solos across passes and Clear All discards the selection', async (t) => {
  const { session, drums, vocal, verb } = await fixture(t);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setSoloMode('latching');
  await drums.solo.real.set(true);
  await vocal.solo.real.set(true);
  await mode.toggleAllSolo();
  assert.equal(drums.solo.on, false);
  assert.equal(vocal.solo.on, false);
  await mode.setSoloMode('exclusive');
  await mode.toggleAllSolo();
  assert.equal(drums.solo.on, true);
  assert.equal(vocal.solo.on, true);
  assert.equal(verb.controls.byId('solo').on, false);
  assert.equal(session.soloMode.value, 'exclusive');
  await mode.clearAllSolo();
  await mode.toggleAllSolo();
  assert.equal(drums.solo.on, false);
  assert.equal(vocal.solo.on, false);
  assert.equal(session.soloMode.value, 'exclusive');
  await mode.close();
});

test('Toggle Solo recalls the folder and rebuilds the child return solo', async (t) => {
  const { engine, session, folder, verb, send } = await fixture(t);
  engine.setValue(folder.path, 'folder_mode', 'summing');
  engine.setValue(verb.path, 'folder_uid', folder.id);
  await engine.settled();
  await send.enabled.real.set(true);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await mode.setEnabled(true);
  await folder.controls.byId('solo').real.set(true);
  await mode.schedule();
  await mode.pending;
  await mode.toggleAllSolo();
  assert.deepEqual(mode.store.value('mode', 'rememberedSolos').value, [folder.id]);
  assert.equal(folder.controls.byId('solo').on, false);
  assert.equal(verb.controls.byId('solo').on, false);
  await mode.toggleAllSolo();
  await mode.schedule();
  await mode.pending;
  assert.equal(folder.controls.byId('solo').on, true);
  assert.equal(verb.controls.byId('solo').on, true);
  await mode.close();
});

test('selected Solo and Solo Safe toggle only the selected channel controls', async (t) => {
  const { session, drums, vocal, folder } = await fixture(t);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await session.context.selectionTracks.set([drums.id, folder.id]);
  await mode.toggleSelected(false);
  assert.equal(drums.solo.on, true);
  assert.equal(folder.controls.byId('solo').on, true);
  assert.equal(vocal.solo.on, false);
  await mode.toggleSelected(false);
  assert.equal(drums.solo.on, false);
  assert.equal(folder.controls.byId('solo').on, false);
  await mode.toggleSelected(true);
  assert.equal(folder.controls.byId('solo_safe').on, true);
  await mode.toggleSelected(true);
  assert.equal(folder.controls.byId('solo_safe').on, false);
  await mode.close();
});

test('Cycle Mode flips the native mode each time and reads the latest session value', async (t) => {
  const { session } = await fixture(t);
  const mode = new SoloMode(session, () => {});
  await mode.init();
  await session.soloMode.set('latching');
  await mode.setSoloMode();
  assert.equal(session.soloMode.value, 'exclusive');
  await mode.setSoloMode();
  assert.equal(session.soloMode.value, 'latching');
  await session.soloMode.set('exclusive');
  await mode.setSoloMode();
  assert.equal(session.soloMode.value, 'latching');
  await mode.close();
});

test('track list reflects native solos, follows folder order, and toggles individual channels', async (t) => {
  const { engine, session, drums, vocal, folder, verb, send } = await fixture(t);
  engine.setValue(session.context.path, 'collapsed_folders', []);
  engine.setValue(session.context.path, 'hidden_tracks', []);
  engine.setValue(folder.path, 'folder_mode', 'summing');
  engine.setValue(verb.path, 'folder_uid', folder.id);
  engine.setValue(vocal.path, 'stem_format', 'stereo');
  engine.setValue(drums.path, 'stem_format', 'mono');
  await engine.settled();
  await send.enabled.real.set(true);
  const updates = [];
  const mode = new SoloMode(session, () => {}, (rows) => updates.push(rows));
  await mode.init();
  await mode.setEnabled(true);
  const row = (id) => mode.trackList().find((track) => track.id === id);
  assert.equal(row(verb.id).depth, 1);
  assert.equal(row(vocal.id).stereo, true);
  assert.equal(row(drums.id).stereo, false);
  assert.ok(mode.trackList().findIndex((track) => track.id === folder.id) <
    mode.trackList().findIndex((track) => track.id === verb.id));
  await mode.toggleTrackSolo(folder.id, true);
  await mode.schedule();
  await mode.pending;
  assert.equal(row(folder.id).soloed, true);
  assert.equal(row(folder.id).selected, true);
  assert.equal(row(verb.id).following, true);
  await mode.toggleTrackFolder(folder.id);
  assert.ok(session.context.collapsedFolders.value?.includes(folder.id));
  assert.equal(row(verb.id), undefined);
  assert.equal(row(folder.id).soloedChildren, 1);
  await mode.toggleTrackFolder(folder.id);
  assert.equal(row(verb.id).following, true);
  await mode.toggleTrackSolo(folder.id, true);
  await mode.schedule();
  await mode.pending;
  assert.equal(row(verb.id).soloed, false);
  await drums.solo.real.set(true);
  assert.equal(updates.at(-1).find((track) => track.id === drums.id).soloed, true);
  await mode.toggleTrackVisibility(vocal.id);
  assert.equal(row(vocal.id).hidden, true);
  assert.equal(vocal.solo.on, false);
  await mode.toggleTrackSolo(vocal.id);
  assert.equal(row(vocal.id).hidden, true);
  assert.equal(row(vocal.id).focused, false);
  assert.equal(vocal.solo.on, true);
  await mode.toggleTrackSolo(vocal.id, true);
  assert.equal(vocal.solo.on, false);
  await mode.toggleTrackSolo(vocal.id, true);
  assert.equal(row(vocal.id).hidden, false);
  assert.equal(row(vocal.id).focused, true);
  assert.equal(vocal.solo.on, true);
  assert.equal(drums.solo.on, true);
  await mode.close();
});
