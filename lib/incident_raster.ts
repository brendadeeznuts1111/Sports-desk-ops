/**
 * Small fixed-grid drawing surface. The BMP header lets Bun.Image consume
 * the opaque BGRA pixels without Canvas, external fonts, or an SVG renderer.
 */
const alphabet: Readonly<Record<string, string>> = {
  A: "0e11111f111111",
  B: "1e11111e11111e",
  C: "0f10101010100f",
  D: "1e11111111111e",
  E: "1f10101e10101f",
  F: "1f10101e101010",
  G: "0f10101311110f",
  H: "1111111f111111",
  I: "0e04040404040e",
  J: "0702020202120c",
  K: "11121418141211",
  L: "1010101010101f",
  M: "111b1515111111",
  N: "11191915131311",
  O: "0e11111111110e",
  P: "1e11111e101010",
  Q: "0e11111115120d",
  R: "1e11111e141211",
  S: "0f10100e01011e",
  T: "1f040404040404",
  U: "1111111111110e",
  V: "11111111110a04",
  W: "1111111515150a",
  X: "11110a040a1111",
  Y: "11110a04040404",
  Z: "1f01020408101f",
  0: "0e11131519110e",
  1: "040c040404040e",
  2: "1e01010e10101f",
  3: "1e01010e01011e",
  4: "02060a121f0202",
  5: "1f10101e01011e",
  6: "0e10101e11110e",
  7: "1f010204080808",
  8: "0e11110e11110e",
  9: "0e11110f01010e",
  "/": "01010204081010",
  "-": "0000001f000000",
  ".": "00000000000606",
  ",": "00000000060408",
  ":": "00060600060600",
  "#": "0a1f0a0a1f0a00",
  "+": "0004041f040400",
  $: "040f140e051e04",
  "%": "19190204081313",
  "?": "0e110102040004",
};

export class IncidentRaster {
  readonly #bytes: Uint8Array<ArrayBuffer>;
  readonly #pixels: Uint32Array;
  constructor(
    readonly width: number,
    readonly height: number,
    background: number,
  ) {
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 1200 ||
      height > 630
    )
      throw new RangeError("ERR_ARTIFACT_SIZE");
    const offset = 56;
    this.#bytes = new Uint8Array(offset + width * height * 4);
    const header = new DataView(this.#bytes.buffer);
    header.setUint16(0, 0x4d42, true);
    header.setUint32(2, this.#bytes.length, true);
    header.setUint32(10, offset, true);
    header.setUint32(14, 40, true);
    header.setUint32(18, width, true);
    header.setInt32(22, -height, true); // top-down DIB
    header.setUint16(26, 1, true);
    header.setUint16(28, 32, true);
    header.setUint32(34, width * height * 4, true);
    this.#pixels = new Uint32Array(this.#bytes.buffer, offset);
    this.#pixels.fill(background | 0xff000000);
  }
  rect(x: number, y: number, w: number, h: number, color: number) {
    const left = Math.max(0, Math.round(x)),
      right = Math.min(this.width, Math.round(x + w));
    if (right <= left) return;
    const bottom = Math.min(this.height, Math.round(y + h));
    for (let row = Math.max(0, Math.round(y)); row < bottom; row++) {
      this.#pixels.fill(
        color | 0xff000000,
        row * this.width + left,
        row * this.width + right,
      );
    }
  }
  line(x: number, y: number, x2: number, y2: number, color: number) {
    const steps = Math.ceil(Math.max(Math.abs(x2 - x), Math.abs(y2 - y), 1));
    for (let i = 0; i <= steps; i++) {
      this.rect(
        x + ((x2 - x) * i) / steps - 1,
        y + ((y2 - y) * i) / steps - 1,
        3,
        3,
        color,
      );
    }
  }
  text(x: number, y: number, text: string, scale: number, color: number) {
    for (const char of text.toUpperCase()) {
      const glyph = alphabet[char];
      if (glyph)
        for (let row = 0; row < 7; row++) {
          const bits = Number.parseInt(glyph.slice(row * 2, row * 2 + 2), 16);
          for (let col = 0; col < 5; col++)
            if (bits & (16 >> col))
              this.rect(x + col * scale, y + row * scale, scale, scale, color);
        }
      x += 6 * scale;
    }
  }
  image() {
    return new Bun.Image(this.#bytes, { maxPixels: this.width * this.height });
  }
}
