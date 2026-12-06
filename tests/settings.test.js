import assert from 'node:assert/strict';
import { test } from 'node:test';
await import('../settings.js');
const { validate, midiButton, mappedAction } = globalThis.AdvancedSoloSettings;

test('settings backup restores background, messages, feedback output and MIDI bindings', () => {
  const backup = {
    format: 'advanced-solo-settings', version: 1, background: 'dark',
    showMessages: false, showTrackList: false, scrollArrange: true, showTrackMeters: false, glowIntensity: 90, midiOutput: 'Controller',
    mappings: { active: 'noteOn:0:10', clear: 'noteOn:0:20+controlChange:2:127' },
  };
  assert.deepEqual(validate(JSON.parse(JSON.stringify(backup))), backup);
  const { showTrackList, scrollArrange, showTrackMeters, glowIntensity, ...olderBackup } = backup;
  assert.equal(validate(olderBackup).showTrackList, true);
  assert.equal(validate(olderBackup).scrollArrange, false);
  assert.equal(validate(olderBackup).showTrackMeters, true);
  assert.equal(validate(olderBackup).glowIntensity, 75);
  assert.equal(validate({ ...backup, glowIntensity: 0 }).glowIntensity, 0);
  assert.throws(() => validate({ ...backup, glowIntensity: 101 }), /valid/);
  assert.deepEqual(validate({ ...backup, accent: '#42a5b5' }), backup);
  assert.throws(() => validate({ ...backup, showTrackList: 'false' }), /valid/);
  assert.throws(() => validate({ ...backup, mappings: { active: 'noteOn:0:128' } }), /invalid/);
  assert.throws(() => validate({ ...backup, mappings: { active: 'noteOn:0:1', latch: 'noteOn:0:1' } }), /duplicate/);
});

test('MIDI combo overrides its single trigger while the modifier is held', () => {
  const mappings = { toggle: 'controlChange:2:30', clear: 'noteOn:0:20+controlChange:2:30' };
  assert.equal(mappedAction(mappings, 'controlChange:2:30', new Set()), 'toggle');
  assert.equal(mappedAction(mappings, 'controlChange:2:30', new Set(['noteOn:0:20'])), 'clear');
  assert.equal(midiButton({ type: 'noteOff', channel: 0, data1: 20, data2: 100 }).pressed, false);
  assert.equal(midiButton({ type: 'controlChange', channel: 2, data1: 30, data2: 63 }).pressed, false);
  assert.equal(midiButton({ type: 'controlChange', channel: 2, data1: 30, data2: 64 }).pressed, true);
});

test('a Cycle Mode mapping round-trips and dispatches like the other MIDI actions', () => {
  const data = validate({ format: 'advanced-solo-settings', version: 1, background: 'default',
    showMessages: true, midiOutput: '', mappings: { 'cycle-mode': 'noteOn:0:62' } });
  assert.equal(mappedAction(data.mappings, 'noteOn:0:62', new Set()), 'cycle-mode');
});
