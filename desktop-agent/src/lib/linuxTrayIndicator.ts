/**
 * The agent's indicator in a Linux top bar, with text beside the icon.
 *
 * Electron's Tray has no text on Linux (`setTitle` is macOS only) and scales a
 * wide image down to a square. The bar itself does take a label, through the
 * StatusNotifierItem property libayatana-appindicator uses, so the agent
 * exports its own item and menu on the session bus.
 *
 * Exactly one icon at a time: `onAvailable(true)` means the bar took this one,
 * `onAvailable(false)` that the caller must show Electron's Tray instead.
 */

import { EventEmitter } from "node:events";
import type { MessageBus } from "@homebridge/dbus-native";
import { ROOT_ID, ROOT_PROPS, changedLabels, menuLayout, rowProps, sameStructure, type MenuProps } from "./dbusMenuModel";
import type { TrayRow } from "./trayPresenter";

const WATCHER = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH = "/StatusNotifierWatcher";
const ITEM_IFACE = "org.kde.StatusNotifierItem";
const MENU_IFACE = "com.canonical.dbusmenu";
const PROPERTIES_IFACE = "org.freedesktop.DBus.Properties";
const ITEM_PATH = "/org/ayatana/NotificationItem/docuflow_agent";
const MENU_PATH = `${ITEM_PATH}/Menu`;
/** How long the bar has to answer before Electron's Tray takes over. */
const ANSWER_TIMEOUT_MS = 3_000;

/**
 * GNOME's bar draws the label. Others that speak the protocol, KDE's among
 * them, ignore it: they keep Electron's Tray, which has nothing to lose there.
 *
 * Electron rewrites XDG_CURRENT_DESKTOP to "Unity" on GNOME and keeps the real
 * name in ORIGINAL_XDG_CURRENT_DESKTOP.
 */
