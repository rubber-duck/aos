import type { Context, ObjectValue } from "@aos";

export type Viewpoint = {
  id: string;
  label: string;
  /** Target in cells of the Area. Width and height specify the minimum frame. */
  target: [number, number, number];
  yaw: number;
  pitch: number;
  width: number;
  height: number;
};

/** The key is local to this instance. Change it when text has a new destination. */
export type InputField = {
  key: string;
  placeholder: string;
  maxLength: number;
  submit: string;
  label: string;
  disabled?: boolean;
  attach?: boolean;
  /** Keep this field out of protected IPP captures. */
  sensitive?: boolean;
  mode?: "send" | "search" | "done";
  /** What the field starts with, such as a message that is edited again. */
  initial?: string;
  /**
   * One field of a form. It can be sent empty, and a press on something else in
   * the window sends it first, as Enter would.
   */
  form?: boolean;
  /** Another way to submit, with Ctrl or Command and Enter. */
  now?: string;
  /**
   * A control beside the one that submits. It ends what runs now and arrives
   * as an `app.overlay` press. While `busy`, the end is on its way.
   */
  stop?: { action: string; label: string; busy?: boolean };
};

/** A fixed-size Shell target. A zero count hides the badge. */
export type TrayIcon = {
  icon: "bell" | "history" | "write" | "check" | "refresh" | "attach";
  text: string;
  action: string;
  badge?: "dot" | number;
};

export type Widget =
  | {
      layout: "tray";
      anchor: "top-right";
      items: TrayIcon[];
    }
  | {
      layout: "input";
      anchor: "bottom-center";
      input: InputField;
    }
  | {
      layout?: "row";
      anchor: `${"top" | "bottom"}-${"left" | "center" | "right"}`;
      items: { text: string; action?: string; tone?: string }[];
      progress?: number;
    };

// An app's spatial content remains usable if the host withdraws optional UI
// permissions during its lifetime. Surface programming and validation errors.
async function publish(
  ctx: Context,
  address: unknown,
  type: string,
  value: ObjectValue,
) {
  if (typeof address !== "string") return;
  try {
    await ctx.call(address, type, value);
    return true;
  } catch (error) {
    if (
      !/denied|unauthorized|unknown actor|not authorized/i.test(String(error))
    )
      throw error;
  }
}
export function contribute(
  ctx: Context,
  instance: string,
  widgets: Widget[],
  viewpoints: Viewpoint[],
  shortcuts: Record<string, string> = {},
  /** The conversation this window shows, as `provider/id`. */
  agent?: string,
) {
  return publish(ctx, ctx.options.shell, "shell.contribute", {
    instance,
    widgets,
    viewpoints,
    shortcuts,
    ...(agent && { agent }),
  });
}
export function setDialog(
  ctx: Context,
  instance: string,
  dialog: ObjectValue | null,
) {
  return publish(ctx, ctx.options.shell, "dialog.set", { instance, dialog });
}
export function notify(ctx: Context, text: string) {
  return publish(ctx, ctx.options.notifications, "notifications.post", {
    text,
  });
}

export function setAttention(ctx: Context, instance: string, active: boolean) {
  return publish(ctx, ctx.options.shell, "shell.attention", {
    instance,
    active,
  });
}
