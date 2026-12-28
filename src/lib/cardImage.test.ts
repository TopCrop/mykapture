import { describe, expect, it } from "vitest";
import { fitLongSide, visibleRegion } from "./cardImage";

describe("card photos", () => {
  it("shrinks to a long side of 1600 pixels, either way up, and never enlarges", () => {
    expect(fitLongSide(4000, 3000)).toEqual({ width: 1600, height: 1200 });
    expect(fitLongSide(3000, 4000)).toEqual({ width: 1200, height: 1600 });
    expect(fitLongSide(1000, 600)).toEqual({ width: 1000, height: 600 });
  });

  it("crops to what the preview shows", () => {
    // A tall camera frame in a wide preview: full width, middle band.
    expect(visibleRegion(3000, 4000, 400, 200)).toEqual({ x: 0, y: 1250, width: 3000, height: 1500 });
    // A wide camera frame in a squarer preview: full height, middle columns.
    expect(visibleRegion(4000, 2000, 300, 300)).toEqual({ x: 1000, y: 0, width: 2000, height: 2000 });
  });
});
