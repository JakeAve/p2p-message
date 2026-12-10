/// One-off generator: renders the PWA app icons into client/icons/ from the
/// default favicon (the wax seal). Run with `deno task icons` when the seal
/// or its colors change, then commit the output. Never imported at runtime.
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const RESVG_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@resvg/resvg-wasm@2.6.2/index_bg.wasm";
const BG = "#eef1f5"; // --bg, light default theme

const repoRoot = new URL("../", import.meta.url);
const seal = await Deno.readTextFile(
  new URL("client/favicons/default.svg", repoRoot),
);
const sealUri = `data:image/svg+xml;base64,${btoa(seal)}`;

/** Square icon: seal centered on a solid background, `inset` of the edge left clear. */
function iconSvg(inset: number): string {
  const s = 512, pad = s * inset, size = s - 2 * pad;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}">` +
    `<rect width="${s}" height="${s}" fill="${BG}"/>` +
    `<image href="${sealUri}" x="${pad}" y="${pad}" width="${size}" height="${size}"/>` +
    `</svg>`;
}

await initWasm(await fetch(RESVG_WASM_URL));

// Maskable icons are cropped to a circle of 80% diameter, so the seal sits
// well inside that safe zone.
const outputs: [string, number, number][] = [
  ["icon-192.png", 192, 0.04],
  ["icon-512.png", 512, 0.04],
  ["maskable-512.png", 512, 0.16],
  ["apple-touch-icon.png", 180, 0.08],
];
await Deno.mkdir(new URL("client/icons/", repoRoot), { recursive: true });
for (const [name, width, inset] of outputs) {
  const png = new Resvg(iconSvg(inset), {
    fitTo: { mode: "width", value: width },
  })
    .render().asPng();
  const out = new URL(`client/icons/${name}`, repoRoot);
  await Deno.writeFile(out, png);
  console.log(`wrote ${out.pathname} (${png.byteLength} bytes)`);
}
