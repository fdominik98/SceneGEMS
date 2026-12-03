import { taskRowSchema, type TaskRow } from "../../domain/cluster/historyApi";
import { classViewSchema } from "../../domain/cluster/schemas";
import { sampleClass } from "./clusterViews";
import { sampleTaskRow } from "./historyViews";
import { groupFecs, type EncounterCode } from "../../features/history/analytics/analyticsModel";
import { layoutFigure } from "../../features/history/analytics/figureLayout";
import type { FigureScene, PathShape, TextShape } from "../../features/history/analytics/figureScene";
import type { BarPanel, Figure, LinePanel, MapPanel, ScatterPanel, ViolinPanel } from "../../features/history/analytics/figureTypes";
import { paperScene } from "../../features/history/analytics/paperFigure";
import { textWidth } from "../../features/history/analytics/textMetrics";

/** What the tests of the analytics have in common: two FECs with their tasks, and what is read from a figure and its drawing. */

export function coverage(planned: number, complete: number) {
  return { planned, complete, lost: planned - complete, in_flight: 0, cancelled: 0, not_reached: 0 };
}

export const fecs = [
  classViewSchema.parse(sampleClass({ fec_id: "a", state: "partial", vessel_count: 2, steps: { scene_generation: coverage(2, 2), trajectory_generation: coverage(2, 1), simulation: coverage(2, 1) } })),
  classViewSchema.parse(sampleClass({ fec_id: "b", state: "abandoned", vessel_count: 3, steps: { scene_generation: coverage(2, 0), trajectory_generation: coverage(2, 0), simulation: coverage(2, 0) } })),
];
const encounters = new Map<string, EncounterCode[]>([["a", ["HO", "CrS"]]]);
export const byVessels = groupFecs(fecs, encounters, "vessels");
export const byEncounter = groupFecs(fecs, encounters, "encounter");

let nextId = 1;
export const task = (overrides: Record<string, unknown>): TaskRow => taskRowSchema.parse(sampleTaskRow({ task_id: (nextId += 1), ...overrides }));

export const find = (figures: readonly Figure[], id: string): Figure => figures.find((figure) => figure.id === id)!;
export const line = (figure: Figure, panel = 0) => figure.panels[panel] as LinePanel;
export const violin = (figure: Figure) => figure.panels[0] as ViolinPanel;
export const bar = (figure: Figure, panel = 0) => figure.panels[panel] as BarPanel;
export const scatter = (figure: Figure) => figure.panels[0] as ScatterPanel;
export const map = (figure: Figure, panel = 0) => figure.panels[panel] as MapPanel;
export const ys = (figure: Figure, series: number, panel = 0) => line(figure, panel).lines[series]!.points.map((point) => point.y);
/** The counts each bar is labeled with, by the name of its series. */
export const labels = (figure: Figure, panel = 0) => Object.fromEntries(bar(figure, panel).bars.map((of) => [figure.series[of.series]!.name, of.points.map((point) => point.label)]));

/** Whether every figure can be drawn at any width and for a paper, with an id of its own. */
export function drawable(figures: readonly Figure[]): boolean {
  return (
    new Set(figures.map((figure) => figure.id)).size === figures.length &&
    figures.every((figure) => [...[260, 480, 720, 1400].map((width) => layoutFigure(figure, width)), paperScene(figure)].every((scene) => scene.height > 0 && !JSON.stringify(scene.shapes).includes("null")))
  );
}

/** A figure around panels, its series in the slots in their order. */
export function figureOf(panels: Figure["panels"], names: string[] = ["Runs"], overrides: Partial<Figure> = {}): Figure {
  return { id: "f", title: "A figure", note: "", series: names.map((name, slot) => ({ name, slot })), panels, ...overrides };
}

export const textsOf = (scene: FigureScene) => scene.shapes.filter((shape): shape is TextShape => shape.kind === "text");
export const words = (scene: FigureScene) => textsOf(scene).map((shape) => shape.text);
export const textAt = (scene: FigureScene, content: string) => textsOf(scene).find((shape) => shape.text === content)!;
/** The shapes drawn or filled in a color. */
export const pathsOf = (scene: FigureScene, color: string) => scene.shapes.filter((shape): shape is PathShape => shape.kind === "path" && (shape.stroke === color || shape.fill === color));

/** The box around a shape. */
export function extentOf(shape: PathShape): { left: number; right: number; top: number; bottom: number } {
  const points = shape.commands.flatMap((command) => (command[0] === "Z" ? [] : [command.slice(-2) as [number, number]]));
  const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

/** Every text with the box it covers. */
export function boxes(scene: FigureScene): { text: string; left: number; right: number; y: number }[] {
  return textsOf(scene)
    .filter((shape) => !shape.rotated)
    .map((shape) => {
      const width = textWidth(shape.text, shape.size);
      const left = shape.x - (shape.anchor === "start" ? 0 : shape.anchor === "middle" ? width / 2 : width);
      return { text: shape.text, left, right: left + width, y: shape.y };
    });
}

/** The texts that are not inside the figure. */
export function textsOutside(scene: FigureScene): string[] {
  return boxes(scene).flatMap((box) => (box.left < -0.5 || box.right > scene.width + 0.5 || box.y > scene.height ? [box.text] : []));
}
