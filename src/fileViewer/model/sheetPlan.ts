import { camera, cameraFrame } from "./camera";
import { modes, units, type Axis, type Budget, type ModelInfo, type Shading, type SheetRequest, type Unit } from "./types";

export type PoseState = { clip: number | null; time: number };
export type PreviewState = PoseState & { shading: Shading; upAxis: Axis; skeleton: boolean; unit?: Unit | "" };

export function checkSheetRequest(request: SheetRequest) {
  const { size, shading, layout, clip, time, skeleton, upAxis, path, tabId } = request;
  if (size !== undefined && (!Number.isInteger(size) || size < 512 || size > 2048))
    throw new Error("Sheet size must be an integer from 512 to 2048 pixels.");
  if (shading !== undefined && !modes.includes(shading))
    throw new Error("Choose a shading mode of " + modes.join(", ") + ".");
  if (layout !== undefined && layout !== "orthographic" && layout !== "turntable")
    throw new Error("Choose orthographic or turntable for layout.");
  if (upAxis !== undefined && !["X", "Y", "Z"].includes(upAxis))
    throw new Error("Choose X, Y or Z for upAxis.");
  if (request.sourceUnit !== undefined && !Object.keys(units).includes(request.sourceUnit))
    throw new Error("Choose m, cm, mm or in for sourceUnit.");
  if (skeleton !== undefined && typeof skeleton !== "boolean")
    throw new Error("skeleton must be a boolean.");
  if (clip !== undefined && !(typeof clip === "string" && clip.length) && !(Number.isInteger(clip) && Number(clip) >= 0))
    throw new Error("Supply a clip name or zero-based clip index.");
  if (time !== undefined && (!Number.isFinite(time) || time < 0))
    throw new Error("Animation time must be in seconds, starting at zero.");
  for (const id of [path, tabId]) {
    if (id != null && (typeof id !== "string" || !id.trim()))
      throw new Error("A model path or tabId must be a non-empty string.");
  }
}

// Choose a readable 1/2/5 scale bar that fits the lower-left margin.
export function scaleBar(unitsPerPixel: number, metresPerUnit: number | null, cell: number) {
  const perPixel = unitsPerPixel * (metresPerUnit ?? 1);
  if (!(perPixel > 0) || !Number.isFinite(perPixel)) return null;
  const target = cell * 0.22 * perPixel;
  const mag = 10 ** Math.floor(Math.log10(target));
  const value = (target >= 5 * mag ? 5 : target >= 2 * mag ? 2 : 1) * mag;
  const suffix = !metresPerUnit ? "units" : value >= 1 ? "m" : value >= 0.01 ? "cm" : "mm";
  const number = suffix === "units" ? value : value / units[suffix];
  return { length: value / perPixel, label: Number(number.toPrecision(4)) + " " + suffix };
}

export function sheetPose(info: Pick<ModelInfo, "clips">, request: SheetRequest, active?: PoseState): PoseState {
  const { clips } = info;
  let clip = active?.clip ?? null;
  if (typeof request.clip === "string") {
    clip = clips.findIndex(c => c.name === request.clip);
    if (clip >= 0 && clips.some((c, i) => i !== clip && c.name === request.clip))
      throw new Error("More than one clip has this name. Supply a zero-based clip index.");
  } else if (request.clip !== undefined) clip = request.clip;
  const time = request.time ?? (request.clip === undefined ? active?.time ?? 0 : 0);
  if (clip === null) {
    if (time) throw new Error("Choose a clip before setting the animation time.");
  } else {
    if (!clips[clip]) throw new Error("Unknown animation clip. Available clips include " +
      (clips.map(c => c.name).slice(0, 20).join(", ") || "none") + ".");
    if (time > clips[clip].duration + 0.00001)
      throw new Error("Animation time exceeds this clip's duration of " + clips[clip].duration + " s.");
  }
  return { clip, time };
}

export function sheetViews(up: Axis, layout: "orthographic" | "turntable", bounds: Budget) {
  const cameras = layout === "turntable"
    ? [0, 90, 180, 270].map(deg => ({
        label: deg + "°",
        camera: { ...camera(up, "Front"), yaw: deg * Math.PI / 180, pitch: Math.PI / 12 },
      }))
    : (["Front", "Back", "Left", "Iso"] as const).map(label => ({ label, camera: camera(up, label) }));
  // A common ortho scale keeps proportions comparable between elevations.
  const fit = Math.max(...cameras.map(v => cameraFrame(v.camera, bounds, 1).fit));
  return { cameras, fit };
}
