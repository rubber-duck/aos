import { role } from "./areas.mjs";
import { packageInstaller } from "./runtime/browser/packages.mjs";

async function fetchArtifact(ticket) {
  const response = await fetch("/package-artifact", {
    headers: { "X-AOS-Artifact": ticket },
  });
  if (!response.ok) throw Error("Package transfer denied");
  return response.json();
}

// A bare worker receives only self-service role access. Addresses and
// resource references let it check permissions before using the services.
export async function connectRegistry(
  host,
  services,
  access,
  manager,
  shell,
  createWorker,
) {
  const subject = services.session.packageRegistry;
  if (!subject) return;
  const address = host.packages.actor.address;
  const install = await role(
    host,
    "registry-install",
    host.core({ op: "description", address }),
    ["packages.install"],
  );
  const world = host.core({ op: "description", address: manager });
  host.packages.install = packageInstaller(host, {
    peer: services.alias,
    registry: subject,
    fetchArtifact,
    root: "/apps",
    reserved: services.session.apps,
    bootstrap() {
      let worker;
      return {
        options: {
          access: access.address,
          manager,
          managerResource: world.authorization.resource,
          shell: shell.address,
          shellResource: shell.resource,
          reducedMotion: services.reducedMotion,
        },
        grants: [access.requests, access.delegation],
        createWorker: (source) => (worker = createWorker(source, true)),
        ready(entry, agent) {
          entry.installedBuild = entry.build.id;
          // The server knows which agent sent the launch. The package does
          // not take part in this.
          entry.opener = agent ?? undefined;
          host.auth.access.restore();
          const { actor } = entry;
          const { messages } = host.core({
            op: "description",
            address: actor.address,
          }).description;
          // A decision may race startup. Recheck on readiness and on every
          // decision. Port delivery and the actor message share one FIFO.
          entry.accessChanged = async () => {
            if (
              !entry.rendering &&
              host.core({
                op: "auth",
                caller: host.driver.actor,
                operation: "check",
                args: {
                  subject: actor.id,
                  action: "world.allocate",
                  resource: world.authorization.resource.id,
                },
              }).status === "allowed"
            ) {
              worker.enableRendering();
              entry.rendering = true;
            }
            if (messages["access.changed"])
              await host.call(actor, "access.changed");
            services.invalidate(actor);
          };
          entry.startup = entry.accessChanged();
          entry.startup.catch((e) =>
            console.warn("Package access update failed", e),
          );
        },
      };
    },
  });
  await host.call(host.namespace + "/_auth", "auth.roles.assign", {
    ...install,
    subject,
  });
}
