export const modelPath = (path: string) => /\.(glb|gltf|obj|stl|fbx|ply|off)$/i.test(path);
export const modes = ["pbr", "matcap", "wireframe", "normals", "uv"] as const;
export type Shading = typeof modes[number];
export const modeLabels: Record<Shading, string> = {
  pbr: "PBR", matcap: "Matcap", wireframe: "Wireframe", normals: "Normals", uv: "UV Checker",
};
export type Axis = "X" | "Y" | "Z";
export const units = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254 } as const;
export type Unit = keyof typeof units;
export type Vector = [number, number, number];
export type ModelFile = { path: string; root: string; target: string | null };
export type Budget = {
  vertices: number; submittedVertices: number; triangles: number; points: number; lines: number;
  drawCalls: number; meshes: number; materials: number; missingUv: number; missingNormals: number;
  min: Vector; max: Vector; dimensions: Vector;
};
export type Geometry = {
  mode: "triangles" | "points" | "lines";
  missingUv: boolean;
  position: number; normal: number; tangent: number | null; uv: number | null; uv1: number | null; color: number | null;
  joints: (number | null)[]; weights: (number | null)[];
  vertices: number; indices: number; count: number; morph: number; morphStride: number; targets: number;
};
export type TextureSlot = {
  image: number; uv: number; offset: [number, number]; scale: [number, number];
  rotation: number; wrap: [number, number]; nearest: boolean;
};
export type Material = {
  name: string; color: [number, number, number, number]; metallic: number; roughness: number;
  emissive: Vector; normalScale: number; occlusionStrength: number;
  base: TextureSlot | null; metalRough: TextureSlot | null; normal: TextureSlot | null;
  roughnessMap?: TextureSlot; metallicMap?: TextureSlot; opacityMap?: TextureSlot;
  ao: TextureSlot | null; emission: TextureSlot | null; alphaCutoff: number;
  blend: boolean; unlit: boolean; doubleSided: boolean;
};
export type ModelTexture = {
  previewWidth: number; previewHeight: number;
  width: number; height: number; name: string; mime: string; offset: number; length: number;
};
export type Draw = {
  geometry: number; node: number; instances: number; palette: number | null; weights: number; material: number | null;
};
export type ModelInfo = {
  format: string; budget: Budget; warnings: string[]; geometry: Geometry[]; draws: Draw[];
  materials: Material[]; textures: ModelTexture[]; metresPerUnit: number | null; upAxis: Axis | null;
  pose: number; matrices: number; weights: number;
  joints: { node: number; name: string; parent: number | null; depth: number }[];
  clips: { name: string; duration: number }[];
  clipBounds: (number[] | null)[];
};
export type SheetRequest = {
  path?: string | null; tabId?: string | null; shading?: Shading; size?: number;
  layout?: "orthographic" | "turntable"; clip?: string | number; time?: number;
  skeleton?: boolean; upAxis?: Axis; sourceUnit?: Unit;
};
export type EncodedView = {
  mimeType: "image/png"; data: string; width: number; height: number;
  sourceWidth: number; sourceHeight: number;
};
export type ModelSummary = ReturnType<typeof summarize>;
export type ModelSheet = EncodedView & {
  capturedElement: "model_sheet"; path: string; views: string[]; shading: Shading;
  layout: "orthographic" | "turntable"; upAxis: Axis; skeleton: boolean;
  clip: string | null; clipIndex: number | null; time: number;
  unitsPerPixel: number; metresPerPixel: number | null;
  model: ModelSummary;
};
export type PreviewImage = Omit<ModelSheet, "data"> & { blob: Blob };
export function summarize(info: ModelInfo, unit?: Unit | "") {
  const assumedSourceUnit = info.metresPerUnit == null && unit ? unit : null;
  const metresPerUnit = assumedSourceUnit ? units[assumedSourceUnit] : info.metresPerUnit;
  return {
    format: info.format, budget: info.budget, metresPerUnit, assumedSourceUnit, upAxis: info.upAxis,
    dimensionsMetres: metresPerUnit == null ? null : info.budget.dimensions.map(d => d * metresPerUnit),
    warnings: info.warnings.slice(), joints: info.joints.length,
    clips: info.clips.map(({ name, duration }) => ({ name, duration })),
    textures: info.textures.map(({ name, width, height, previewWidth, previewHeight, mime }) =>
      ({ name, width, height, previewWidth, previewHeight, mime })),
  };
}
export type ViewerHandle = {
  path: string;
  target: string | null;
  error: string | null;
  loaded: boolean;
  rendered: () => boolean;
  summary: () => ModelSummary | null;
  sheet: (request: SheetRequest) => Promise<ModelSheet>;
  screenshot: (maxWidth: number, maxHeight: number) => Promise<EncodedView>;
};
