// What the status of an agent on the server means for the screen.
type Agent = { status?: string };

const failures = new Set<string | undefined>([
  "failed",
  "unavailable",
  "interrupted",
  "unknown",
]);

export const working = ({ status }: Agent) =>
  status === "accepted" || status === "streaming";
/** Its last turn has not reached its end. A stop by the user is no failure. */
export const broken = ({ status }: Agent) => failures.has(status);
