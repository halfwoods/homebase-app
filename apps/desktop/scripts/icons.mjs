// Draws the app icon from assets/icon.svg into the files each platform wants: build/icon.icns (macOS),
// build/icon.ico (Windows), build/icon.png and build/icons/*.png (Linux and the window icon). Run it after changing
// the SVG and commit what it writes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import png2icons from "png2icons";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const svg = readFileSync(join(desktop, "assets", "icon.svg"));
const build = join(desktop, "build");
mkdirSync(join(build, "icons"), { recursive: true });

const render = (size) => new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();

const large = render(1024);
writeFileSync(join(build, "icon.png"), large);
for (const size of [16, 32, 48, 64, 128, 256, 512, 1024]) writeFileSync(join(build, "icons", `${size}x${size}.png`), render(size));

const icns = png2icons.createICNS(large, png2icons.BICUBIC2, 0);
const ico = png2icons.createICO(render(256), png2icons.BICUBIC2, 0, false, true);
if (!icns || !ico) throw new Error("Couldn't make the icon files");
writeFileSync(join(build, "icon.icns"), icns);
writeFileSync(join(build, "icon.ico"), ico);
console.log("Wrote build/icon.icns, build/icon.ico, build/icon.png and build/icons/");
