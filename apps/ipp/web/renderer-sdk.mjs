const sdk = /^\/@ipp\/sdk@[^/]+\//;

/**
 * Give a build the IPP SDK of the renderer that it will draw with. The two
 * only understand each other if they come from the same IPP build, but a saved
 * build can be older, and the native renderer has an SDK of its own. The SDK is
 * a separate package inside every build, so every other file stays as it is.
 * `own` is any build that came with this renderer.
 */
export function withRendererSdk(build, own) {
  const find = ({ files }) =>
    Object.keys(files)
      .map((path) => sdk.exec(path)?.[0])
      .find(Boolean);
  const root = find(own);
  if (!root) throw Error("This client has no IPP SDK");
  if (!find(build)) return build;
  const take = (values, from, keep) =>
    Object.entries(values[from]).filter(([path]) => sdk.test(path) === keep);
  const imports = Object.fromEntries(
    take(build, "imports", false).map(([path, targets]) => [
      path,
      Object.fromEntries(
        Object.entries(targets).map(([name, target]) => [
          name,
          target.replace(sdk, root),
        ]),
      ),
    ]),
  );
  return {
    ...build,
    files: Object.fromEntries([
      ...take(build, "files", false),
      ...take(own, "files", true),
    ]),
    imports: {
      ...imports,
      ...Object.fromEntries(take(own, "imports", true)),
    },
  };
}
