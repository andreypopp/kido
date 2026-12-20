export type Constituent = { name: string; amplitude: number; speed: number; phase: number };
export type Harbour = { name: string; datum: number; constituents: Constituent[] };

export const harbours = new Map<string, Harbour>([
  ["cuxhaven", { name: "Cuxhaven", datum: 1.64, constituents: [
    { name: "M2", amplitude: 1.36, speed: 28.984, phase: 336.1 },
    { name: "S2", amplitude: 0.35, speed: 30.0, phase: 46.3 },
    { name: "N2", amplitude: 0.22, speed: 28.44, phase: 311.9 },
  ] }],
  ["hamburg", { name: "Hamburg", datum: 2.11, constituents: [
    { name: "M2", amplitude: 1.52, speed: 28.984, phase: 68.4 },
    { name: "S2", amplitude: 0.37, speed: 30.0, phase: 140.9 },
    { name: "M4", amplitude: 0.17, speed: 57.968, phase: 201.5 },
  ] }],
  ["brest", { name: "Brest", datum: 4.13, constituents: [
    { name: "M2", amplitude: 2.05, speed: 28.984, phase: 138.2 },
    { name: "S2", amplitude: 0.75, speed: 30.0, phase: 178.0 },
  ] }],
]);

const radians = (degrees: number) => (degrees * Math.PI) / 180;

export function level(harbour: Harbour, at: Date): number {
  const hours = at.getTime() / 3_600_000;
  return harbour.constituents.reduce(
    (sum, c) => sum + c.amplitude * Math.cos(radians(c.speed * hours - c.phase)),
    harbour.datum,
  );
}

export function predict(harbour: Harbour, from: Date, hours: number) {
  return Array.from({ length: hours }, (_, hour) => {
    const at = new Date(from.getTime() + hour * 3_600_000);
    return { at: at.toISOString(), metres: Number(level(harbour, at).toFixed(2)) };
  });
}
