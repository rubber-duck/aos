import type { Json, ObjectValue } from "@aos";
import { utf8Length } from "@aos/agent-tools";
import { bundledSkills } from "./skill-data";

export type Skill = {
  name: string;
  description: string;
  instructions: string;
  resources: Record<string, string>;
};

const tool = (
  name: string,
  description: string,
  properties: ObjectValue,
  required: string[],
) => ({
  type: "function",
  name,
  description,
  inputSchema: {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  },
});
const tools = [
  tool("aos_list_skills", "List skills available in this AOS session.", {}, []),
  tool(
    "aos_read_skill",
    "Read a skill's instructions and resource names, or load one listed text resource by exact name.",
    {
      name: { type: "string" },
      resource: { type: "string" },
    },
    ["name"],
  ),
];

function text(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || utf8Length(value) > limit)
    throw Error("Invalid or oversized skill text");
  return value;
}

function resolve(entry: Json): Skill {
  if (typeof entry === "string") {
    const known = bundledSkills.find((s) => s.name === entry);
    if (!known) throw Error("Unknown bundled skill: " + entry);
    return known;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    throw Error("Expected a skill name or definition");
  const name = text(entry.name, 64);
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    bundledSkills.some((s) => s.name === name)
  )
    throw Error("Invalid or reserved skill name: " + name);
  const description = text(entry.description, 512);
  if (/[\r\n]/.test(description))
    throw Error("Expected a one-line skill description");
  const instructions = text(entry.instructions, 16384);
  const resources = entry.resources ?? {};
  if (
    typeof resources !== "object" ||
    Array.isArray(resources) ||
    Object.keys(resources).length > 32
  )
    throw Error("Invalid skill resources");
  for (const [path, content] of Object.entries(resources)) {
    if (
      path.length > 128 ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/.test(
        path,
      )
    )
      throw Error("Invalid skill resource name");
    text(content, 65536);
  }
  return {
    name,
    description,
    instructions,
    resources: resources as Record<string, string>,
  };
}

/** Selected once by the launcher. Skills are inert text, never tool grants. */
export class Skills {
  private readonly entries = new Map<string, Skill>();
  constructor(selection: Json = bundledSkills.map((s) => s.name)) {
    if (!Array.isArray(selection) || selection.length > 16)
      throw Error("Expected a list of up to 16 skills");
    let bytes = 0;
    for (const entry of selection) {
      const skill = resolve(entry);
      if (this.entries.has(skill.name))
        throw Error("Duplicate skill: " + skill.name);
      bytes += utf8Length(JSON.stringify(skill));
      if (bytes > 256 * 1024) throw Error("Skill catalog exceeds 256 KiB");
      this.entries.set(skill.name, skill);
    }
  }
  get tools(): ObjectValue[] {
    return this.entries.size ? tools : [];
  }
  private list() {
    return Array.from(this.entries.values(), ({ name, description }) => ({
      name,
      description,
    }));
  }
  get instructions() {
    if (!this.entries.size) return "";
    return [
      "AOS skills available in this session. For matching tasks, use aos_read_skill with the name before implementing, then load only the resources you need. A $name mention may already include the guide. Skills grant no permissions.",
      ...this.list().map((s) => "$" + s.name + " — " + s.description),
    ].join("\n");
  }
  forPrompt(prompt: string) {
    const selected = new Set<string>();
    for (const match of prompt.matchAll(
      /(?:^|\s)\$([a-z0-9-]+)(?=$|\s|[.,!?:;])/g,
    ))
      if (this.entries.has(match[1])) selected.add(match[1]);
    return Array.from(selected, (name) => ({
      type: "text",
      text: "AOS skill $" + name + "\n" + this.entries.get(name)?.instructions,
    }));
  }
  call(tool: string, args: ObjectValue): ObjectValue {
    if (!this.entries.size) throw Error("Skills disabled");
    if (tool === "aos_list_skills") return { skills: this.list() };
    const { name, resource } = args;
    const skill = typeof name === "string" && this.entries.get(name);
    if (tool !== "aos_read_skill" || !skill) throw Error("Unknown skill");
    if (resource === undefined)
      return {
        name,
        instructions: skill.instructions,
        resources: Object.keys(skill.resources),
      };
    if (
      typeof resource !== "string" ||
      !Object.hasOwn(skill.resources, resource)
    )
      throw Error("Unknown skill resource");
    return { name, resource, text: skill.resources[resource] };
  }
}