export function barShowsText(env: NodeJS.ProcessEnv): boolean {
  return (env.ORIGINAL_XDG_CURRENT_DESKTOP ?? env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().split(":").includes("gnome");
}

/** Every property the bar may read: one it asks for and is not listed gets an error. */
const ITEM_DESCRIPTION = {
  name: ITEM_IFACE,
  methods: {
    Activate: ["ii", "", ["x", "y"], []],
    SecondaryActivate: ["ii", "", ["x", "y"], []],
    XAyatanaSecondaryActivate: ["u", "", ["timestamp"], []],
    ContextMenu: ["ii", "", ["x", "y"], []],
    Scroll: ["is", "", ["delta", "orientation"], []],
  },
  signals: {
    NewIcon: [""],
    XAyatanaNewLabel: ["ss", "label", "guide"],
  },
  properties: {
    Id: "s",
    Category: "s",
    Status: "s",
    Title: "s",
    WindowId: "i",
    IconName: "s",
    IconThemePath: "s",
    IconPixmap: "a(iiay)",
    IconAccessibleDesc: "s",
    OverlayIconName: "s",
    OverlayIconPixmap: "a(iiay)",
    AttentionIconName: "s",
    AttentionIconPixmap: "a(iiay)",
    AttentionAccessibleDesc: "s",
    AttentionMovieName: "s",
    ToolTip: "(sa(iiay)ss)",
    ItemIsMenu: "b",
    Menu: "o",
    XAyatanaLabel: "s",
    XAyatanaLabelGuide: "s",
    XAyatanaOrderingIndex: "u",
  },
};

const MENU_DESCRIPTION = {
  name: MENU_IFACE,
  methods: {
    GetLayout: ["iias", "u(ia{sv}av)", ["parentId", "recursionDepth", "propertyNames"], ["revision", "layout"]],
    GetGroupProperties: ["aias", "a(ia{sv})", ["ids", "propertyNames"], ["properties"]],
    GetProperty: ["is", "v", ["id", "name"], ["value"]],
    Event: ["isvu", "", ["id", "eventId", "data", "timestamp"], []],
    EventGroup: ["a(isvu)", "ai", ["events"], ["idErrors"]],
    AboutToShow: ["i", "b", ["id"], ["needUpdate"]],
    AboutToShowGroup: ["ai", "aiai", ["ids"], ["updatesNeeded", "idErrors"]],
  },
  signals: {
    ItemsPropertiesUpdated: ["a(ia{sv})a(ias)", "updatedProps", "removedProps"],
    LayoutUpdated: ["ui", "revision", "parent"],
  },
  properties: { Version: "u", TextDirection: "s", Status: "s", IconThemePath: "as" },
};

export interface LinuxTrayOptions {
  /** A row was clicked. */
  onSelect: (key: string) => void;
  /** The bar's own "activate" gesture on the icon. */
  onActivate: () => void;
  /** The menu is about to open: the last moment to refresh it. */
  onMenuOpening: () => void;
  onAvailable: (available: boolean) => void;
}

export class LinuxTrayIndicator {
  private bus: MessageBus | null = null;
  private available: boolean | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;

  private icon = "";
  private label = "";
  private guide = "";
  private rows: TrayRow[] = [];
  private revision = 1;
  private open = false;

  private readonly ids = new Map<string, number>();
  private readonly item = new EventEmitter();
  private readonly menu = new EventEmitter();

  constructor(private readonly options: LinuxTrayOptions) {
    this.describeItem();
    this.describeMenu();
  }

  get isAvailable(): boolean { return this.available === true; }
  get isMenuOpen(): boolean { return this.open; }

  start(): void {
    try {
      // Here, not at the top: macOS and Windows never load it.
      const { sessionBus } = require("@homebridge/dbus-native") as typeof import("@homebridge/dbus-native");
      const bus = sessionBus();
      this.bus = bus;
      bus.connection.on("error", (err: Error) => this.lost(err.message));
      bus.connection.on("end", () => this.lost("the session bus closed"));
      // After the library's own handler, which replaces `message` on connect.
      bus.connection.on("connect", () => this.guardReplies());
      bus.exportInterface(this.item, ITEM_PATH, ITEM_DESCRIPTION);
      bus.exportInterface(this.menu, MENU_PATH, MENU_DESCRIPTION);
      this.watchTheBar();
      this.answerTimer = setTimeout(() => this.report(false), ANSWER_TIMEOUT_MS);
      this.register();
    } catch (err) {
      this.lost((err as Error).message);
    }
  }

  setIcon(file: string): void {
    if (file === this.icon) return;
    this.icon = file;
    this.emit(this.item, "NewIcon");
  }

  setTitle(label: string): void {
    if (label === this.label) return;
    this.label = label;
    // The widest text of this length: the bar can keep the width steady.
    this.guide = label.replace(/\d/g, "0");
    this.emit(this.item, "XAyatanaNewLabel", this.label, this.guide);
  }

  setMenu(rows: TrayRow[]): void {
    const before = this.rows;
    this.rows = rows;
    if (!sameStructure(before, rows)) {
      this.revision += 1;
      this.emit(this.menu, "LayoutUpdated", this.revision, ROOT_ID);
      return;
    }
    const changed = changedLabels(before, rows);
    if (changed.length === 0) return;
    this.emit(this.menu, "ItemsPropertiesUpdated", changed.map((row) => [this.idOf(row.key), rowProps(row)]), []);
  }

  // ─── The bar ───

  /** GNOME takes its bar down and up again (extension reload): register anew each time. */
  private watchTheBar(): void {
    const bus = this.bus!;
    const signal = bus.mangle("/org/freedesktop/DBus", "org.freedesktop.DBus", "NameOwnerChanged");
    bus.signals.on(signal, ([name, , owner]: string[]) => {
      if (name === WATCHER && owner) this.register();
    });
    bus.addMatch(
      `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${WATCHER}'`,
      (err) => { if (err) console.warn("[Tray] cannot watch the bar:", err.message); },
    );
  }

  private register(): void {
    this.open = false;
    const call = (iface: string, member: string, signature: string, body: unknown[], done: (err: { message: string } | null, value?: any) => void) =>
      this.bus?.invoke({ destination: WATCHER, path: WATCHER_PATH, interface: iface, member, signature, body }, done);

    // A watcher with no host accepts items that nobody draws.
    call(PROPERTIES_IFACE, "Get", "ss", [WATCHER, "IsStatusNotifierHostRegistered"], (err, value) => {
      if (err || !value?.[1]?.[0]) return this.report(false);
      call(WATCHER, "RegisterStatusNotifierItem", "s", [ITEM_PATH], (failure) => {
        if (failure) console.warn("[Tray] the bar refused the indicator:", failure.message);
        this.report(!failure);
      });
    });
  }

  private report(available: boolean): void {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
    if (available === this.available) return;
    this.available = available;
    console.log(`[Tray] Linux indicator ${available ? "shown" : "unavailable, using the plain icon"}`);
    this.options.onAvailable(available);
  }

  private lost(reason: string): void {
    if (!this.bus && this.available === false) return;
    console.warn(`[Tray] session bus unavailable: ${reason}`);
    this.bus = null;
    this.open = false;
    this.report(false);
  }

  /**
   * The library throws, inside its socket handler, on a reply it cannot encode:
   * any program asking for an unknown property would crash the agent.
   */
  private guardReplies(): void {
    const connection = this.bus?.connection as any;
    if (!connection) return;
    const send = connection.message;
    connection.message = (msg: any) => {
      try {
        send(msg);
      } catch (err) {
        console.warn("[Tray] reply not sent:", (err as Error).message);
        if (!msg.replySerial || !msg.destination) return;
        this.bus?.sendError({ serial: msg.replySerial, sender: msg.destination }, "org.freedesktop.DBus.Error.InvalidArgs", "Not available");
      }
    };
  }

  private emit(target: EventEmitter, signal: string, ...args: unknown[]): void {
    if (this.bus) target.emit(signal, ...args);
  }

  // ─── What the bar reads ───

  private describeItem(): void {
    const activate = () => this.options.onActivate();
    const nothing = () => undefined;
    Object.assign(this.item, {
      Activate: activate,
      SecondaryActivate: nothing,
      XAyatanaSecondaryActivate: nothing,
      ContextMenu: nothing,
      Scroll: nothing,
      Id: "docuflow-agent",
      Category: "ApplicationStatus",
      Status: "Active",
      Title: "DocuFlow",
      WindowId: 0,
      IconThemePath: "",
      IconPixmap: [],
      IconAccessibleDesc: "DocuFlow",
      OverlayIconName: "",
      OverlayIconPixmap: [],
      AttentionIconName: "",
      AttentionIconPixmap: [],
      AttentionAccessibleDesc: "",
      AttentionMovieName: "",
      ToolTip: ["", [], "DocuFlow", ""],
      ItemIsMenu: false,
      Menu: MENU_PATH,
      XAyatanaOrderingIndex: 0,
    });
    Object.defineProperties(this.item, {
      IconName: { get: () => this.icon },
      XAyatanaLabel: { get: () => this.label },
      XAyatanaLabelGuide: { get: () => this.guide },
    });
  }

  private describeMenu(): void {
    const propsOf = (id: number): MenuProps | null => {
      if (id === ROOT_ID) return ROOT_PROPS;
      const row = this.rows.find((r) => this.idOf(r.key) === id);
      return row ? rowProps(row) : null;
    };
    const opening = (id: number) => { if (id === ROOT_ID) this.options.onMenuOpening(); };
    const event = (id: number, name: string) => {
      if (id === ROOT_ID) {
        if (name === "opened") this.open = true;
        if (name === "closed") this.open = false;
        return;
      }
      if (name !== "clicked") return;
      const row = this.rows.find((r) => this.idOf(r.key) === id);
      if (row?.kind === "item" && row.enabled) this.options.onSelect(row.key);
    };

    Object.assign(this.menu, {
      Version: 3,
      TextDirection: "ltr",
      Status: "normal",
      IconThemePath: [],
      GetLayout: (parentId: number) => {
        const layout = menuLayout(this.rows, (key) => this.idOf(key));
        if (parentId === ROOT_ID) return [this.revision, layout];
        return [this.revision, [parentId, propsOf(parentId) ?? [], []]];
      },
      GetGroupProperties: (ids: number[]) => {
        const wanted = ids.length > 0 ? ids : [ROOT_ID, ...this.rows.map((r) => this.idOf(r.key))];
        return wanted.flatMap((id) => {
          const props = propsOf(id);
          return props ? [[id, props]] : [];
        });
      },
      GetProperty: (id: number, name: string) =>
        propsOf(id)?.find(([key]) => key === name)?.[1] ?? new Error(`No property ${name}`),
      Event: (id: number, name: string) => event(id, name),
      EventGroup: (events: [number, string][]) => {
        events.forEach(([id, name]) => event(id, name));
        return [];
      },
      // Refreshing emits its own update signals, so the bar has nothing to re-read.
      AboutToShow: (id: number) => { opening(id); return false; },
      AboutToShowGroup: (ids: number[]) => { ids.forEach(opening); return [[], []]; },
    });
  }

  /** One id per key for good: a click sent on an older menu cannot reach another action. */
  private idOf(key: string): number {
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.ids.size + 1;
      this.ids.set(key, id);
    }
    return id;
  }
}
