// What a node can be. Each of these kinds has a figure that stands on its block,
// see apps/ipp/grid/models.ts. An application says it with a word, and otherwise
// the name of the node does: an "Order service" is a service.

type About = {
  /** What the figure looks like. */
  figure: string;
  /** Other words for it. A name can end in one of them. */
  words?: string;
  /** Words that can also mean something else, so they never count in a name. */
  loose?: string;
};
const table = {
  // What runs.
  service: {
    figure: "a hexagon around its core",
    words: "microservice backend",
    loose: "component module system app application",
  },
  server: {
    figure: "three units with a lamp each",
    words: "host machine vm",
  },
  worker: {
    figure: "a gear",
    words: "job engine processor runner daemon cron",
    loose: "process task step build",
  },
  function: {
    figure: "a lambda",
    words: "lambda",
    loose: "handler method",
  },
  api: {
    figure: "a ball of light between curly braces",
    words: "endpoint graphql grpc",
    loose: "rest",
  },
  gateway: {
    figure: "an arch with light in it",
    words: "ingress proxy loadbalancer balancer",
  },
  router: {
    figure: "a flat box with two antennas",
    words: "switch dispatcher wifi",
  },
  network: {
    figure: "three linked balls",
    words: "vpc lan",
    loose: "mesh",
  },
  cluster: {
    figure: "seven hexagons close together",
    words: "kubernetes k8s fleet swarm",
    loose: "pool group",
  },
  container: {
    figure: "a freight container with lit doors",
    words: "docker pod containerimage dockerimage",
  },
  package: {
    figure: "a parcel with a band of light",
    words: "parcel bundle artifact delivery shipment",
    loose: "library dependency release",
  },
  cloud: { figure: "a cloud", words: "aws gcp azure" },
  chip: {
    figure: "a chip with its pins",
    words: "cpu gpu tpu hardware",
    loose: "compute device",
  },

  // Where things are kept.
  database: {
    figure: "three discs with light between them",
    words: "db sql postgres postgresql mysql sqlite mongodb warehouse",
    loose: "table data",
  },
  store: {
    figure: "a box with a lid",
    words: "storage inventory registry archive",
    loose: "repository",
  },
  bucket: { figure: "a bucket full of light", words: "s3 blobstore datalake" },
  cache: {
    figure: "a memory module",
    words: "redis memcached",
    loose: "memory layer stack",
  },
  queue: {
    figure: "four plates in a row, the first one lit",
    words: "inbox mailbox outbox backlog kafka rabbitmq",
    loose: "topic bus stream buffer",
  },
  file: {
    figure: "a page with lines",
    words: "document pdf",
    loose: "report text page contract invoice",
  },
  folder: {
    figure: "a folder with a lit sheet",
    words: "directory",
    loose: "project",
  },
  book: {
    figure: "a book with a bookmark",
    words: "docs documentation manual wiki handbook",
    loose: "knowledge library",
  },
  filter: { figure: "a funnel with a drop of light", words: "funnel" },
  search: { figure: "a magnifying glass", words: "searchindex lookup" },

  // Who does it.
  actor: { figure: "an open box that a message falls into" },
  agent: {
    figure: "a head with two eyes",
    words: "aiagent assistant bot chatbot robot copilot",
    loose: "ai",
  },
  model: {
    figure: "a spark",
    words: "llm aimodel languagemodel neuralnetwork gpt claude gemini",
    loose: "ai inference",
  },
  user: {
    figure: "a person",
    words: "person customer admin developer visitor you",
    loose: "operator client owner human",
  },
  team: {
    figure: "three people",
    words: "people audience crew users customers",
    loose: "group organization",
  },
  tool: {
    figure: "a spanner with a nut",
    words: "toolkit",
    loose: "utility skill",
  },
  plug: {
    figure: "a plug with two pins",
    words: "plugin connector adapter integration extension",
  },
  stage: {
    figure: "a small floor with a page and a figure",
    loose: "floor scene canvas",
  },

  // What people see and hear.
  sound: {
    figure: "the bars of a voice",
    words: "audio music speech tts speaker",
    loose: "voice",
  },
  microphone: { figure: "a microphone in its holder", words: "mic voice stt" },
  video: { figure: "a screen with a play sign", words: "movie clip film" },
  camera: { figure: "a camera", words: "webcam" },
  image: { figure: "a picture of hills with a sun", words: "photo picture" },

  // What happens.
  message: {
    figure: "a speech bubble with three dots",
    words: "email mail notification sms letter",
    loose: "chat request",
  },
  event: {
    figure: "a bolt of light",
    words: "trigger webhook",
    loose: "signal",
  },
  clock: { figure: "a clock", words: "timer", loose: "time delay wait" },
  calendar: {
    figure: "a calendar with one lit day",
    words: "schedule",
    loose: "date meeting",
  },
  alert: { figure: "a bell", words: "alarm bell", loose: "warning" },
  flag: {
    figure: "a flag",
    words: "milestone goal",
    loose: "end start",
  },
  decision: {
    figure: "a diamond",
    words: "approval",
    loose: "choice condition rule",
  },
  test: {
    figure: "a flask with something lit in it",
    words: "tests experiment lab",
    loose: "check validation",
  },

  // What keeps it safe.
  lock: {
    figure: "a padlock",
    words: "auth authentication login vault",
    loose: "permission",
  },
  key: {
    figure: "a key",
    words: "apikey secret credential password",
    loose: "token",
  },
  shield: {
    figure: "a shield with a tick",
    words: "security",
    loose: "policy guard",
  },
  wall: {
    figure: "a wall of bricks with light in its joints",
    words: "firewall",
  },

  // Where people work with it.
  web: { figure: "a globe", words: "internet www website cdn" },
  browser: { figure: "a window with a bar", words: "webapp frontend ui" },
  terminal: {
    figure: "a screen with a prompt",
    words: "cli console",
    loose: "shell",
  },
  desktop: { figure: "a monitor", words: "laptop pc workstation" },
  phone: { figure: "a phone", words: "smartphone mobile iphone android" },
  code: {
    figure: "angle brackets and a slash",
    words: "sourcecode script compiler",
  },
  repository: {
    figure: "a trunk with a branch",
    words: "repo git github gitlab",
  },
  settings: {
    figure: "three sliders",
    words: "config configuration preferences",
  },

  // What it amounts to.
  gauge: {
    figure: "a dial with a needle",
    words: "monitoring telemetry metrics dashboard",
    loose: "monitor health limit",
  },
  chart: {
    figure: "three columns",
    words: "analytics statistics",
    loose: "report",
  },
  payment: { figure: "a bank card", words: "billing checkout stripe" },
  shop: { figure: "a shop with an awning", words: "storefront webshop" },
  company: {
    figure: "a tower with lit windows",
    words: "office bank factory",
  },
  home: { figure: "a house", words: "house" },
  place: { figure: "a pin", words: "location", loose: "map address" },
} satisfies Record<string, About>;

