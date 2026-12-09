// Geometry file formats. Browsers can't read disk paths, so file parms hold the file itself (text, or a data URL for
// binary files) and readers are picked by sniffing the content. Writers are picked by the output file extension.
import type { Geometry } from './geometry.ts';
import { parseOBJ, toOBJ } from './obj.ts';

export type GeometryReader = {
  name: string;
  /** True when this reader understands the content. `text()` decodes lazily (UTF-8). */
  sniff: (bytes: Uint8Array, text: () => string) => boolean;
  read: (bytes: Uint8Array, text: () => string) => Geometry;
};
export type GeometryWriter = { ext: string; label: string; write: (geo: Geometry) => string | Uint8Array };

/** Tried in order before the OBJ fallback; feature packs push their formats here. */
export const geometryReaders: GeometryReader[] = [];
export const geometryWriters: GeometryWriter[] = [{ ext: 'obj', label: 'Wavefront OBJ', write: toOBJ }];

/** File parm value → bytes: data URLs (binary files) are base64-decoded, plain strings are UTF-8 encoded. */
export function fileBytes(value: string): Uint8Array {
  const m = /^data:[^,]*;base64,/.exec(value);
  if (!m) return new TextEncoder().encode(value);
  const bin = atob(value.slice(m[0].length));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function readGeometryFile(value: string): Geometry {
  const bytes = fileBytes(value);
  let t: string | undefined;
  const text = () => (t ??= value.startsWith('data:') ? new TextDecoder().decode(bytes) : value);
  for (const r of geometryReaders) if (r.sniff(bytes, text)) return r.read(bytes, text);
  return parseOBJ(text());
}

/** Writes geometry in the format of the file name's extension (OBJ when unknown). */
export function writeGeometryFile(fileName: string, geo: Geometry): string | Uint8Array {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1].toLowerCase() ?? 'obj';
  return (geometryWriters.find((w) => w.ext === ext) ?? geometryWriters[0]).write(geo);
}
