import { useState } from "react";
import { IMAGE_NO_LONGER_KEPT } from "./activity";

/**
 * A capture's image. One that cannot be read leaves a quiet placeholder in the
 * same frame instead of the browser's broken-image icon (F79). One that left
 * storage (`kept` false, #68) says so without being requested.
 */
export function V2CaptureImage({
  src,
  alt,
  lazy = false,
  kept = true,
}: {
  src: string;
  alt: string;
  lazy?: boolean;
  kept?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!kept) {
    return <span className="df-capture-missing">{IMAGE_NO_LONGER_KEPT}</span>;
  }
  if (failedSrc === src) {
    return <span className="df-capture-missing">Image unavailable</span>;
  }
  return <img src={src} alt={alt} loading={lazy ? "lazy" : undefined} onError={() => setFailedSrc(src)} />;
}
