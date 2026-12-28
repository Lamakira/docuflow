import { useEffect } from "react";

/**
 * One request per font. Asked for both at once, Fontshare returns the
 * first and may answer the second with a font nobody asked for; the text then
 * falls back to the system font, and the browser keeps that answer for a day.
 */
const V2_FONTS = ["cabinet-grotesk@800,700", "switzer@400,500,600,700"];

/**
 * Shares one resource between many users: `setup` runs for the first, the
 * teardown it returns runs when the last one lets go. A user that unmounts
 * while another still needs the resource therefore removes nothing.
 */
export function createRefCounted(setup: () => () => void): () => () => void {
  let users = 0;
  let teardown: (() => void) | null = null;
  return () => {
    if (users++ === 0) teardown = setup();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--users === 0) {
        teardown?.();
        teardown = null;
      }
    };
  };
}

export function mountV2Fonts(): () => void {
  const links = V2_FONTS.map((font) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `https://api.fontshare.com/v2/css?f[]=${font}&display=swap`;
    link.setAttribute("data-df-v2-fonts", "true");
    document.head.appendChild(link);
    return link;
  });
  return () => links.forEach((link) => link.remove());
}

const acquireFonts = createRefCounted(mountV2Fonts);

/**
 * Loads the v2 fonts for whichever v2 surfaces are mounted. Reference-counted:
 * the rail's lockup and the shell both call it, and either may unmount first.
 */
export function useV2Fonts() {
  useEffect(() => acquireFonts(), []);
}
