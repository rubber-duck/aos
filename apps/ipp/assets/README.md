# Cyber Glass icons

The Shell and IPP windows use a subset of the [Tabler Icons outline webfont 3.34.1](https://www.npmjs.com/package/@tabler/icons-webfont/v/3.34.1). The browser bundle includes [the upstream MIT notice](TablerIcons-MIT.txt) and the converted IPPF asset. Rendering needs no external requests or installed fonts.

To add a glyph, look up its code point in the package's `dist/tabler-icons.css` and update [the symbol map](../grid/symbols.js). Regenerate from the AOS root with the IPP checkout's FontTools environment. The build reuses the checked-in subset.

```sh
ipp=${IPP_ROOT:-../ipp}
python="$ipp/.venv/bin/python"
tmp=$(mktemp -d)
archive=$(npm pack --silent --ignore-scripts --pack-destination "$tmp" @tabler/icons-webfont@3.34.1)
tar -xf "$tmp/$archive" -C "$tmp"
glyphs=$(node --input-type=module -e 'import { symbols } from "./apps/ipp/grid/symbols.js"; console.log(Object.values(symbols).join(""))')
"$python" -m fontTools.subset "$tmp/package/dist/fonts/tabler-icons-outline.ttf" --text="$glyphs" --no-hinting --output-file="$tmp/icons.ttf"
"$python" "$ipp/tools/assets/convert_surface_asset.py" font "$tmp/icons.ttf" apps/ipp/assets/tabler.ippf
cp "$tmp/package/LICENSE" apps/ipp/assets/TablerIcons-MIT.txt
```
