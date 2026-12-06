const AddOnLogic = (() => {
  function auxes(session) {
    return session.buses.items.filter((bus) => bus.busType.value === 'aux');
  }

  function solo(channel) {
    return channel.controls.items.find((control) => control.controlType.value === 'solo');
  }

  function safe(channel) {
    return channel.controls.items.find((control) => control.controlType.value === 'solo_safe');
  }

  async function snapshot(session) {
    const buses = auxes(session);
    const channels = [...session.tracks.items, ...buses];
    await Promise.all(channels.map(async (channel) => {
      await Promise.all([channel.controls.load(), channel.outputs.load(), channel.main.loadDestinations()]);
      await Promise.all(channel.outputs.items.filter((output) => output.isSend && output.assigned)
        .map((output) => output.controls.load()));
    }));
    return channels.map((channel) => ({
      id: channel.id,
      bus: buses.includes(channel),
      folder: channel.isFolder === true,
      parent: channel.folderUid.value,
      solo: solo(channel)?.on === true,
      safe: safe(channel) ? safe(channel).on : undefined,
      main: (channel.main.destinations.value ?? []).filter((route) => route.busUid && !route.error),
      sends: channel.outputs.items.filter((output) => output.isSend && output.assigned &&
        output.enabled.on && !output.mute.on)
        .flatMap((output) => (output.assignments.value ?? []).filter((route) => !route.connection_error)
          .map((route) => route.value)),
    }));
  }

  function plan(rows, knownBuses, followed = new Set()) {
    const fed = new Set(rows.flatMap((row) => row.sends));
    const returns = new Set(rows.filter((row) => row.bus && row.solo && fed.has(row.id)).map((row) => row.id));
    const others = rows.filter((row) => row.solo && !returns.has(row.id));
    const reachable = new Set(others.map((row) => row.id));
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of reachable) {
      for (const route of byId.get(id)?.main ?? []) reachable.add(route.busUid);
    }
    // A soloed folder keeps its own dry signal. A followed return can also
    // receive a bus outside that dry path, which LUNA's native folder solo mutes.
    const dryInputs = new Set(others.map((row) => row.id));
    const inputsByBus = new Map();
    for (const row of rows) {
      for (const route of row.main) {
        if (!inputsByBus.has(route.busUid)) inputsByBus.set(route.busUid, []);
        inputsByBus.get(route.busUid).push(row.id);
      }
    }
    for (const id of dryInputs) {
      for (const source of inputsByBus.get(id) ?? []) dryInputs.add(source);
    }
    const external = (row) => !dryInputs.has(row.id) && !reachable.has(row.id) &&
      row.sends.some((destination) => followed.has(destination));
    const feeders = rows.filter((row) => row.bus && !row.solo && (external(row) ||
      (row.sends.some((destination) => returns.has(destination)) &&
      (others.length === 0 || reachable.has(row.id)))));
    const retained = new Set([...returns, ...followed, ...feeders.map((row) => row.id)]);
    return feeders.flatMap((row) => {
      const cut = row.main.filter((route) => !retained.has(route.busUid));
      if (row.safe === undefined || cut.some((route) => !knownBuses.has(route.busUid))) return [];
      const enableSafe = (external(row) || others.length === 0) && row.safe === false;
      return cut.length || enableSafe ? [{ id: row.id, cut, enableSafe }] : [];
    });
  }

  function childReturns(rows, owned) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const fed = new Set(rows.flatMap((row) => row.sends));
    const folders = new Set(rows.filter((row) => row.folder && row.solo && !owned.has(row.id))
      .map((row) => row.id));

    return rows.filter((row) => {
      if (!row.bus || row.folder || !fed.has(row.id)) return false;
      const visited = new Set();
      let parent = row.parent;
      while (parent && !visited.has(parent)) {
        if (folders.has(parent)) return true;
        visited.add(parent);
        parent = byId.get(parent)?.parent;
      }
      return false;
    }).map((row) => row.id);
  }

  class SoloMode {
    constructor(session, report, observe = () => {}) {
      this.session = session;
      this.report = report;
      this.observe = observe;
      this.store = session.storage.context('com.example.return_audition.native');
      this.enabled = false;
      this.closed = false;
      this.pending = Promise.resolve();
      this.release = [];
      this.unwatch = [];
      this.revision = 0;
    }

    async init() {
      await this.store.load();
      await this.restore();
      await this.clearChildSolos();
      await this.restoreSoloMode();
      this.enabled = this.store.value('mode', 'enabled').value === true;
      await this.watch();
      for (const prop of [this.childSolos, this.session.context.collapsedFolders,
        this.session.context.hiddenTracks, this.session.context.selectionTracks,
        this.session.context.lastSelectedTrack]) {
        this.release.push(prop.onChange(() => this.publishTrackList()));
      }
      for (const collection of [this.session.tracks, this.session.buses]) {
        this.release.push(collection.onChange(() => this.schedule(true)));
      }
      this.release.push(this.session.soloMode.onChange(() => {
        if (!this.changingSoloMode) this.schedule();
      }));
      await this.schedule();
    }

    async watch() {
      for (const unwatch of this.unwatch.splice(0)) unwatch();
      const tracked = new Set([...this.session.tracks.items, ...auxes(this.session)]);
      const byId = new Map([...tracked, ...this.session.buses.items].map((channel) => [channel.id, channel]));
      const channels = [...byId.values()];
      await Promise.all(channels.map((channel) => channel.controls.load()));
      if (this.closed) return;
      for (const channel of channels) {
        const control = solo(channel);
        if (control) this.unwatch.push(control.real.onChange(() => {
          this.publishTrackList();
          if (tracked.has(channel)) this.schedule();
        }));
        this.unwatch.push(channel.name.onChange(() => this.publishTrackList()),
          channel.color.onChange(() => this.publishTrackList()),
          channel.stemFormat.onChange(() => this.publishTrackList()),
          channel.order.onChange(() => this.publishTrackList()),
          channel.folderUid.onChange(() => {
            this.publishTrackList();
            if (tracked.has(channel)) this.schedule();
          }));
        if (channel.folderMode) this.unwatch.push(channel.folderMode.onChange(() => this.publishTrackList()));
      }
      this.publishTrackList();
    }

    trackChannels() {
      return [...this.session.visibleTracks, ...auxes(this.session)];
    }

    trackList() {
      const owned = new Set(this.childSolos.value ?? []);
      const context = this.session.context;
      const selected = new Set(context.selectionTracks.value ?? []);
      const hidden = new Set(context.hiddenTracks.value ?? []);
      const collapsed = new Set(context.collapsedFolders.value ?? []);
      const tree = Luna.folderTree(this.trackChannels());
      return tree.visibleRows({ collapsed: [...collapsed] })
        .flatMap(({ id, depth, isFolder, childIds, channel }) => {
          const control = solo(channel);
          const closed = collapsed.has(id);
          return control ? [{
            id, depth, name: channel.name.value ?? id, color: channel.color.value,
            type: isFolder ? 'folder' : channel.busType ? 'bus' : channel.trackType.value,
            hidden: hidden.has(id), focused: context.lastSelectedTrack.value === id,
            stereo: channel.stemFormat.value === 'stereo',
            folder: isFolder && childIds.length > 0, collapsed: closed,
            selected: selected.has(id), soloed: control.on, following: control.on && owned.has(id),
            soloedChildren: isFolder && closed
              ? tree.descendants(id).filter((child) => solo(child.channel)?.on).length : 0,
          }] : [];
        });
    }

    toggleTrackFolder(id) {
      return this.enqueue(async () => {
        if (this.closed) return;
        const row = Luna.folderTree(this.trackChannels()).row(id);
        if (!row?.isFolder || !row.childIds.length) return;
        const prop = this.session.context.collapsedFolders;
        const collapsed = new Set(prop.value ?? []);
        if (!collapsed.delete(id)) collapsed.add(id);
        await prop.set([...collapsed]);
      });
    }

    publishTrackList() {
      if (!this.closed) this.observe(this.trackList());
    }

    async writeTrackVisibility(id, visible) {
      const context = this.session.context;
      const hidden = new Set(context.hiddenTracks.value ?? []);
      if (visible === !hidden.has(id)) return;
      if (visible) hidden.delete(id);
      else hidden.add(id);
      // The engine exposes this property as writable, although SDK 3.1.2 types it as read-only.
      await context.property('hidden_tracks').set([...hidden]);
    }

    toggleTrackVisibility(id) {
      return this.enqueue(async () => {
        if (this.closed || !this.trackChannels().some((channel) => channel.id === id)) return;
        const hidden = this.session.context.hiddenTracks.value ?? [];
        await this.writeTrackVisibility(id, hidden.includes(id));
      });
    }

    toggleTrackSolo(id, scrollArrange = false) {
      return this.enqueue(async () => {
        if (this.closed) return;
        const channel = this.trackChannels().find((candidate) => candidate.id === id);
        if (!channel) return;
        await channel.controls.load();
        const control = solo(channel);
        if (!control) return;
        await Luna.settle(() => !control.touchCount.value, 'wait for Solo release', { timeoutMs: 3000 });
        if (scrollArrange) {
          const context = this.session.context;
          await this.writeTrackVisibility(id, true);
          await context.select({ trackUids: [id] });
          if (context.lastSelectedTrack.value !== id) await context.lastSelectedTrack.set(id);
        }
        await control.real.set(!control.on);
      });
    }

    schedule(refresh = false) {
      const revision = ++this.revision;
      return this.enqueue(async () => {
        if (this.closed) return;
        if (refresh) await this.watch();
        if (revision !== this.revision) return;
        await this.reconcile(revision);
      });
    }

    enqueue(operation) {
      const result = this.pending.then(operation);
      this.pending = result.catch((error) => this.report(error.message));
      return this.pending;
    }

    setEnabled(enabled) {
      this.enabled = enabled;
      ++this.revision;
      return this.enqueue(async () => {
        // Always finish restoring on disable, even if another event is already queued.
        const field = this.store.value('mode', 'enabled');
        if (field.value === undefined) await this.store.add('mode', 'enabled', enabled);
        else await field.set(enabled);
        if (!enabled) {
          await this.restore();
          await this.clearChildSolos();
          await this.restoreSoloMode();
        }
        if (enabled && this.enabled && !this.closed) await this.reconcile(this.revision);
        else if (!this.enabled) this.report('Normal Solo is active.');
      });
    }

    async reconcile(revision) {
      if (!this.enabled) {
        await this.restore();
        await this.clearChildSolos();
        await this.restoreSoloMode();
        this.report('Normal Solo is active.');
        return;
      }
      // LUNA can clear the native solos if we edit routing inside the Solo button's touch.
      await new Promise((resolve) => setTimeout(resolve, 120));
      const channels = [...this.session.tracks.items, ...auxes(this.session)];
      await Luna.settle(() => channels.every((channel) => !solo(channel)?.touchCount.value), 'wait for Solo release',
        { timeoutMs: 3000 });
      if (!this.enabled || this.closed || revision !== this.revision) return;
      const rows = await snapshot(this.session);
      if (!this.enabled || this.closed || revision !== this.revision) return;
      const owned = new Set(this.childSolos.value ?? []);
      const wanted = childReturns(rows, owned);
      const changed = await this.syncChildSolos(rows, wanted, revision);
      if (changed || !this.enabled || this.closed || revision !== this.revision) return;

      // A followed return is part of the folder audition. Explicit return solos
      // still use the existing wet-only planner.
      const explicit = (row) => ({ ...row, solo: row.solo && !owned.has(row.id) });
      const followed = new Set(wanted.filter((id) => owned.has(id)));
      const signature = JSON.stringify([rows.map(explicit).filter((row) => row.solo).map((row) => row.id).sort(),
        [...followed].sort()]);
      const previous = this.store.value('mix', 'originals').value;
      if (previous?.signature === signature) return;
      await this.restore();
      const original = (previous ? await snapshot(this.session) : rows).map(explicit);
      if (!this.enabled || this.closed || revision !== this.revision) return;
      const changes = plan(original, new Set(this.session.buses.items.map((bus) => bus.id)), followed);
      if (!changes.length) {
        this.report(wanted.length ? 'Folder and child returns are soloed.' : 'Solo FX is on.');
        return;
      }

      const ledger = changes.map(({ id, cut, enableSafe }) => ({
        id, destinations: cut.map((route) => route.busUid), enableSafe,
      }));
      await this.store.add('mix', 'originals', { signature, ledger });
      const buses = new Map(auxes(this.session).map((bus) => [bus.id, bus]));
      try {
        await this.session.transaction('Solo FX', async () => {
          for (const edit of changes) {
            if (!this.enabled || this.closed || revision !== this.revision) break;
            const bus = buses.get(edit.id);
            for (const route of edit.cut) await bus.main.unassign(route.uid);
            if (edit.enableSafe && this.enabled && !this.closed && revision === this.revision) {
              await safe(bus).real.set(true);
            }
          }
        });
        if (!this.enabled || this.closed || revision !== this.revision) await this.restore();
        else this.report('Auditioning return through LUNA Solo.');
      } catch (error) {
        await this.restore();
        throw error;
      }
    }

    setSoloMode(mode) {
      return this.enqueue(async () => {
        await this.restoreSoloMode();
        const current = this.session.soloMode.value;
        const next = mode ?? (current === 'exclusive' ? 'latching' : 'exclusive');
        if (current !== next) await this.session.soloMode.set(next);
      });
    }

    toggleSelected(useSafe) {
      ++this.revision;
      return this.enqueue(async () => {
        if (this.closed) return;
        const selected = new Set(this.session.context.selectionTracks.value ?? []);
        const channels = [...this.session.tracks.items, ...this.session.buses.items]
          .filter((channel) => selected.has(channel.id) || selected.has(channel.uid.value));
        await Promise.all(channels.map((channel) => channel.controls.load()));
        const controls = channels.map(useSafe ? safe : solo).filter(Boolean);
        if (!controls.length) {
          this.report('No eligible tracks selected.');
          return;
        }
        await Luna.settle(() => controls.every((control) => !control.touchCount.value),
          'wait for Solo release', { timeoutMs: 3000 });
        const target = controls.some((control) => !control.on);
        if (useSafe) {
          // A deliberate change to a temporary Solo Safe belongs to the user.
          const originals = this.store.value('mix', 'originals');
          if (originals.value) {
            const ids = new Set(channels.map((channel) => channel.id));
            await originals.set({ ...originals.value, ledger: originals.value.ledger.map((entry) =>
              ids.has(entry.id) ? { ...entry, enableSafe: false } : entry) });
          }
        } else if (!target && this.childSolos.value?.length) {
          const ids = new Set(channels.map((channel) => channel.id));
          await this.saveChildSolos(this.childSolos.value.filter((id) => !ids.has(id)));
        }
        const changed = controls.filter((control) => control.on !== target);
        await this.withLatchedSolos(!useSafe && target && controls.length > 1, async () => {
          for (const control of changed) await control.real.set(target);
        });
        this.report(useSafe ? (target ? 'Selected tracks are solo safe.' : 'Solo Safe cleared on selected tracks.')
          : (target ? 'Selected tracks soloed.' : 'Selected tracks unsoloed.'));
      });
    }

    clearAllSolo() {
      return this.updateSoloSelection(false);
    }

    toggleAllSolo() {
      return this.updateSoloSelection(true);
    }

    updateSoloSelection(remember) {
      ++this.revision;
      return this.enqueue(async () => {
        if (this.closed) return;
        const channels = [...this.session.tracks.items, ...this.session.buses.items];
        await Promise.all(channels.map((channel) => channel.controls.load()));
        await Luna.settle(() => channels.every((channel) => !solo(channel)?.touchCount.value),
          'wait for Solo release', { timeoutMs: 3000 });
        const active = channels.filter((channel) => solo(channel)?.on);
        const memory = this.store.value('mode', 'rememberedSolos');
        if (active.length || !remember) {
          const owned = new Set(this.childSolos.value ?? []);
          const selection = remember ? active.filter((channel) => !owned.has(channel.id))
            .map((channel) => channel.id) : [];
          if (memory.value === undefined) await this.store.add('mode', 'rememberedSolos', selection);
          else await memory.set(selection);
          for (const channel of active) await solo(channel).real.set(false);
          await this.clearChildSolos();
          await this.restore();
          this.report(remember && selection.length ? 'Solos suspended. Toggle to recall them.' : 'All solos cleared.');
          return;
        }

        const wanted = new Set(memory.value ?? []);
        const recall = channels.filter((channel) => wanted.has(channel.id) && solo(channel));
        if (!recall.length) {
          this.report('No solos to recall.');
          return;
        }

        await this.withLatchedSolos(recall.length > 1, async () => {
          for (const channel of recall) await solo(channel).real.set(true);
        });
        this.report('Previous solos recalled.');
      });
    }

    async withLatchedSolos(multiple, edit) {
      const temporary = multiple && this.session.soloMode.value === 'exclusive';
      if (!temporary) return edit();
      this.changingSoloMode = true;
      try {
        await this.store.add('mix', 'restoreExclusive', true);
        await this.session.soloMode.set('latching');
        return await edit();
      } finally {
        try {
          await this.restoreSoloMode();
        } finally {
          this.changingSoloMode = false;
        }
      }
    }

    get childSolos() {
      return this.store.value('mix', 'childSolos');
    }

    async saveChildSolos(ids) {
      if (this.childSolos.value === undefined) await this.store.add('mix', 'childSolos', ids);
      else await this.childSolos.set(ids);
    }

    async syncChildSolos(rows, wanted, revision) {
      const owned = new Set(this.childSolos.value ?? []);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const buses = new Map(auxes(this.session).map((bus) => [bus.id, bus]));
      const keep = new Set(wanted);
      let changed = false;
      for (const id of owned) {
        if (keep.has(id)) continue;
        const bus = buses.get(id);
        if (bus && solo(bus)?.on) {
          await solo(bus).real.set(false);
          changed = true;
        }
        owned.delete(id);
        await this.saveChildSolos([...owned]);
      }
      const additions = wanted.filter((id) => !byId.get(id)?.solo && buses.has(id) && solo(buses.get(id)));
      if (!additions.length || !this.enabled || this.closed || revision !== this.revision) return changed;
      await this.withLatchedSolos(true, async () => {
        for (const id of additions) {
          if (!this.enabled || this.closed || revision !== this.revision) break;
          const control = solo(buses.get(id));
          if (control.on) continue;
          owned.add(id);
          await this.saveChildSolos([...owned]);
          if (!this.enabled || this.closed || revision !== this.revision) {
            owned.delete(id);
            await this.saveChildSolos([...owned]);
            break;
          }
          await control.real.set(true);
          changed = true;
        }
      });
      return changed;
    }

    async restoreSoloMode() {
      if (!this.store.value('mix', 'restoreExclusive').value) return;
      if (this.session.soloMode.value === 'latching') await this.session.soloMode.set('exclusive');
      await this.store.remove('mix', 'restoreExclusive');
    }

    async clearChildSolos() {
      const ids = this.childSolos.value ?? [];
      if (!ids.length) return;
      const buses = new Map(auxes(this.session).map((bus) => [bus.id, bus]));
      for (const id of ids) {
        const bus = buses.get(id);
        if (!bus) continue;
        await bus.controls.load();
        const control = solo(bus);
        await control?.reload();
        if (control?.on) await control.real.set(false);
      }
      await this.saveChildSolos([]);
    }

    async restore() {
      const saved = this.store.value('mix', 'originals').value;
      if (!saved) return;
      const all = new Map(this.session.buses.items.map((bus) => [bus.id, bus]));
      const failures = [];
      await this.session.transaction('Restore Normal Solo', async () => {
        for (const edit of saved.ledger) {
          const bus = all.get(edit.id);
          if (!bus) continue;
          try {
            if (edit.enableSafe) {
              const control = safe(bus);
              await control.reload();
              if (control.on) await control.real.set(false);
            }
            await bus.main.loadDestinations();
            const routes = (bus.main.destinations.value ?? []).map((route) => route.busUid);
            for (const destination of edit.destinations) {
              const existing = routes.indexOf(destination);
              if (existing >= 0) routes.splice(existing, 1);
              else if (all.has(destination)) await bus.main.assign(destination);
            }
          } catch (error) {
            failures.push(`${bus.name.value ?? bus.id}: ${error.message}`);
          }
        }
      });
      if (failures.length) throw new Error(`Mix restoration incomplete. Turn Solo FX off again to retry. ${failures.join('. ')}`);
      await this.store.remove('mix', 'originals');
    }

    close() {
      this.closed = true;
      ++this.revision;
      for (const release of [...this.release, ...this.unwatch]) release();
      return this.enqueue(async () => {
        await this.restore();
        await this.clearChildSolos();
        await this.restoreSoloMode();
      });
    }
  }

  return { childReturns, plan, SoloMode };
})();
globalThis.AddOnLogic = AddOnLogic;
