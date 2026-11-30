import { useEffect, useState } from "react";

/** True once `on` has held for `delay` ms; false as soon as it drops. */
export function useHeld(on: boolean, delay: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) {
      setHeld(false);
      return;
    }
    const timer = window.setTimeout(() => setHeld(true), delay);
    return () => window.clearTimeout(timer);
  }, [on, delay]);
  return held;
}
