/**
 * Tray rows as the `com.canonical.dbusmenu` protocol carries them.
 *
 * Shapes follow the D-Bus marshaller: a variant is `[signature, value]` and a
 * dictionary a list of `[key, variant]`.
 */

import type { TrayRow } from "./trayPresenter";

type Variant = [signature: string, value: unknown];
export type MenuProps = [name: string, value: Variant][];
export type MenuLayout = [id: number, props: MenuProps, children: Variant[]];
type ItemRow = Extract<TrayRow, { kind: "item" }>;

export const ROOT_ID = 0;

export function rowProps(row: TrayRow): MenuProps {
  if (row.kind === "separator") return [["type", ["s", "separator"]]];
  // A single underscore marks a keyboard mnemonic.
  return [["label", ["s", row.label.replace(/_/g, "__")]], ["enabled", ["b", row.enabled]]];
}

export const ROOT_PROPS: MenuProps = [["children-display", ["s", "submenu"]]];

export function menuLayout(rows: TrayRow[], idOf: (key: string) => number): MenuLayout {
  return [ROOT_ID, ROOT_PROPS, rows.map((row) => ["(ia{sv}av)", [idOf(row.key), rowProps(row), []]])];
}

/** Same rows in the same order; only their labels may differ. */
export function sameStructure(a: TrayRow[], b: TrayRow[]): boolean {
  const shape = (rows: TrayRow[]) => JSON.stringify(rows.map((r) => [r.key, r.kind, r.kind === "item" && r.enabled]));
  return shape(a) === shape(b);
}

/** Rows of `after` whose label moved, for two menus of the same structure. */
export function changedLabels(before: TrayRow[], after: TrayRow[]): ItemRow[] {
  return after.filter((row, i): row is ItemRow => {
    const old = before[i];
    return row.kind === "item" && old?.kind === "item" && old.label !== row.label;
  });
}
