export type Point = [number, number, number];
export type Material = 'wood' | 'water' | 'rock';
export type Primitive = 'block' | 'sphere' | 'cylinder';
export type Brush = 'add' | 'carve' | 'smooth';
export interface Operation {
  tool: Brush;
  radius: number;
  points: Point[];
}
export interface Draft {
  formatVersion: 1;
  material: Material;
  primitive: Primitive;
  operations: Operation[];
}
export interface ShapeStats {
  occupied: number;
  surfaceFaces: number;
  bounds: { min: Point; max: Point };
  silhouette: string;
}
export declare const GRID: 48;
export declare const TABLE_Y: 2;
export declare const MAX_OPERATIONS: 500;
export declare const MAX_POINTS_PER_OPERATION: 64;
export declare const MAX_TOTAL_POINTS: 2400;
export declare function decodeDraft(raw: unknown): Draft;
export declare function volumeIndex(x: number, y: number, z: number): number;
export declare function makeBlank(primitive: Primitive): Uint8Array;
export declare function replay(draft: Draft): Uint8Array;
export declare function shapeStats(volume: Uint8Array): ShapeStats;
