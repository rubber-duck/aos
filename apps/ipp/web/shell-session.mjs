// The Shell records layout intentions. Actor identities, IPP handles, input,
// and live conversations are reconstructed or remain with their owners.
export async function shellSession(host, alias, session, preview) {
  const call = (action, data) =>
    host.call(alias + "/session", "shell." + action, data ?? {});
  let { version, data } = await call("load");
  if (preview) data = preview;
  if (data && data.format !== 1) throw Error("Unsupported saved Shell layout");
  let previous,
    pending,
    saving,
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
    while (pending) {
      const current = pending;
      pending = undefined;
      try {
        ({ version } = await call("save", { version, data: current }));
      } catch (error) {
        pause("Shell layout saving paused. Reload to reconnect.", error);
      }
    }
    saving = undefined;
  }

  return {
    saved: data,
    async restore(toggle) {
      for (const app of data.apps) {
        try {
          if (app.build) {
            const receipt = await call("restore", {
              build: app.build,
              version,
            });
            await host.entries.get(receipt.browserAddress)?.startup;
          } else if (Object.hasOwn(session.apps, app.name))
            await toggle("app/" + app.name);
          // A release can retire a bundled application. Nothing is left to
          // bring back, so an old layout must not stop later ones saving.
          else console.info("No longer bundled", app.name);
        } catch (error) {
          // Don't replace a good session with an incomplete startup snapshot.
          if (preview) throw error;
          pause("Could not restore " + app.name, error);
        }
      }
    },
    record({ subgrids, grid }, active) {
      if (readonly) return;
      const apps = [];
      let selection = null;
      for (const [address, entry] of host.entries) {
        if (!address.startsWith("/apps/") || !entry.build) continue;
        const name = address.slice(6);
        if (!entry.installedBuild && session.apps[name] !== entry.build.id)
          continue;
        const shelves = subgrids.filter((a) => a.owner === address);
        const index = shelves.findIndex((a) => a.address === active);
        if (index !== -1) selection = [name, index];
        apps.push({
          name,
          build: entry.installedBuild,
          shelves: shelves.map((a) => [a.x, a.z]),
        });
      }
      const current = {
        format: 1,
        apps,
        active: selection,
        view: grid.view,
        pose: grid.pose,
        bloom: grid.bloom,
        status: host.entries.get("/apps/status")?.state.settings,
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
      if (!saving) saving = flush();
    },
  };
}
