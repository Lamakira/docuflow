/** The part of the library the agent uses; its own types leave out the server side. */
declare module "@homebridge/dbus-native" {
  import type { EventEmitter } from "node:events";

  type Callback = (error: { message: string } | null, value?: any) => void;

  export interface MessageBus {
    connection: EventEmitter;
    signals: EventEmitter;
    invoke(message: Record<string, unknown>, callback: Callback): void;
    sendError(message: { serial: number; sender: string }, name: string, text: string): void;
    mangle(path: string, iface: string, member: string): string;
    addMatch(rule: string, callback: Callback): void;
    exportInterface(implementation: EventEmitter, path: string, description: object): void;
  }

  export function sessionBus(): MessageBus;
}
