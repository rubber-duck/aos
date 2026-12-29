// The Shell records layout intentions. Actor identities, IPP handles, input,
// and live conversations are reconstructed or remain with their owners.
// The server sorts the keys of what it keeps.
const sorted = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );

export async function shellSession(host, link, preview) {
  const { session } = link;
  const call = (action, data) => link.call("shell." + action, data ?? {});
  let { version, data } = await call("load");
  if (preview) data = preview;
  if (data && data.format !== 1) throw Error("Unsupported saved Shell layout");
  let previous,
    pending,
    saving = false,
    // What went out and has no answer yet.
    sent,
    opened = false,
    readonly = false;

  function pause(reason, error) {
    if (readonly) return;
    readonly = true;
    pending = undefined;
    console.warn(reason, error);
    void host
      .call("/apps/notifications", "notifications.post", {
        text: "Layout saving paused",
      })
      .catch(() => {});
  }
  async function flush() {
    saving = true;
    // Without a link the last layout waits here.
    while (pending && !link.lost) {
      const current = pending;
      pending = undefined;
      sent = current;
      try {
        ({ version } = await call("save", { version, data: current }));
      } catch (error) {
        if (link.lost) {
          pending ??= current;
          break;
        }
        pause("Shell layout saving paused. Reload to reconnect.", error);
      }
      sent = undefined;
    }
    saving = false;
  }
  const save = () => {
    if (!saving) void flush();
  };
  await link.follow(async () => {
    if (sent) {
      // It may have arrived before the link was lost.
      const now = await call("load");
      if (sorted(now.data) === sorted(sent)) ({ version } = now);
      sent = undefined;
    }
    if (pending) save();
  });

  return {
    saved: data,
    /** Bring back one application of the saved layout. */
    async restore(app, open) {
      try {
        if (app.build) {
          const receipt = await call("restore", { build: app.build, version });
          await host.entries.get(receipt.browserAddress)?.startup;
        } else if (Object.hasOwn(session.apps, app.name)) await open(app.name);
        // A release can retire a bundled application. Nothing is left to
        // bring back, so an old layout must not stop later ones saving.
        else console.info("No longer bundled", app.name);
      } catch (error) {
        // Don't replace a good session with an incomplete startup snapshot.
        if (preview) throw error;
        pause("Could not restore " + app.name, error);
      }
    },
    /** Every application is back. The Shell starts empty, so save from now on. */
    opened() {
      opened = true;
    },
    record({ areas, grid }, active) {
      if (readonly || !opened) return;
      const apps = [];
      let selection = null;
      for (const [address, entry] of host.entries) {
        if (!address.startsWith("/apps/") || !entry.build) continue;
        const name = address.slice(6);
        // The server keeps where each Stage stands.
        if (name === "stages") continue;
        if (!entry.installedBuild && session.apps[name] !== entry.build.id)
          continue;
        const own = areas.filter((a) => a.owner === address);
        const index = own.findIndex((a) => a.address === active);
        if (index !== -1) selection = [name, index];
        apps.push({
          name,
          build: entry.installedBuild,
          agent: entry.opener,
          // The name in layouts that are saved already.
          shelves: own.map((a) => [a.x, a.z]),
        });
      }
      const current = {
        format: 1,
        apps,
        active: selection,
        view: grid.view,
        pose: grid.pose,
        bloom: grid.bloom,
      };
      const next = JSON.stringify(current);
      if (next === previous) return;
      if (preview !== undefined) {
        // Installed artifacts belong to this server's private registry.
        const builtins = apps.filter((app) => !app.build);
        postMessage({
          type: "layout",
          layout: {
            ...current,
            apps: builtins,
            active: builtins.some((app) => app.name === selection?.[0])
              ? selection
              : null,
          },
        });
      }
      // Opening a second tab should not invalidate the first tab's revision.
      if (!previous && data) {
        previous = next;
        return;
      }
      previous = next;
      pending = current;
      save();
    },
  };
}
