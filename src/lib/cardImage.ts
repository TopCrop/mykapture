export const CARD_LONG_SIDE = 1600;
export const CARD_JPEG_QUALITY = 0.8;

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a video frame that is visible in a box styled `object-fit: cover`. */
export function visibleRegion(videoWidth: number, videoHeight: number, boxWidth: number, boxHeight: number): Region {
  const scale = Math.max(boxWidth / videoWidth, boxHeight / videoHeight);
  const width = boxWidth / scale;
  const height = boxHeight / scale;
  return { x: (videoWidth - width) / 2, y: (videoHeight - height) / 2, width, height };
}

/** Shrinks so the long side is at most CARD_LONG_SIDE. Never enlarges. */
export function fitLongSide(width: number, height: number) {
  const ratio = Math.min(1, CARD_LONG_SIDE / Math.max(width, height));
  return { width: Math.round(width * ratio), height: Math.round(height * ratio) };
}

/** Resizes and compresses once, straight from the camera frame or uploaded image. */
export function toCardJpeg(source: CanvasImageSource, region: Region): string {
  const { width, height } = fitLongSide(region.width, region.height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, region.x, region.y, region.width, region.height, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", CARD_JPEG_QUALITY);
}