export type Kind = keyof typeof table;
const about: Record<Kind, About> = table;
/** Every kind with what its figure looks like. */
export const kinds: readonly { kind: Kind; figure: string }[] = (
  Object.keys(about) as Kind[]
).map((kind) => ({ kind, figure: about[kind].figure }));
/** A node of this kind has no figure, whatever its name says. */
export const plainKind = "plain";

const split = (words = "") => words.split(" ").filter(Boolean);
const said = new Map<string, Kind>();
const named = new Map<string, Kind>();
for (const { kind } of kinds) {
  const { words, loose } = about[kind];
  for (const word of [kind, ...split(words), ...split(loose)])
    if (!said.has(word)) said.set(word, kind);
  for (const word of [kind, ...split(words)]) named.set(word, kind);
}
// These words are kinds, but in a name they mostly mean something else.
for (const word of ["model", "stage", "place", "home"]) named.delete(word);
// And a word that is a kind of its own is never another one.
for (const { kind } of kinds) said.set(kind, kind);

const single = (word: string) =>
  word.length > 3 && /[^sui]s$/.test(word) ? word.slice(0, -1) : word;

// The last words say what something is: an "event queue" is a queue. Numbers and
// letters only count such things: "Worker 2".
function find(words: Map<string, Kind>, text: string) {
  const all = text
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  while (all.length > 1 && /^(?:\p{N}+|.)$/u.test(all.at(-1) ?? "")) all.pop();
  for (let count = Math.min(3, all.length); count > 0; count--) {
    const word = all.slice(-count).join("");
    const kind = words.get(word) ?? words.get(single(word));
    if (kind) return kind;
  }
}
/** The kind that a word stands for, such as "database" for "Postgres". */
export const kindOf = (word: string): Kind | undefined => find(said, word);
/**
 * The kind that the name of a node says it is, if that is clear. What is behind
 * a mark counts after the name itself, as in "Orders (Postgres)".
 */
export function kindIn(label: string): Kind | undefined {
  for (const part of label.split(/[·:;,()[\]|/–—]+| - /u)) {
    const kind = find(named, part);
    if (kind) return kind;
  }
}
