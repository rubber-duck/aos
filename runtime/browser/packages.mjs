// The package mailbox serializes installation. An exact build runs once per
// host while its actor is alive. Deployment policy supplies the bootstrap
// context. No caller-supplied path, launch options or grants cross this link.
export function packageInstaller(
  host,
  {
    peer,
    registry,
    fetchArtifact,
    root = host.namespace,
    reserved = {},
    bootstrap = () => ({}),
  },
) {
  const installed = new Map();
  return async ({ from, message }) => {
    const { ticket, controller, build, name, version, agent } = message.payload;
    if (
      from.id !== registry ||
      from.address !== peer + "/_packages" ||
      controller !== host.driver.actor.id
    )
      throw Error("Unexpected registry or destination");
    for (const [id, actor] of installed) {
      if (host.entries.get(actor.address)?.actor.id !== actor.id)
        installed.delete(id);
    }
    const receipt = (actor, status) => ({
      status,
      build,
      id: actor.id,
      // Local roots like /apps are not remotely routable ActorRefs.
      browserAddress: actor.address,
    });
    const prior = installed.get(build);
    if (prior) return receipt(prior, "running");
    if (installed.size >= 16) throw Error("Running package limit reached");
    const pinned = await fetchArtifact(ticket);
    if (
      pinned.id !== build ||
      pinned.platform !== "browser" ||
      pinned.package !== name ||
      pinned.version !== version ||
      !/^sha256:[a-f0-9]{64}$/.test(build) ||
      !/^@[a-z0-9_-]+(?:\/[a-z0-9_-]+)?$/.test(name)
    )
      throw Error("Unexpected browser artifact");
    const segment = name.slice(1).replace("/", "-") + "-" + build.slice(7, 19);
    const path = root + "/" + segment;
    if (host.entries.has(path) || Object.hasOwn(reserved, segment))
      throw Error("Package address unavailable");
    const { options, grants, createWorker, ready } = bootstrap();
    const entry = await host.spawn(path, pinned, options, {
      trusted: false,
      grants,
      createWorker,
    });
    installed.set(build, entry.actor);
    ready?.(entry, agent);
    return receipt(entry.actor, "started");
  };
}
