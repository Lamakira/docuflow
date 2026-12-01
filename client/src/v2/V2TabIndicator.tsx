import { useEffect, useRef } from "react";

const ACTIVE_TAB = ':scope > .df-tab[data-active="true"], :scope > .df-tab[data-state="active"]';

/** A pointer press counts for the change it causes; a route that answers later than this is programmatic. */
const POINTER_WINDOW_MS = 1500;

/**
 * The amber underline of a `.df-tabs` strip: one bar that slides to the active tab. Render it as the
 * strip's last child. It slides only for a change that began with a pointer press; keyboard, first paint
 * and programmatic changes move it instantly, and so does `prefers-reduced-motion` (in CSS). Only
 * `transform` moves: translateX to the tab's offsetLeft, scaleX to its width on a 1px-wide bar.
 * The strip persists across tab switches (one route pattern with an optional :tab), so no position
 * is carried between mounts.
 */
export function V2TabIndicator() {
  const bar = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const indicator = bar.current;
    const strip = indicator?.parentElement;
    if (!indicator || !strip) return;

    let pointerAt = 0;
    let shownTab: Element | null = null;
    let watched: Element | null = null;

    const resizes = new ResizeObserver(() => measure());

    function measure() {
      if (!indicator || !strip) return;
      const tab = strip.querySelector<HTMLElement>(ACTIVE_TAB);
      if (tab !== watched) {
        if (watched) resizes.unobserve(watched);
        if (tab) resizes.observe(tab);
        watched = tab;
      }
      if (!tab) {
        indicator.removeAttribute("data-ready");
        indicator.dataset.motion = "instant";
        shownTab = null;
        return;
      }
      const transform = `translateX(${tab.offsetLeft}px) scaleX(${tab.offsetWidth})`;
      const moved = shownTab !== null && tab !== shownTab;
      // A re-measure that lands where the bar already goes (the observer firing for the tab it
      // just started watching, a font load) must not touch data-motion: switching it to
      // "instant" mid-slide drops the transition and the bar jumps to the end.
      if (!moved && indicator.style.transform === transform) {
        shownTab = tab;
        return;
      }
      if (moved) {
        const byPointer = Date.now() - pointerAt < POINTER_WINDOW_MS;
        indicator.dataset.motion = byPointer ? "slide" : "instant";
        pointerAt = 0;
      } else if (shownTab === null) {
        indicator.dataset.motion = "instant";
      }
      // Otherwise a resize of the same tab keeps the current motion: a slide retargets.
      indicator.style.transform = transform;
      indicator.dataset.ready = "true";
      shownTab = tab;
    }

    const onPointerDown = () => {
      pointerAt = Date.now();
    };
    const onKeyDown = () => {
      pointerAt = 0;
    };
    strip.addEventListener("pointerdown", onPointerDown);
    strip.addEventListener("keydown", onKeyDown);

    const changes = new MutationObserver(measure);
    changes.observe(strip, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-active", "data-state"],
    });
    resizes.observe(strip);
    void document.fonts?.ready.then(measure);
    measure();

    return () => {
      strip.removeEventListener("pointerdown", onPointerDown);
      strip.removeEventListener("keydown", onKeyDown);
      changes.disconnect();
      resizes.disconnect();
    };
  }, []);

  return <span ref={bar} className="df-tab-indicator" data-motion="instant" aria-hidden="true" />;
}
